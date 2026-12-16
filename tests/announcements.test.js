import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ailab-announcement-test-'))
process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.DATA_DIR = dataDir

const { db, audit } = await import('../server/db.js')
const { announcementRouter } = await import('../server/announcements.js')
const insert = db.prepare(`INSERT INTO users (username, display_name, password_hash, role, created_at)
  VALUES (?, 'Announcement test', 'unused', ?, ?)`)
const adminId = Number(insert.run('announcement_test_admin', 'admin', Date.now()).lastInsertRowid)
const studentId = Number(insert.run('announcement_test_student', 'student', Date.now()).lastInsertRowid)
const app = express()
app.use(express.json())
app.use('/lab-api', announcementRouter({
  auth(req, res, next) {
    const role = req.headers['x-test-role']
    if (!['admin', 'student'].includes(role)) return res.sendStatus(401)
    req.user = { id: role === 'admin' ? adminId : studentId, role }
    next()
  },
  adminOnly(req, res, next) {
    if (req.user.role !== 'admin') return res.sendStatus(403)
    next()
  },
  audit
}))
const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const request = (role, body) => fetch(`${origin}/lab-api/${body === undefined ? 'announcement' : 'admin/announcement'}`, {
  method: body === undefined ? 'GET' : 'PUT',
  headers: { 'Content-Type': 'application/json', ...(role ? { 'x-test-role': role } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body)
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  db.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('announcements require login and only admins can publish', async () => {
  assert.equal((await request()).status, 401)
  assert.equal((await request(null, { html: 'blocked' })).status, 401)
  assert.equal((await request('student', { html: 'blocked' })).status, 403)
  assert.deepEqual(await (await request('student')).json(), { announcement: { html: '' } })
})

test('admin HTML and link attributes persist and are readable by students', async () => {
  const html = '<strong>课程通知</strong> <a href="https://example.com/course?q=1&amp;page=2" target="_blank">课程链接</a>'
  const response = await request('admin', { html })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { announcement: { html } })
  assert.deepEqual(await (await request('student')).json(), { announcement: { html } })
  const reader = new DatabaseSync(path.join(dataDir, 'platform.sqlite'), { readOnly: true })
  try {
    assert.equal(reader.prepare("SELECT value FROM platform_settings WHERE key = 'ANNOUNCEMENT_HTML'").get().value, html)
  } finally {
    reader.close()
  }
  assert.equal(db.prepare("SELECT count(*) AS count FROM audit_logs WHERE action = 'admin.announcement_updated'").get().count, 1)
})

test('invalid content is rejected without overwriting the current announcement', async () => {
  const previous = await (await request('student')).json()
  for (const body of [{}, { html: null }, { html: 12 }, { html: {} }, { html: 'x'.repeat(10_001) }]) {
    assert.equal((await request('admin', body)).status, 400)
  }
  assert.deepEqual(await (await request('student')).json(), previous)
})

test('saving empty content clears the announcement', async () => {
  assert.equal((await request('admin', { html: '   \n ' })).status, 200)
  assert.deepEqual(await (await request('student')).json(), { announcement: { html: '' } })
})
