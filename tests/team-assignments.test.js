import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import express from 'express'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-team-assignments-test-'))
process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.DATA_DIR = dataDir
const { db } = await import('../server/db.js')
const { teamAssignmentRouter } = await import('../server/team-assignments.js')
const { createTeam, addMember, transferCaptain, removeMember, archiveTeam, withTeamLock } = await import('../server/teams.js')
const { createZip } = await import('../server/zip.js')
const addUser = (name, role = 'student') => Number(db.prepare(`INSERT INTO users(username,display_name,password_hash,role,created_at,teamwork_enabled)
  VALUES (?,?,'unused',?,1,1)`).run(name, name, role).lastInsertRowid)
const admin = addUser('teacher', 'admin')
const captain = addUser('captain')
const member = addUser('member')
const outsider = addUser('outsider')
const fields = name => ({ name, description: '', projectName: '', projectDescription: '' })
const team = createTeam(captain, fields('first'))
addMember(team.id, member)
const other = createTeam(outsider, fields('other'))
let head = 'a'.repeat(40)
let state = { ready: true, token: 'clean', changes: [], ahead: 0, behind: 0, merging: false }
let failUser
let beforeExport
let exportFailure = false
const deliveries = []
const events = []
const app = express()
app.use(express.json())
app.use('/lab-api', teamAssignmentRouter({
  auth: (req, res, next) => {
    req.user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.headers['x-user']))
    req.user ? next() : res.sendStatus(401)
  },
  readyStudent: (req, res, next) => req.user.role === 'student' ? next() : res.sendStatus(403),
  adminOnly: (req, res, next) => req.user.role === 'admin' ? next() : res.sendStatus(403),
  audit: (...args) => events.push(args),
  git: async (teamId, user, action, input) => {
    if (action === 'status') return state
    if (action === 'submission-info') return { commit: head, message: 'shared commit', time: 1000 }
    if (action === 'distribute-materials') {
      if (user.id === failUser) throw Object.assign(new Error('工作区尚未初始化'), { status: 409 })
      deliveries.push({ teamId, userId: user.id, ...input })
      return { path: `course/group-work/materials/${input.assignmentId}` }
    }
    assert.equal(action, 'export-submission')
    assert.equal(input.commit, head)
    if (beforeExport) await beforeExport()
    const directory = path.join(dataDir, 'teamwork', 'checkouts', String(teamId), 'admin')
    fs.mkdirSync(directory, { recursive: true })
    const source = path.join(dataDir, 'shared.txt')
    fs.writeFileSync(source, `shared ${input.commit}`)
    await createZip(path.join(directory, input.exportName), [{ path: source, name: 'shared.txt' }])
    if (exportFailure) throw new Error('export failed')
    return { fileCount: 1, size: 47 }
  }
}))
const server = app.listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const base = `http://127.0.0.1:${server.address().port}/lab-api`
async function request(user, route, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(base + route, { method, headers: { 'X-User': String(user), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const adminRoute = '/admin/team-assignments'
const studentRoute = `/teams/${team.id}/assignments`
let assignmentId
let submissionId
const draft = { title: 'Team project', instructions: 'Build a project', published: false, teamIds: [team.id], deadlineAt: null }
const preflight = user => request(user, `${studentRoute}/${assignmentId}/preflight`, {})
const submit = (user, body) => request(user, `${studentRoute}/${assignmentId}/submit`, body)
after(async () => {
  await new Promise(resolve => server.close(resolve))
  db.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('draft visibility and selected-team access enforced by server', async () => {
  assert.equal((await request(member, adminRoute, draft)).status, 403)
  const created = await request(admin, adminRoute, draft)
  assert.equal(created.status, 200)
  assignmentId = created.body.assignment.id
  assert.equal((await request(member, studentRoute)).body.assignments.length, 0)
  assert.equal((await preflight(captain)).status, 404)
  assert.equal((await request(admin, `${adminRoute}/${assignmentId}`, { ...draft, published: true }, 'PATCH')).status, 200)
  assert.equal((await request(member, studentRoute)).body.assignments.length, 1)
  assert.equal((await request(outsider, studentRoute)).status, 403)
  assert.equal((await request(outsider, `/teams/${other.id}/assignments/${assignmentId}/preflight`, {})).status, 404)
  assert.equal((await preflight(member)).status, 403)
})

test('all teams are resolved at publication; newly created teams require explicit addition', async () => {
  const row = (await request(admin, adminRoute, { ...draft, allTeams: true })).body.assignment
  assert.equal(row.all_teams, 1)
  const newCaptain = addUser('new-team-captain')
  const added = createTeam(newCaptain, fields('new team'))
  const published = (await request(admin, `${adminRoute}/${row.id}`, { ...draft, published: true, allTeams: true }, 'PATCH')).body.assignment
  assert.ok(published.targets.some(item => item.team_id === added.id))
  assert.equal(published.all_teams, 0)
  const later = createTeam(addUser('later-captain'), fields('later team'))
  const saved = (await request(admin, `${adminRoute}/${row.id}`, { ...draft, published: true, teamIds: published.targets.map(item => item.team_id) }, 'PATCH')).body.assignment
  assert.equal(saved.targets.some(item => item.team_id === later.id), false)
  // Hide this fixture so the first assignment remains the visible test subject.
  await request(admin, `${adminRoute}/${row.id}`, { ...draft, teamIds: published.targets.map(item => item.team_id) }, 'PATCH')
})

test('material versions, distribution failures and targeted retry', async () => {
  for (const content of ['version one', 'version two']) {
    const response = await fetch(`${base}${adminRoute}/${assignmentId}/materials`, { method: 'POST', headers: { 'X-User': String(admin), 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('要求.txt') }, body: content })
    assert.equal(response.status, 200)
  }
  const row = (await request(member, studentRoute)).body.assignments[0]
  assert.equal(row.materials.length, 1)
  const material = row.materials[0]
  const url = `${base}${studentRoute}/${assignmentId}/materials/${material.id}/download`
  assert.equal(await (await fetch(url, { headers: { 'X-User': String(member) } })).text(), 'version two')
  assert.equal((await fetch(url, { headers: { 'X-User': String(outsider) } })).status, 403)
  failUser = member
  let result = await request(admin, `${adminRoute}/${assignmentId}/distribute`, {})
  assert.deepEqual(result.body.results.map(item => item.ok).sort(), [false, true])
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].materials.length, 1)
  failUser = null
  result = await request(admin, `${adminRoute}/${assignmentId}/distribute`, { userIds: [member] })
  assert.equal(result.body.results.length, 1)
  assert.equal(result.body.results[0].ok, true)
  assert.equal((await request(admin, `${adminRoute}/${assignmentId}/distribute`, { userIds: [outsider] })).status, 400)
  assert.equal((await request(member, `${studentRoute}/${assignmentId}/copy-materials`, {})).status, 200)
})

test('clean shared commit submission creates immutable team history', async () => {
  const prepared = await preflight(captain)
  assert.deepEqual(prepared.body.warnings, [])
  assert.equal((await submit(captain, { token: 'forged' })).status, 409)
  const result = await submit(captain, { token: prepared.body.token, note: 'first delivery' })
  assert.equal(result.status, 200)
  assert.equal(result.body.submission.commit_sha, head)
  assert.equal(result.body.submission.version, 1)
  submissionId = result.body.submission.id
  const history = (await request(member, studentRoute)).body.assignments[0].submissions
  assert.equal(history[0].submitter_name, 'captain')
  assert.equal(JSON.parse(history[0].team_snapshot).members.length, 2)
  const url = `${base}${studentRoute}/${assignmentId}/submissions/${submissionId}/download`
  assert.equal((await fetch(url, { headers: { 'X-User': String(member) } })).status, 200)
  assert.equal((await fetch(url, { headers: { 'X-User': String(outsider) } })).status, 403)
})

test('dirty, unpushed, behind and merging require explicit confirmation', async () => {
  state = { ready: true, token: 'dirty', changes: [{ path: 'local.txt' }], ahead: 1, behind: 2, merging: true }
  const prepared = await preflight(captain)
  assert.equal(prepared.body.warnings.length, 4)
  assert.equal((await submit(captain, { token: prepared.body.token })).body.code, 'CONFIRMATION_REQUIRED')
  const result = await submit(captain, { token: prepared.body.token, confirmed: true })
  assert.equal(result.status, 200)
  assert.equal(result.body.submission.commit_sha, head)
  assert.equal(result.body.submission.version, 2)
})

test('changed shared HEAD or changed local state invalidate confirmation', async () => {
  let prepared = await preflight(captain)
  head = 'b'.repeat(40)
  assert.equal((await submit(captain, { token: prepared.body.token, confirmed: true })).body.code, 'STALE_SUBMISSION')
  prepared = await preflight(captain)
  state = { ...state, token: 'changed' }
  assert.equal((await submit(captain, { token: prepared.body.token, confirmed: true })).body.code, 'STALE_SUBMISSION')
  state = { ready: false }
  prepared = await preflight(captain)
  assert.equal(prepared.body.warnings.length, 1)
  assert.equal((await submit(captain, { token: prepared.body.token, confirmed: true })).status, 200)
})

test('deadline overrides and late confirmation apply to entire team', async () => {
  assert.equal((await request(admin, `${adminRoute}/${assignmentId}`, { ...draft, published: true, deadlineAt: Date.now() - 10000 }, 'PATCH')).status, 200)
  assert.equal((await preflight(captain)).status, 409)
  await request(admin, `${adminRoute}/${assignmentId}/teams/${team.id}`, { deadlineAt: null, lateAllowed: true }, 'PUT')
  const prepared = await preflight(captain)
  assert.equal(prepared.body.late, true)
  const result = await submit(captain, { token: prepared.body.token, confirmed: true })
  assert.equal(result.body.submission.late, 1)
  await request(admin, `${adminRoute}/${assignmentId}/teams/${team.id}`, { deadlineAt: Date.now() + 600000, lateAllowed: false }, 'PUT')
  assert.equal((await preflight(captain)).body.late, false)
})

test('review visible to members, cannot remove teams with submissions', async () => {
  await request(admin, `${adminRoute}/${assignmentId}/submissions/${submissionId}`, { adminNote: 'Good work' }, 'PATCH')
  const history = (await request(member, studentRoute)).body.assignments[0].submissions
  assert.equal(history.find(item => item.id === submissionId).admin_note, 'Good work')
  assert.equal((await request(admin, `${adminRoute}/${assignmentId}`, { ...draft, published: true, teamIds: [other.id] }, 'PATCH')).status, 409)
  const latest = await fetch(`${base}${adminRoute}/${assignmentId}/download`, { headers: { 'X-User': String(admin) } })
  assert.equal(latest.status, 200)
  const archive = Buffer.from(await latest.arrayBuffer())
  assert.ok(archive.includes(Buffer.from('提交清单.json')))
  assert.ok(archive.includes(Buffer.from('Good work')) === false) // Latest version has its own review.
})

test('captain transfer revokes previous token, retains team history', async () => {
  const prepared = await preflight(captain)
  await withTeamLock(() => transferCaptain(team.id, member))
  assert.equal((await submit(captain, { token: prepared.body.token, confirmed: true })).status, 403)
  assert.equal((await submit(member, { token: prepared.body.token, confirmed: true })).status, 409)
  const next = await preflight(member)
  assert.equal((await submit(member, { token: next.body.token, confirmed: true })).status, 200)
  await withTeamLock(() => removeMember(captain))
  assert.equal((await request(captain, studentRoute)).status, 403)
  assert.equal((await request(member, studentRoute)).body.assignments[0].submissions.at(-1).submitter_name, 'captain')
})

test('concurrent submissions serialize versions and cleanup failed exports', async () => {
  const prepared = await preflight(member)
  const results = await Promise.all([submit(member, { token: prepared.body.token, confirmed: true }), submit(member, { token: prepared.body.token, confirmed: true })])
  assert.ok(results.every(item => item.status === 200))
  assert.equal(new Set(results.map(item => item.body.submission.version)).size, 2)
  exportFailure = true
  const failed = await submit(member, { token: prepared.body.token, confirmed: true })
  assert.equal(failed.status, 500)
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'teamwork', 'checkouts', String(team.id), 'admin')), [])
  exportFailure = false
  assert.ok(events.some(event => event[1] === 'team_assignment.submitted'))
})

test('queued captain transfer waits for accepted submission; archive stays downloadable for teacher', async () => {
  addMember(team.id, captain)
  const prepared = await preflight(member)
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  beforeExport = async () => { entered(); await new Promise(resolve => { release = resolve }) }
  const pending = submit(member, { token: prepared.body.token, confirmed: true })
  await started
  const transfer = withTeamLock(() => transferCaptain(team.id, captain))
  release()
  assert.equal((await pending).status, 200)
  await transfer
  beforeExport = null
  assert.equal((await preflight(member)).status, 403)
  await withTeamLock(() => archiveTeam(team.id))
  assert.equal((await request(captain, studentRoute)).status, 403)
  const response = await fetch(`${base}${adminRoute}/${assignmentId}/submissions/${submissionId}/download`, { headers: { 'X-User': String(admin) } })
  assert.equal(response.status, 200)
})
