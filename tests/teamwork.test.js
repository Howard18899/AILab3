import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import express from 'express'
import { DatabaseSync } from 'node:sqlite'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-teamwork-test-'))
process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.DATA_DIR = dataDir
process.env.WECOM_WEBHOOK_URL = ''
const legacy = new DatabaseSync(path.join(dataDir, 'platform.sqlite'))
legacy.exec(`CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'student',
  disabled INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
INSERT INTO users(username,display_name,password_hash,created_at) VALUES ('pre-feature-student','Legacy','unused',1);`)
legacy.close()
const { db } = await import('../server/db.js')
const { teamRouter } = await import('../server/team-routes.js')
const { member, removeMember, transaction, withTeamLock } = await import('../server/teams.js')
const insert = db.prepare('INSERT INTO users (username,display_name,password_hash,role,created_at,teamwork_enabled) VALUES (?,?,?,?,?,?)')
const user = (name, enabled = true, role = 'student') => Number(insert.run(name, name, 'unused', role, Date.now(), Number(enabled)).lastInsertRowid)
const admin = user('team-test-admin', false, 'admin')
const alice = user('team-test-alice')
const bob = user('team-test-bob')
const charlie = user('team-test-charlie')
const closed = user('team-test-closed', false)
const events = []
let gitCalls = 0
let releaseGit
let signalGit
const app = express()
app.use(express.json())
app.use('/lab-api', teamRouter({
  auth: (req, res, next) => {
    req.user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.headers['x-user']))
    if (!req.user) return res.sendStatus(401)
    next()
  },
  readyStudent: (req, res, next) => req.user.role === 'student' ? next() : res.sendStatus(403),
  adminOnly: (req, res, next) => req.user.role === 'admin' ? next() : res.sendStatus(403),
  audit: (...args) => events.push(args),
  git: async (_teamId, _user, action) => {
    gitCalls++
    if (action === 'remote-summary') return { ready: true, head: 'a'.repeat(40), latest: { id: 'a'.repeat(40), author: '测试队长', time: '1700000000', message: '完成首页' } }
    if (signalGit) { signalGit(); await new Promise(resolve => { releaseGit = resolve }) }
    return { ready: true }
  }
}))
const server = app.listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const base = `http://127.0.0.1:${server.address().port}/lab-api`
async function api(id, route, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', 'X-User': String(id) }, body: body ? JSON.stringify(body) : undefined })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const info = name => ({ name, description: '介绍', projectName: '项目', projectDescription: '项目说明' })
let team1
let team2

after(async () => {
  await new Promise(resolve => server.close(resolve))
  db.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('existing and new accounts are opt-in; server rejects direct access', async () => {
  assert.equal(db.prepare("SELECT teamwork_enabled FROM users WHERE username='pre-feature-student'").get().teamwork_enabled, 0)
  const legacy = Number(db.prepare("INSERT INTO users(username,display_name,password_hash,created_at) VALUES ('default-test','default','unused',?)").run(Date.now()).lastInsertRowid)
  assert.equal(db.prepare('SELECT teamwork_enabled FROM users WHERE id=?').get(legacy).teamwork_enabled, 0)
  assert.equal((await api(closed, '/teams')).status, 403)
  assert.equal((await api(closed, '/teamwork/git/status')).status, 403)
  assert.equal(gitCalls, 0)
  assert.equal((await api(alice, '/admin/teams')).status, 403)
  assert.equal((await api(admin, '/admin/teamwork/accounts', { userIds: [closed], enabled: true }, 'PATCH')).status, 200)
  assert.equal((await api(closed, '/teams')).status, 200)
})

test('create, browse, apply, captain-only review, concurrent membership', async () => {
  team1 = (await api(alice, '/teams', info('团队一'))).body.team
  team2 = (await api(charlie, '/teams', info('团队二'))).body.team
  const directory = await api(admin, '/admin/teams')
  assert.equal(directory.status, 200)
  assert.equal(directory.body.teams.find(team => team.id === team1.id).repositorySummary.latest.author, '测试队长')
  assert.equal(directory.body.teams.find(team => team.id === team1.id).repositorySummary.latest.id, 'a'.repeat(40))
  assert.equal((await api(alice, '/teams', info('不能再创建'))).status, 409)
  assert.equal((await api(bob, `/teams/${team1.id}/requests`, {})).status, 200)
  assert.equal((await api(bob, `/teams/${team1.id}/requests`, {})).status, 409)
  await api(bob, `/teams/${team2.id}/requests`, {})
  const request1 = db.prepare('SELECT id FROM team_requests WHERE team_id=? AND user_id=?').get(team1.id, bob).id
  const request2 = db.prepare('SELECT id FROM team_requests WHERE team_id=? AND user_id=?').get(team2.id, bob).id
  assert.equal((await api(closed, `/teams/requests/${request1}/review`, { decision: 'approved' })).status, 403)
  const results = await Promise.all([
    api(alice, `/teams/requests/${request1}/review`, { decision: 'approved' }),
    api(charlie, `/teams/requests/${request2}/review`, { decision: 'approved' })
  ])
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
  assert.equal(db.prepare('SELECT count(*) total FROM team_members WHERE user_id=?').get(bob).total, 1)
  // Normalize for following cases whichever approval won.
  if (member(bob).team_id !== team1.id) await api(admin, `/admin/teams/${team1.id}/members`, { userId: bob })
})

test('members edit with version checks; captain must transfer before leaving', async () => {
  assert.equal((await api(bob, `/teams/${team1.id}`, { ...info('共同编辑'), version: 1 }, 'PATCH')).status, 200)
  assert.equal((await api(alice, `/teams/${team1.id}`, { ...info('覆盖'), version: 1 }, 'PATCH')).status, 409)
  assert.equal((await api(charlie, `/teams/${team1.id}`, { ...info('越权'), version: 2 }, 'PATCH')).status, 403)
  assert.equal((await api(alice, `/teams/${team1.id}/leave`, {})).status, 409)
  assert.equal((await api(alice, `/teams/${team1.id}/captain`, { userId: bob })).status, 200)
  assert.equal((await api(alice, `/teams/${team1.id}/leave`, {})).status, 200)
  assert.equal((await api(alice, '/teamwork/git/status')).status, 403)
})

test('flag changes serialize with Git; queued operations recheck authorization', async () => {
  let started
  const running = new Promise(resolve => { started = resolve })
  signalGit = started
  const operation = api(bob, '/teamwork/git/push', {})
  await running
  const disable = api(admin, '/admin/teamwork/accounts', { userIds: [bob], enabled: false }, 'PATCH')
  releaseGit()
  signalGit = null
  assert.equal((await operation).status, 200)
  assert.equal((await disable).status, 200)
  const calls = gitCalls
  assert.equal((await api(bob, '/teamwork/git/status')).status, 403)
  assert.equal(gitCalls, calls)
  assert.equal(member(bob).team_id, team1.id)
  await api(admin, '/admin/teamwork/accounts', { userIds: [bob], enabled: true }, 'PATCH')
})

test('admin adjustments, safe archive and deleted captain invariants', async () => {
  assert.equal((await api(admin, `/admin/teams/${team1.id}/members`, { userId: bob })).status, 409)
  await api(admin, `/admin/teams/${team1.id}/members`, { userId: alice })
  await withTeamLock(() => transaction(() => removeMember(bob, true)))
  assert.equal(member(alice).role, 'captain')
  assert.equal((await api(admin, `/admin/teams/${team1.id}/archive`, {})).status, 200)
  assert.equal(member(alice), undefined)
  assert.equal((await api(admin, `/admin/teams/${team1.id}/members`, { userId: alice })).status, 409)
  assert.equal((await api(admin, `/admin/teams/${team1.id}/repository`)).status, 200)
  assert.ok(events.some(event => event[1] === 'teamwork.git_push'))
})

test('malformed account flag changes are rejected atomically', async () => {
  assert.equal((await api(admin, '/admin/teamwork/accounts', { enabled: true }, 'PATCH')).status, 400)
  const before = db.prepare('SELECT teamwork_enabled value FROM users WHERE id=?').get(closed).value
  assert.equal((await api(admin, '/admin/teamwork/accounts', { userIds: [closed, 999999], enabled: !before }, 'PATCH')).status, 404)
  assert.equal(db.prepare('SELECT teamwork_enabled value FROM users WHERE id=?').get(closed).value, before)
})
