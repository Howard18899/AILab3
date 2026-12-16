import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import express from 'express'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-export-test-'))
const sourceRoot = path.join(root, 'relay')
const bin = path.join(root, 'bin')
fs.mkdirSync(sourceRoot)
fs.mkdirSync(bin)
process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.DATA_DIR = path.join(root, 'data')
process.env.NEW_API_AUDIT_DIR = sourceRoot
process.env.NEW_API_CONTAINER = 'export-test-relay'
process.env.TEST_EXPORT_ROOT = root
process.env.WECOM_WEBHOOK_URL = ''
process.env.PATH = `${bin}:${process.env.PATH}`
fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const root = process.env.TEST_EXPORT_ROOT
const args = process.argv.slice(2)
const log = (event) => fs.appendFileSync(path.join(root, 'docker.jsonl'), JSON.stringify({ event, args, time: Date.now() })+'\\n')
log('command')
if (args[0] === 'inspect' && process.env.TEST_EXPORT_LOCAL === '1') {
  process.stdout.write(JSON.stringify([{Type:'bind',Source:process.env.NEW_API_AUDIT_DIR,Destination:process.env.NEW_API_AUDIT_DIR}]))
} else if (args[0] === 'exec' && args[2] === 'export-test-relay') {
  if (!['sh', 'tar'].includes(args[3])) process.exit(91)
  const result = spawnSync(args[3], args.slice(4), { stdio: 'inherit' })
  process.exit(result.status ?? 92)
} else if (args[0] === 'volume') {
  process.exit(0)
} else if (args[0] === 'create') {
  const name = args[args.indexOf('--name')+1]
  const volume = args[args.indexOf('--volume')+1]
  fs.writeFileSync(path.join(root, name), volume.match(/vibe-workspace-(\\d+)/)[1])
} else if (args[0] === 'run') {
  process.stdout.write('f\\t4\\t/workspace/homework\\0')
} else if (args[0] === 'cp') {
  const name = args[1].split(':')[0]
  const user = fs.readFileSync(path.join(root, name), 'utf8')
  log('copy-start')
  setTimeout(() => {
    fs.writeFileSync(args[2], fs.readFileSync(path.join(root, 'workspace-'+user)))
    log('copy-end')
  }, 180)
} else if (args[0] === 'rm') {
  fs.rmSync(path.join(root, args.at(-1)), { force: true })
} else process.exit(93)
`, { mode: 0o700 })

const { exportNewApiAuditArchives } = await import('../server/new-api-audit.js')
const { db } = await import('../server/db.js')
const { courseRouter, dispatchCourseSnapshots } = await import('../server/course-routes.js')
const { submissionDir, exportDir } = await import('../server/course.js')
const timestamp = Date.now() - 60_000
const date = new Date(timestamp + 8 * 60 * 60_000).toISOString().slice(0, 10)
function record(userId, id, options = {}) {
  const directory = path.join(sourceRoot, date, `user-${userId}`, id)
  fs.mkdirSync(directory, { recursive: true })
  const request = JSON.stringify({ model: 'test-model', messages: [{ role: 'system', content: 'omitted system' }, { role: 'user', content: options.prompt || '学生提问' }] })
  const response = options.response || 'data: {"choices":[{"delta":{"content":"第一段"}}]}\r\ndata: {"choices":[{"delta":{"content":"第二段"}}]}\r\ndata: [DONE]\r\n'
  fs.writeFileSync(path.join(directory, 'request.json'), request)
  fs.writeFileSync(path.join(directory, 'response.sse'), response)
  const manifest = {
    user_id: userId, request_id: id, started_at: new Date(options.startAt ?? timestamp).toISOString(),
    finished_at: options.unfinished ? null : new Date(options.endAt ?? timestamp + 1000).toISOString(),
    request: { filename: 'request.json', captured_bytes: Buffer.byteLength(request) },
    response: { filename: 'response.sse', captured_bytes: Buffer.byteLength(response), status_code: 200 }
  }
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest))
  return { directory, manifest }
}
function windowFor(userId, suffix = '') {
  return { userId, startAt: timestamp - 10_000, endAt: timestamp + 10_000, outputDir: path.join(root, `output-${userId}${suffix}`) }
}
const commands = () => fs.readFileSync(path.join(root, 'docker.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const bodyCopies = () => commands().filter((entry) => entry.args[0] === 'exec' && entry.args[3] === 'tar').length
const readRecords = (window) => fs.readFileSync(path.join(window.outputDir, '对话记录.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)

test('background indexing persists between workers and only new or changed bodies are copied', async () => {
  record(70001, 'first')
  const window = windowFor(70001)
  const warm = await exportNewApiAuditArchives([window], null, { background: true })
  assert.equal(warm.processed, 1)
  assert.equal(fs.existsSync(window.outputDir), false)
  const copies = bodyCopies()
  const exported = await exportNewApiAuditArchives([window], root)
  assert.equal(exported.processed, 0)
  assert.equal(bodyCopies(), copies)
  assert.equal(exported.counts.get(70001), 1)
  assert.deepEqual(readRecords(window)[0].messages, [{ role: 'user', content: '学生提问' }])
  assert.deepEqual(readRecords(window)[0].reply, [{ type: 'text', text: '第一段第二段' }])
  record(70001, 'second')
  const added = await exportNewApiAuditArchives([window], root)
  assert.equal(added.processed, 1)
  assert.equal(added.counts.get(70001), 2)
  assert.notEqual(added.revision, exported.revision)
  record(70001, 'first', { prompt: '更新后的提问' })
  const updated = await exportNewApiAuditArchives([window], root)
  assert.equal(updated.processed, 1)
  assert.notEqual(updated.revision, added.revision)
  assert.equal(readRecords(window).find((entry) => entry.requestId === 'first').messages[0].content, '更新后的提问')
})

test('time/user boundaries, in-flight requests and deleted source records do not leak cached data', async () => {
  record(70002, 'overlap', { startAt: timestamp - 1000, endAt: timestamp + 1000 })
  record(70002, 'outside', { startAt: timestamp + 20_000, endAt: timestamp + 21_000 })
  record(70002, 'pending', { unfinished: true })
  record(70003, 'other-user')
  const window = windowFor(70002)
  const first = await exportNewApiAuditArchives([window], root)
  assert.equal(first.counts.get(70002), 1)
  assert.deepEqual(readRecords(window).map((row) => row.requestId), ['overlap'])
  record(70002, 'pending')
  const finished = await exportNewApiAuditArchives([{ ...window, outputDir: window.outputDir + '-finished' }], root)
  assert.equal(finished.counts.get(70002), 2)
  fs.rmSync(path.join(sourceRoot, date, 'user-70002', 'overlap'), { recursive: true })
  const deleted = await exportNewApiAuditArchives([window], root)
  assert.equal(deleted.counts.get(70002), 1)
  assert.deepEqual(readRecords(window).map((row) => row.requestId), ['pending'])
  fs.rmSync(path.join(sourceRoot, date, 'user-70002', 'pending'), { recursive: true })
  const empty = await exportNewApiAuditArchives([window], root)
  assert.equal(empty.counts.get(70002), 0)
  assert.equal(fs.existsSync(path.join(window.outputDir, '对话记录.jsonl')), false)
})

test('a failed batch preserves completed work and missing bodies fail visibly', async () => {
  for (let i = 0; i < 66; i++) record(70004, `request-${String(i).padStart(2, '0')}`)
  const missing = path.join(sourceRoot, date, 'user-70004', 'request-65', 'response.sse')
  fs.rmSync(missing)
  const window = windowFor(70004)
  await assert.rejects(exportNewApiAuditArchives([window], root), /复制失败/)
  assert.equal(fs.existsSync(path.join(window.outputDir, '对话记录.jsonl')), false)
  record(70004, 'request-65')
  const retried = await exportNewApiAuditArchives([window], root)
  assert.equal(retried.processed, 2)
  assert.equal(retried.counts.get(70004), 66)
  assert.equal(readRecords(window).length, 66)
})

test('oversize payloads preserve truncation flags without fetching missing giant bodies', async () => {
  const saved = record(70005, 'large')
  saved.manifest.response.captured_bytes = 17 * 1024 * 1024
  fs.writeFileSync(path.join(saved.directory, 'manifest.json'), JSON.stringify(saved.manifest))
  fs.rmSync(path.join(saved.directory, 'response.sse'))
  const window = windowFor(70005)
  await exportNewApiAuditArchives([window], root)
  const [row] = readRecords(window)
  assert.equal(row.responseTruncated, true)
  assert.deepEqual(row.reply, [])
})

test('unavailable audit source fails instead of returning an apparently complete cached export', async () => {
  fs.renameSync(sourceRoot, sourceRoot + '-offline')
  try {
    await assert.rejects(exportNewApiAuditArchives([windowFor(70001)], root), /读取中转站审计记录失败/)
  } finally { fs.renameSync(sourceRoot + '-offline', sourceRoot) }
})

test('unknown payload size still reads content under the actual file-size limit', async () => {
  const saved = record(70006, 'unknown-size')
  saved.manifest.response.captured_bytes = 'unknown'
  fs.writeFileSync(path.join(saved.directory, 'manifest.json'), JSON.stringify(saved.manifest))
  const window = windowFor(70006)
  await exportNewApiAuditArchives([window], root)
  assert.equal(readRecords(window)[0].reply.map((part) => part.text).join(''), '第一段第二段')
})

test('local bind mount avoids body copies, reports real counters and invalidates subsecond changes', async () => {
  process.env.TEST_EXPORT_LOCAL = '1'
  try {
    const saved = record(70007, 'local')
    const window = windowFor(70007)
    const copies = bodyCopies()
    const progress = []
    const first = await exportNewApiAuditArchives([window], root, { onProgress: (value) => progress.push(value) })
    assert.equal(first.processed, 1)
    assert.equal(bodyCopies(), copies)
    assert.ok(progress.some((value) => value.source === 'local' && value.scanned === 1))
    assert.ok(progress.some((value) => value.stage === 'done' && value.processed === 1 && value.readBytes > 0 && value.writtenBytes > 0))
    const index = fs.readdirSync(path.join(process.env.DATA_DIR, 'course/audit-cache')).map((name) => path.join(process.env.DATA_DIR, 'course/audit-cache', name, 'index.sqlite'))[0]
    const cache = new DatabaseSync(index)
    const row = cache.prepare('SELECT body,body_gzip FROM records WHERE path=?').get(path.join(saved.directory, 'manifest.json'))
    assert.equal(row.body, '')
    assert.ok(row.body_gzip.length > 0)
    cache.close()
    const stat = fs.statSync(path.join(saved.directory, 'manifest.json'))
    record(70007, 'local', { prompt: '新的问题' })
    const changedTime = Math.floor(stat.mtimeMs / 1000) + (stat.mtimeMs % 1000 < 500 ? 0.75 : 0.25)
    fs.utimesSync(path.join(saved.directory, 'manifest.json'), changedTime, changedTime)
    const changed = await exportNewApiAuditArchives([window], root)
    assert.equal(changed.processed, 1)
    assert.equal(readRecords(window)[0].messages[0].content, '新的问题')
    const cached = await exportNewApiAuditArchives([window], root)
    assert.equal(cached.processed, 0)
    assert.equal(bodyCopies(), copies)
    fs.rmSync(path.join(saved.directory, 'response.sse'))
    fs.symlinkSync(path.join(root, 'outside-response'), path.join(saved.directory, 'response.sse'))
    fs.writeFileSync(path.join(root, 'outside-response'), 'private')
    fs.utimesSync(path.join(saved.directory, 'manifest.json'), changedTime + 1, changedTime + 1)
    await assert.rejects(exportNewApiAuditArchives([window], root), /边界/)
  } finally { delete process.env.TEST_EXPORT_LOCAL }
})

test('old text indexes migrate and compact without rereading unchanged payloads', async () => {
  const saved = record(70008, 'legacy')
  const dataDir = process.env.DATA_DIR
  const migratedDataDir = path.join(root, 'legacy-data')
  const source = createHash('sha256').update(`${process.env.NEW_API_CONTAINER}\n${sourceRoot}\nparser-v2`).digest('hex')
  const cacheRoot = path.join(migratedDataDir, 'course/audit-cache', source)
  fs.mkdirSync(cacheRoot, { recursive: true })
  const filename = path.join(saved.directory, 'manifest.json')
  const fingerprint = execFileSync('stat', ['-c', '%y|%s', filename], { encoding: 'utf8' }).trim()
  const cache = new DatabaseSync(path.join(cacheRoot, 'index.sqlite'))
  cache.exec('CREATE TABLE records (path TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,user_id INTEGER NOT NULL,started_at INTEGER NOT NULL,finished_at INTEGER NOT NULL,body TEXT NOT NULL)')
  cache.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)').run(filename, fingerprint, 70008, timestamp, timestamp + 1000, JSON.stringify({
    requestId: 'legacy', messages: [{ role: 'user', content: '旧问题' }], reply: [{ type: 'text', text: '旧' }, { type: 'text', text: '回答' }]
  }))
  cache.close()
  process.env.DATA_DIR = migratedDataDir
  process.env.TEST_EXPORT_LOCAL = '1'
  try {
    const copies = bodyCopies()
    const window = windowFor(70008)
    const result = await exportNewApiAuditArchives([window], root)
    assert.equal(result.processed, 0)
    assert.equal(bodyCopies(), copies)
    assert.deepEqual(readRecords(window)[0].reply, [{ type: 'text', text: '旧回答' }])
    const upgraded = new DatabaseSync(path.join(cacheRoot, 'index.sqlite'))
    const row = upgraded.prepare('SELECT body,body_gzip FROM records').get()
    assert.equal(row.body, '')
    assert.ok(row.body_gzip.length)
    upgraded.close()
  } finally { process.env.DATA_DIR = dataDir; delete process.env.TEST_EXPORT_LOCAL }
})

const addUser = (username, role = 'student', relayId = null) => Number(db.prepare(`INSERT INTO users
  (username,display_name,password_hash,role,new_api_user_id,created_at) VALUES (?,?,'unused',?,?,?)`)
  .run(username, username, role, relayId, timestamp).lastInsertRowid)
const admin = addUser('export-test-admin', 'admin')
const app = express()
app.use(express.json())
app.use('/lab-api', courseRouter({
  auth: (req, res, next) => { req.user = { id: admin }; next() },
  adminOnly: (req, res, next) => next(), readyStudent: (req, res, next) => next(), audit: () => {}
}))
const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const base = `http://127.0.0.1:${server.address().port}/lab-api`
const get = async (url) => { const response = await fetch(base + url); return { status: response.status, body: await response.json() } }
function lesson() {
  return Number(db.prepare(`INSERT INTO course_lessons (position,title,courseware_path,assignment_path,created_at,updated_at)
    VALUES (1,'导出测试','materials','homework',?,?)`).run(timestamp - 10_000, timestamp - 10_000).lastInsertRowid)
}
function submit(lessonId, userId, version = 1) {
  const stored = `student-${userId}-${version}`
  fs.mkdirSync(path.join(submissionDir, stored))
  fs.writeFileSync(path.join(submissionDir, stored, '作业.txt'), `作业版本 ${version}`)
  db.prepare(`INSERT INTO assignment_submissions (lesson_id,user_id,version,source_path,stored_name,original_name,size,file_count,created_at)
    VALUES (?,?,?,'homework',?,'homework',20,1,?)`).run(lessonId, userId, version, stored, timestamp + 5000 + version)
}
async function startExport(lessonId) {
  const response = await fetch(`${base}/admin/course/lessons/${lessonId}/submissions/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 202)
  return response.json()
}
async function waitFor(job) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { body } = await get(`/admin/course/exports/${job.jobId}`)
    if (body.status === 'done') return body
    if (body.status === 'error') assert.fail(body.error)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  assert.fail('export did not finish')
}
function savedJob(job) {
  return JSON.parse(fs.readFileSync(path.join(exportDir, 'jobs', `${job.jobId}.json`), 'utf8'))
}
function unzip(filename) {
  return JSON.parse(execFileSync('python3', ['-c', `import sys,zipfile,json
with zipfile.ZipFile(sys.argv[1]) as z:
 assert z.testzip() is None
 print(json.dumps({n:z.read(n).decode('utf-8-sig') for n in z.namelist()},ensure_ascii=False))`, filename], { encoding: 'utf8' }))
}

test('same button exports assignments and dialogue, allows repeat/range downloads, and reuses unchanged ZIP', async () => {
  const student = addUser('export-test-student', 'student', 71001)
  const lessonId = lesson()
  submit(lessonId, student)
  record(71001, 'student-dialogue')
  const first = await waitFor(await startExport(lessonId))
  const firstSaved = savedJob(first)
  const files = unzip(firstSaved.archive)
  assert.ok(files['export-test-student-export-test-student/作业.txt'].includes('版本 1'))
  assert.ok(files['export-test-student-export-test-student/对话记录.jsonl'].includes('学生提问'))
  assert.ok(files['提交汇总.csv'].includes('学生提交'))
  const download = await fetch(base + first.downloadUrl.replace('/lab-api', ''))
  assert.equal(download.status, 200)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), fs.readFileSync(firstSaved.archive))
  const retry = await fetch(base + first.downloadUrl.replace('/lab-api', ''), { headers: { Range: 'bytes=0-31' } })
  assert.equal(retry.status, 206)
  assert.equal((await retry.arrayBuffer()).byteLength, 32)
  const second = await waitFor(await startExport(lessonId))
  const secondSaved = savedJob(second)
  assert.equal(firstSaved.signature, secondSaved.signature)
  assert.equal(fs.statSync(firstSaved.archive).ino, fs.statSync(secondSaved.archive).ino)

  db.prepare("UPDATE assignment_submissions SET admin_note='新评语',private_note='教师备注' WHERE lesson_id=?").run(lessonId)
  const reviewed = savedJob(await waitFor(await startExport(lessonId)))
  assert.notEqual(reviewed.signature, secondSaved.signature)
  assert.ok(unzip(reviewed.archive)['提交汇总.csv'].includes('新评语'))
  submit(lessonId, student, 2)
  const resubmitted = savedJob(await waitFor(await startExport(lessonId)))
  assert.notEqual(resubmitted.signature, reviewed.signature)
  assert.ok(unzip(resubmitted.archive)['export-test-student-export-test-student/作业.txt'].includes('版本 2'))
  record(71001, 'late-archive', { startAt: timestamp + 1000, endAt: timestamp + 2000 })
  const lateRecord = savedJob(await waitFor(await startExport(lessonId)))
  assert.notEqual(lateRecord.signature, resubmitted.signature)
  assert.equal(unzip(lateRecord.archive)['export-test-student-export-test-student/对话记录.jsonl'].trim().split('\n').length, 2)
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

test('live fallbacks use at most two copies at once, refresh on each click, and clean up helpers', async () => {
  const students = Array.from({ length: 3 }, (_, index) => addUser(`export-fallback-${index}`))
  for (const student of students) fs.writeFileSync(path.join(root, `workspace-${student}`), 'first version')
  const lessonId = lesson()
  const before = commands().length
  const first = savedJob(await waitFor(await startExport(lessonId)))
  assert.equal(first.details.fallbackCount, 3)
  assert.equal(first.signature, null)
  let active = 0
  let peak = 0
  for (const entry of commands().slice(before)) {
    if (entry.event === 'copy-start') peak = Math.max(peak, ++active)
    if (entry.event === 'copy-end') active -= 1
  }
  assert.equal(peak, 2)
  assert.equal(active, 0)
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('vibe-course-')), [])
  fs.writeFileSync(path.join(root, `workspace-${students[0]}`), 'second version')
  const second = savedJob(await waitFor(await startExport(lessonId)))
  assert.equal(second.signature, null)
  assert.ok(Object.values(unzip(second.archive)).includes('second version'))
  for (const student of students) db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

test('per-student previous deadline and submission cutoff remain the dialogue boundaries', async () => {
  const student = addUser('export-personal-deadline', 'student', 71002)
  const previous = lesson()
  const current = lesson()
  db.prepare('UPDATE course_lessons SET position=2 WHERE id=?').run(current)
  db.prepare('UPDATE course_lessons SET deadline_at=? WHERE id=?').run(timestamp + 2000, previous)
  db.prepare(`INSERT INTO assignment_deadline_overrides (lesson_id,user_id,deadline_at,updated_at)
    VALUES (?,?,?,?)`).run(previous, student, timestamp + 3500, timestamp)
  submit(current, student)
  record(71002, 'before-personal-deadline', { startAt: timestamp + 2500, endAt: timestamp + 3000 })
  record(71002, 'included', { startAt: timestamp + 4000, endAt: timestamp + 4500 })
  record(71002, 'after-submission', { startAt: timestamp + 6000, endAt: timestamp + 6500 })
  const result = savedJob(await waitFor(await startExport(current)))
  const content = Object.entries(unzip(result.archive)).find(([name]) => name.endsWith('/对话记录.jsonl'))[1]
  assert.deepEqual(content.trim().split('\n').map((line) => JSON.parse(line).requestId), ['included'])
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

async function snapshot(lessonId, scheduledAt = null) {
  const response = await fetch(`${base}/admin/course/lessons/${lessonId}/export-snapshots`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scheduledAt })
  })
  assert.equal(response.status, 202)
  return response.json()
}

test('prepared snapshot is retained; downloads reuse whole ZIP or only update changed students', async () => {
  const students = [addUser('snapshot-one', 'student', 72001), addUser('snapshot-two', 'student', 72002)]
  const lessonId = lesson()
  db.prepare('UPDATE course_lessons SET position=3 WHERE id=?').run(lessonId)
  for (const student of students) submit(lessonId, student)
  record(72001, 'first')
  record(72002, 'second')
  record(72001, 'in-flight', { unfinished: true })
  const prepared = await waitFor(await snapshot(lessonId))
  assert.equal(prepared.kind, 'snapshot')
  assert.ok(prepared.expiresAt > Date.now() + 6 * 86_400_000)
  assert.equal(prepared.details.updatedStudents, 2)
  const first = savedJob(prepared)
  const unchanged = await waitFor(await startExport(lessonId))
  assert.equal(unchanged.details.wholeArchiveReused, true)
  assert.equal(unchanged.details.reusedStudents, 2)
  assert.equal(fs.statSync(first.archive).ino, fs.statSync(savedJob(unchanged).archive).ino)
  record(72001, 'in-flight')
  const delta = await waitFor(await startExport(lessonId))
  assert.equal(delta.details.updatedStudents, 1)
  assert.equal(delta.details.reusedStudents, 1)
  assert.equal(delta.details.auditProcessed, 1)
  const files = unzip(savedJob(delta).archive)
  assert.equal(files['snapshot-one-snapshot-one/对话记录.jsonl'].trim().split('\n').length, 2)
  assert.ok(files['snapshot-two-snapshot-two/作业.txt'].includes('版本 1'))
  assert.ok(!Object.keys(files).some((name) => name.endsWith('.zip')), 'archive layout remains flat')
  submit(lessonId, students[1], 2)
  const resubmitted = await waitFor(await startExport(lessonId))
  assert.equal(resubmitted.details.updatedStudents, 1)
  assert.equal(resubmitted.details.reusedStudents, 1)
  assert.ok(unzip(savedJob(resubmitted).archive)['snapshot-two-snapshot-two/作业.txt'].includes('版本 2'))
  db.prepare("UPDATE assignment_submissions SET admin_note='快照后的评语' WHERE lesson_id=? AND user_id=? AND version=2").run(lessonId, students[1])
  const reviewed = await waitFor(await startExport(lessonId))
  assert.ok(unzip(savedJob(reviewed).archive)['提交汇总.csv'].includes('快照后的评语'))
  assert.equal(reviewed.details.updatedStudents, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_submissions WHERE lesson_id=?').get(lessonId).n, 3)
  const previous = db.prepare('SELECT id FROM course_lessons WHERE position<3 ORDER BY position DESC,id DESC LIMIT 1').get()
  db.prepare('INSERT INTO assignment_deadline_overrides (lesson_id,user_id,deadline_at,updated_at) VALUES (?,?,?,?)')
    .run(previous.id, students[0], timestamp + 1500, timestamp)
  const changedWindow = await waitFor(await startExport(lessonId))
  assert.equal(changedWindow.details.updatedStudents, 1)
  assert.equal(changedWindow.details.reusedStudents, 1)
  assert.equal(unzip(savedJob(changedWindow).archive)['snapshot-one-snapshot-one/对话记录.jsonl'], undefined)
  fs.renameSync(sourceRoot, sourceRoot + '-snapshot-offline')
  let failed
  try {
    failed = await snapshot(lessonId)
    for (let attempt = 0; attempt < 200; attempt++) {
      failed = (await get(`/admin/course/exports/${failed.jobId}`)).body
      if (failed.status === 'error') break
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.equal(failed.status, 'error')
  } finally { fs.renameSync(sourceRoot + '-snapshot-offline', sourceRoot) }
  const retried = await waitFor(await snapshot(lessonId))
  assert.notEqual(retried.jobId, failed.jobId)
  assert.equal(retried.details.wholeArchiveReused, true)
  const listed = (await get('/admin/course/export-snapshots')).body.snapshots
  assert.ok(listed.some((job) => job.jobId === prepared.jobId && job.status === 'done'))
  for (const student of students) db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

test('scheduled snapshots persist, deduplicate, can be cancelled and use settings at execution time', async () => {
  const student = addUser('scheduled-student')
  const lessonId = lesson()
  submit(lessonId, student)
  const scheduledAt = Date.now() + 600_000
  const scheduled = await snapshot(lessonId, scheduledAt)
  assert.equal(scheduled.status, 'scheduled')
  assert.equal(savedJob(scheduled).scheduledAt, scheduledAt)
  assert.equal((await snapshot(lessonId, scheduledAt)).jobId, scheduled.jobId)
  dispatchCourseSnapshots()
  assert.equal((await get(`/admin/course/exports/${scheduled.jobId}`)).body.status, 'scheduled')
  const cancelled = await fetch(`${base}/admin/course/export-snapshots/${scheduled.jobId}`, { method: 'DELETE' })
  assert.equal(cancelled.status, 200)
  dispatchCourseSnapshots(scheduledAt + 1)
  assert.equal((await get(`/admin/course/exports/${scheduled.jobId}`)).body.status, 'cancelled')
  const next = await snapshot(lessonId, scheduledAt)
  submit(lessonId, student, 2)
  dispatchCourseSnapshots(scheduledAt + 1)
  dispatchCourseSnapshots(scheduledAt + 1)
  const finished = await waitFor(next)
  assert.ok(unzip(savedJob(finished).archive)['scheduled-student-scheduled-student/作业.txt'].includes('版本 2'))
  assert.equal((await fetch(`${base}/admin/course/export-snapshots/${next.jobId}`, { method: 'DELETE' })).status, 409)
  const bad = await fetch(`${base}/admin/course/lessons/${lessonId}/export-snapshots`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"scheduledAt":"tomorrow"}' })
  assert.equal(bad.status, 400)
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

test('snapshot preparation never freezes future live fallback collection', async () => {
  const student = addUser('snapshot-fallback')
  const lessonId = lesson()
  fs.writeFileSync(path.join(root, `workspace-${student}`), 'before snapshot')
  await waitFor(await snapshot(lessonId))
  fs.writeFileSync(path.join(root, `workspace-${student}`), 'after snapshot')
  const result = await waitFor(await startExport(lessonId))
  assert.equal(result.details.wholeArchiveReused, false)
  assert.equal(result.details.updatedStudents, 1)
  assert.ok(Object.values(unzip(savedJob(result).archive)).includes('after snapshot'))
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_submissions WHERE lesson_id=?').get(lessonId).n, 0)
  db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(student)
})

test('completed downloads survive restart; expired jobs are cleaned and interrupted jobs can be retried', () => {
  const jobs = fs.readdirSync(path.join(exportDir, 'jobs')).filter((name) => name.endsWith('.json'))
  const retained = jobs.map((name) => JSON.parse(fs.readFileSync(path.join(exportDir, 'jobs', name), 'utf8'))).find((job) => job.status === 'done' && job.kind !== 'snapshot')
  const expired = { ...retained, id: randomUUID(), expiresAt: Date.now() - 1, archive: path.join(exportDir, `${randomUUID()}.zip`) }
  fs.linkSync(retained.archive, expired.archive)
  const interrupted = { ...retained, id: randomUUID(), status: 'running', archive: null }
  const scheduled = { ...retained, id: randomUUID(), kind: 'snapshot', status: 'scheduled', archive: null,
    scheduledAt: Date.now() + 600_000, key: 'snapshot:restart-future', actorId: admin, includeRelayLogs: true }
  const interruptedSnapshot = { ...scheduled, id: randomUUID(), key: 'snapshot:restart-interrupted', status: 'running' }
  for (const job of [expired, interrupted, scheduled, interruptedSnapshot]) fs.writeFileSync(path.join(exportDir, 'jobs', `${job.id}.json`), JSON.stringify(job))
  const filename = path.join(root, 'restart.mjs')
  const repo = path.resolve('.')
  fs.writeFileSync(filename, `import express from ${JSON.stringify(path.join(repo, 'node_modules/express/index.js'))}
import { courseRouter, dispatchCourseSnapshots } from ${JSON.stringify(path.join(repo, 'server/course-routes.js'))}
import { db } from ${JSON.stringify(path.join(repo, 'server/db.js'))}
const app=express()
const next=(req,res,next)=>{req.user={id:${admin}}; next()}
app.use('/lab-api',courseRouter({auth:next,adminOnly:next,readyStudent:next,audit:()=>{}}))
const server=app.listen(0,'127.0.0.1')
await new Promise(resolve=>server.once('listening',resolve))
const base='http://127.0.0.1:'+server.address().port+'/lab-api/admin/course/exports/'
const result={}
for(const [key,id] of Object.entries(${JSON.stringify({ retained: retained.id, expired: expired.id, interrupted: interrupted.id, scheduled: scheduled.id, interruptedSnapshot: interruptedSnapshot.id })})) {
 const response=await fetch(base+id)
 result[key]={status:response.status,body:await response.json()}
}
const download=await fetch(base+${JSON.stringify(retained.id)}+'/download')
result.download={status:download.status,size:(await download.arrayBuffer()).byteLength}
dispatchCourseSnapshots()
for(let attempt=0;attempt<200;attempt++) {
 result.resumed=await (await fetch(base+${JSON.stringify(interruptedSnapshot.id)})).json()
 if(['done','error'].includes(result.resumed.status)) break
 await new Promise(resolve=>setTimeout(resolve,30))
}
result.futureAfterDispatch=await (await fetch(base+${JSON.stringify(scheduled.id)})).json()
await new Promise(resolve=>server.close(resolve))
db.close()
console.log(JSON.stringify(result))
`)
  const result = JSON.parse(execFileSync(process.execPath, [filename], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  assert.equal(result.retained.body.status, 'done')
  assert.equal(result.download.status, 200)
  assert.ok(result.download.size > 0)
  assert.equal(result.expired.status, 404)
  assert.equal(fs.existsSync(expired.archive), false)
  assert.equal(result.interrupted.body.status, 'error')
  assert.match(result.interrupted.body.error, /服务重启/)
  assert.equal(result.scheduled.body.status, 'scheduled')
  assert.equal(result.futureAfterDispatch.status, 'scheduled')
  assert.equal(result.interruptedSnapshot.body.status, 'scheduled')
  assert.equal(result.interruptedSnapshot.body.resumed, true)
  assert.equal(result.resumed.status, 'done')
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})
