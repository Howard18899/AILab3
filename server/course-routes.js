import fs from 'node:fs'
import { config } from './config.js'
import { courseSettings, roster, sectionFor, check, enrolled } from './sections.js'
import { setLessonPaths } from './section-routes.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import express from 'express'
import { db, findUserById, getCourseSettings, now, updateCourseSettings } from './db.js'
import {
  copyFromWorkspace, copyToWorkspace, exportDir, inspectWorkspace, listWorkspace, materialDir, safeName,
  streamUpload, submissionDir, workspacePath
} from './course.js'
import { createZip, filesUnder, mergeZips } from './zip.js'
import { notifyStudentRequest } from './notifications.js'
import { exportNewApiAuditArchives, startNewApiAuditWarmup } from './new-api-audit.js'

function ignored(row) {
  try { return JSON.parse(row.ignored_names) } catch { return ['.git', 'node_modules', '.cache', '__pycache__'] }
}

function extensionRequestView(row) {
  return {
    id: row.id, lessonId: row.lesson_id, userId: row.user_id, requestedHours: row.requested_hours,
    baseDeadlineAt: row.base_deadline_at, requestedDeadlineAt: row.requested_deadline_at,
    approvedDeadlineAt: row.status === 'approved' ? (row.approved_deadline_at ?? row.requested_deadline_at) : null,
    reason: row.reason, status: row.status, responseNote: row.response_note,
    lateSubmissionAllowed: lateSubmissionAllowed(row.lesson_id, row.user_id),
    reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at, createdAt: row.created_at,
    username: row.username, displayName: row.display_name
  }
}

function deadlineOverride(lessonId, userId) {
  return db.prepare(`SELECT deadline_at deadlineAt, updated_at updatedAt
    FROM assignment_deadline_overrides WHERE lesson_id = ? AND user_id = ?`).get(lessonId, userId) || null
}

function effectiveDeadline(lessonId, userId, originalDeadline) {
  const override = deadlineOverride(lessonId, userId)
  const baseDeadline = override?.deadlineAt ?? originalDeadline
  if (!baseDeadline) return null
  const approved = db.prepare(`SELECT max(coalesce(approved_deadline_at, requested_deadline_at)) deadline FROM assignment_extension_requests
    WHERE lesson_id = ? AND user_id = ? AND status = 'approved'`).get(lessonId, userId)
  return Math.max(baseDeadline, approved?.deadline || 0)
}

function isLate(createdAt, deadlineAt) {
  return Boolean(deadlineAt && createdAt > deadlineAt)
}

function submissionStatus(row, deadlineAt = undefined) {
  if (!row) return 'missing'
  if (isLate(row.created_at, deadlineAt)) return 'late'
  const lessonRow = lesson(row.lesson_id)
  if (lessonRow?.deadline_at && row.created_at > lessonRow.deadline_at) {
    const approvedExtension = db.prepare(`SELECT 1 FROM assignment_extension_requests
      WHERE lesson_id = ? AND user_id = ? AND status = 'approved'
        AND coalesce(approved_deadline_at, requested_deadline_at) >= ? LIMIT 1`)
      .get(row.lesson_id, row.user_id, row.created_at)
    if (approvedExtension) return 'approved_extension'
  }
  return 'on_time'
}

const hourMs = 3600000

function validHours(hours) {
  return Number.isInteger(hours) && hours >= 1 && hours <= 8760
}

function lateSubmissionPolicy(lessonId, userId, at = now()) {
  const row = lesson(lessonId)
  const course = courseSettings(row.section_id)
  const deadline = userId ? effectiveDeadline(lessonId, userId, row.deadline_at) : row.deadline_at
  const hours = row.late_hours ?? (course.COURSE_LATE_ENABLED === '1' ? Number(course.COURSE_LATE_HOURS) : 0)
  const manual = db.prepare('SELECT * FROM lesson_extensions WHERE lesson_id=? AND user_id=?').get(lessonId, userId)
  const automaticLateSubmissionUntil = deadline && hours ? deadline + hours * hourMs : null
  let lateSubmissionUntil = automaticLateSubmissionUntil
  let personal = false
  if (manual?.late_hours != null) {
    personal = true
    lateSubmissionUntil = manual.enabled ? Math.max(deadline || 0, manual.updated_at) + manual.late_hours * hourMs : null
  } else if (manual?.enabled) {
    // Legacy grants issued after the original one-week window were open-ended.
    const legacyEnd = row.deadline_at ? row.deadline_at + 168 * hourMs : null
    if (!legacyEnd || manual.updated_at >= legacyEnd) {
      personal = true
      lateSubmissionUntil = null
    } else if (at < legacyEnd && (!lateSubmissionUntil || legacyEnd > lateSubmissionUntil)) {
      personal = true
      lateSubmissionUntil = legacyEnd
    }
  }
  const lateSubmissionAllowed = Boolean(deadline && at > deadline &&
    (lateSubmissionUntil ? at < lateSubmissionUntil : personal && manual.enabled))
  return { lateSubmissionAllowed, lateSubmissionUntil, personalLateHours: manual?.late_hours ?? null,
    automaticLateSubmission: !personal && lateSubmissionAllowed, automaticLateSubmissionUntil }
}

function savePersonalLateHours(row, userId, hours, time) {
  db.prepare(`INSERT INTO lesson_extensions (lesson_id,user_id,enabled,updated_at,late_hours) VALUES (?,?,?,?,?)
    ON CONFLICT(lesson_id,user_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at,late_hours=excluded.late_hours`)
    .run(row.id, userId, hours > 0 ? 1 : 0, time, hours)
}

function lateSubmissionAllowed(lessonId, userId, at = now()) {
  return lateSubmissionPolicy(lessonId, userId, at).lateSubmissionAllowed
}

function recalculateLate(lessonId, userId = null) {
  const row = lesson(lessonId)
  if (!row) return
  const userIds = userId === null
    ? db.prepare('SELECT DISTINCT user_id FROM assignment_submissions WHERE lesson_id = ?').all(row.id).map((item) => item.user_id)
    : [userId]
  const update = db.prepare('UPDATE assignment_submissions SET late = ? WHERE id = ?')
  for (const targetId of userIds) {
    const deadlineAt = effectiveDeadline(row.id, targetId, row.deadline_at)
    const submissions = db.prepare('SELECT id,created_at FROM assignment_submissions WHERE lesson_id = ? AND user_id = ?').all(row.id, targetId)
    for (const submission of submissions) update.run(isLate(submission.created_at, deadlineAt) ? 1 : 0, submission.id)
  }
}

function csvCell(value) {
  return `"${String(value ?? '').replaceAll('"', '""')}"`
}

function lessonView(row, userId = null, includeHistory = false) {
  const materials = includeHistory
    ? db.prepare('SELECT * FROM lesson_materials WHERE lesson_id = ? ORDER BY filename, id DESC').all(row.id)
    : db.prepare(`SELECT * FROM lesson_materials WHERE lesson_id = ? AND id IN
      (SELECT max(id) FROM lesson_materials WHERE lesson_id = ? GROUP BY filename) ORDER BY filename`).all(row.id, row.id)
  const submissions = userId ? db.prepare(`SELECT * FROM assignment_submissions
    WHERE lesson_id = ? AND user_id = ? ORDER BY version DESC`).all(row.id, userId) : []
  const extensionRequests = userId ? db.prepare(`SELECT * FROM assignment_extension_requests
    WHERE lesson_id = ? AND user_id = ? ORDER BY created_at DESC`).all(row.id, userId) : []
  const pendingExtensionCount = userId ? undefined : db.prepare(`SELECT count(*) count FROM assignment_extension_requests r
    JOIN users u ON u.id = r.user_id
    WHERE r.lesson_id = ? AND r.status = 'pending' AND u.disabled = 0`).get(row.id).count
  const latestMaterialIds = new Set(db.prepare('SELECT max(id) id FROM lesson_materials WHERE lesson_id = ? GROUP BY filename').all(row.id).map((item) => item.id))
  const versionCounts = new Map()
  const versionById = new Map()
  for (const item of [...materials].sort((left, right) => left.id - right.id)) {
    const version = (versionCounts.get(item.filename) || 0) + 1
    versionCounts.set(item.filename, version)
    versionById.set(item.id, version)
  }
  const effectiveDeadlineAt = userId ? effectiveDeadline(row.id, userId, row.deadline_at) : row.deadline_at
  return {
    exempt: !!userId && !!db.prepare('SELECT 1 FROM lesson_exemptions WHERE lesson_id=? AND user_id=?').get(row.id,userId),
    id: row.id, position: row.position, title: row.title, lessonDate: row.lesson_date,
    description: row.description, assignmentInstructions: row.assignment_instructions,
    coursewarePath: row.courseware_path, assignmentPath: row.assignment_path,
    deadlineAt: row.deadline_at, effectiveDeadlineAt, lateHours: row.late_hours,
    ...lateSubmissionPolicy(row.id, userId),
    published: Boolean(row.published), maxBytes: row.max_bytes,
    maxFiles: row.max_files, ignoredNames: ignored(row),
    materials: materials.map((item) => ({ id: item.id, filename: item.filename, size: item.size, createdAt: item.created_at, current: latestMaterialIds.has(item.id), version: versionById.get(item.id) || 1 })),
    submissions: submissions.map((item) => submissionView(item, effectiveDeadlineAt)), extensionRequests: extensionRequests.map(extensionRequestView), pendingExtensionCount,
    createdAt: row.created_at, updatedAt: row.updated_at
  }
}

function submissionView(row, deadlineAt = undefined, includePrivate = false) {
  const view = {
    id: row.id, lessonId: row.lesson_id, userId: row.user_id, version: row.version,
    sourcePath: row.source_path, standardPath: Boolean(row.standard_path), originalName: row.original_name,
    size: row.size, fileCount: row.file_count,
    late: deadlineAt === undefined ? Boolean(row.late) : isLate(row.created_at, deadlineAt),
    status: submissionStatus(row, deadlineAt),
    note: row.note || '', adminNote: row.admin_note || '', adminNoteAt: row.admin_note_at,
    createdAt: row.created_at,
    username: row.username, displayName: row.display_name
  }
  if (includePrivate) {
    view.privateNote = row.private_note || ''
    view.privateNoteAt = row.private_note_at
  }
  return view
}

function lesson(id, publishedOnly = false) {
  return db.prepare(`SELECT * FROM course_lessons WHERE id = ?${publishedOnly ? ' AND published = 1' : ''}`).get(Number(id))
}

function previousLesson(row) {
  return db.prepare(`SELECT * FROM course_lessons
    WHERE section_id IS ? AND (position < ? OR (position = ? AND id < ?))
    ORDER BY position DESC, id DESC LIMIT 1`).get(row.section_id,row.position, row.position, row.id) || null
}

const submissionExportJobs = new Map()
const activeSubmissionExports = new Map()
let submissionExportQueue = Promise.resolve()
const exportRetentionMs = 30 * 60_000
const snapshotRetentionMs = 7 * 86_400_000
const exportJobDir = path.join(exportDir, 'jobs')
const exportPartsDir = path.join(exportDir, 'parts')
let jobsRestored = false
let activeArchiveBuilds = 0
let launchSnapshot = null

export function dispatchCourseSnapshots(asOf = Date.now()) {
  if (!launchSnapshot) return
  for (const job of submissionExportJobs.values()) {
    if (job.kind !== 'snapshot' || job.status !== 'scheduled' || job.scheduledAt > asOf) continue
    try { launchSnapshot(job) } catch (error) {
      job.status = 'error'
      job.error = error.message || '快照任务启动失败'
      job.updatedAt = Date.now()
      job.expiresAt = Date.now() + snapshotRetentionMs
      try { saveExportJob(job) } catch {}
    }
  }
}

async function mapConcurrent(items, limit, task) {
  const results = new Array(items.length)
  let cursor = 0
  let failure
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length && !failure) {
      const index = cursor++
      try { results[index] = await task(items[index], index) } catch (error) { failure = error }
    }
  }))
  if (failure) throw failure
  return results
}

function saveExportJob(job) {
  fs.mkdirSync(exportJobDir, { recursive: true, mode: 0o700 })
  const filename = path.join(exportJobDir, `${job.id}.json`)
  const temporary = `${filename}.tmp`
  fs.writeFileSync(temporary, JSON.stringify({ ...job, downloads: 0 }), { mode: 0o600 })
  fs.renameSync(temporary, filename)
}

function pruneSubmissionExportJobs() {
  for (const [id, job] of submissionExportJobs) {
    if (['running', 'queued', 'scheduled'].includes(job.status) || job.downloads || job.expiresAt > Date.now()) continue
    if (job.archive) fs.rmSync(job.archive, { force: true })
    fs.rmSync(path.join(exportJobDir, `${id}.json`), { force: true })
    submissionExportJobs.delete(id)
  }
  if (activeArchiveBuilds || !fs.existsSync(exportDir)) return
  if (fs.existsSync(exportPartsDir)) for (const name of fs.readdirSync(exportPartsDir)) {
    if (!/^[a-f0-9]{64}\.zip(?:\.[a-f0-9-]{36}\.tmp)?$/.test(name)) continue
    const filename = path.join(exportPartsDir, name)
    if (fs.statSync(filename).mtimeMs < Date.now() - snapshotRetentionMs) fs.rmSync(filename, { force: true })
  }
  const retained = new Set([...submissionExportJobs.values()].map((job) => job.archive).filter(Boolean))
  for (const name of fs.readdirSync(exportDir)) {
    if (!/^(?:[a-f0-9-]{36}\.zip|(?:fallback|relay-logs|parts-run)-[a-f0-9-]{36}|submissions-[a-f0-9-]{36}\.csv)$/.test(name)) continue
    const filename = path.join(exportDir, name)
    if (!retained.has(filename) && fs.statSync(filename).mtimeMs < Date.now() - exportRetentionMs) {
      fs.rmSync(filename, { recursive: true, force: true })
    }
  }
}

function restoreExportJobs() {
  if (jobsRestored) return
  jobsRestored = true
  if (!fs.existsSync(exportJobDir)) return
  for (const name of fs.readdirSync(exportJobDir)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue
    try {
      const job = JSON.parse(fs.readFileSync(path.join(exportJobDir, name), 'utf8'))
      if (`${job.id}.json` !== name || (job.archive && path.dirname(job.archive) !== exportDir)) continue
      if (['running', 'queued'].includes(job.status)) {
        if (job.kind === 'snapshot') {
          job.status = 'scheduled'
          job.scheduledAt = Date.now()
          job.resumed = true
        } else {
          job.status = 'error'
          job.error = '服务重启中断了导出，请再次点击导出；已整理的对话记录会继续复用'
          job.expiresAt = Date.now() + exportRetentionMs
        }
        saveExportJob(job)
      }
      job.downloads = 0
      submissionExportJobs.set(job.id, job)
    } catch { /* An incomplete metadata write is not a downloadable archive. */ }
  }
  pruneSubmissionExportJobs()
}

export function startCourseExportMaintenance() {
  restoreExportJobs()
  const cleanup = setInterval(pruneSubmissionExportJobs, 60_000).unref()
  dispatchCourseSnapshots()
  const schedule = setInterval(dispatchCourseSnapshots, 5000).unref()
  const stopWarmup = startNewApiAuditWarmup(() => {
    const first = db.prepare('SELECT min(created_at) createdAt FROM course_lessons').get().createdAt
    if (!first) return []
    const endAt = now()
    const startAt = Math.max(first, endAt - 368 * 86_400_000)
    return db.prepare("SELECT new_api_user_id userId FROM users WHERE role='student' AND disabled=0 AND new_api_user_id IS NOT NULL")
      .all().map((user) => ({ ...user, startAt, endAt }))
  })
  return () => { clearInterval(cleanup); clearInterval(schedule); stopWarmup() }
}

export function cancelSectionExports(sectionId) {
  for (const job of submissionExportJobs.values()) {
    if (job.sectionId!==sectionId || !['scheduled','queued'].includes(job.status)) continue
    job.status='cancelled'
    job.updatedAt=now()
    job.expiresAt=now()+exportRetentionMs
    if (activeSubmissionExports.get(job.key)===job.id) activeSubmissionExports.delete(job.key)
    saveExportJob(job)
  }
}

function updateSubmissionExportProgress(job, update) {
  const stage = update.phase || job.progress.phase
  const tasks = job.progress.tasks || {}
  if (['collecting', 'auditing', 'packing'].includes(stage)) {
    tasks[stage] = { ...tasks[stage], ...update, updatedAt: Date.now() }
  }
  const phase = ['collecting', 'auditing'].includes(stage) ? 'preparing' : stage
  // Workload and throughput differ drastically between these stages. Report
  // actual counters instead of an arbitrary weighted percentage/remaining ETA.
  job.progress = { phase, tasks, percent: stage === 'done' ? 100 : null, etaSeconds: null }
  job.updatedAt = Date.now()
  if (job.updatedAt - (job.progressSavedAt || 0) >= 2000) {
    job.progressSavedAt = job.updatedAt
    try { saveExportJob(job) } catch {
      // A progress notification must never crash the HTTP process on disk-full.
      job.progress.persistenceWarning = '进度暂未保存至磁盘'
    }
  }
}

function publicSubmissionExportJob(job) {
  return {
    jobId: job.id, status: job.status, kind: job.kind || 'download', lessonId: job.lessonId,
    scheduledAt: job.scheduledAt || null, completedAt: job.completedAt || null,
    createdAt: job.createdAt || job.startedAt, resumed: Boolean(job.resumed),
    details: job.details || null,
    progress: { ...job.progress,
      elapsedSeconds: Math.max(0, Math.floor(((job.status === 'running' ? Date.now() : job.updatedAt) - job.startedAt) / 1000)),
      idleSeconds: Math.max(0, Math.floor((Date.now() - job.updatedAt) / 1000)) },
    filename: job.filename || null,
    downloadUrl: job.status === 'done' ? `/lab-api/admin/course/exports/${job.id}/download` : null,
    error: job.status === 'error' ? job.error : null,
    expiresAt: job.expiresAt || null
  }
}

async function sendStored(res, storedPath, downloadName) {
  if (!fs.existsSync(storedPath)) return res.status(404).json({ error: '保存的文件已不存在' })
  const stat = fs.statSync(storedPath)
  if (stat.isFile()) return res.download(storedPath, safeName(downloadName))
  const archive = path.join(exportDir, `${Date.now()}-${Math.random().toString(16).slice(2)}.zip`)
  await createZip(archive, filesUnder(storedPath, safeName(downloadName)))
  res.download(archive, `${safeName(downloadName)}.zip`, () => fs.rm(archive, { force: true }, () => {}))
}

function parseLessonBody(body, existing = {}) {
  const title = String(body.title ?? existing.title ?? '').trim()
  if (!title || title.length > 100) throw new Error('课次标题需为 1–100 个字符')
  const position = Number(body.position ?? existing.position ?? 0)
  const maxBytes = Number(body.maxBytes ?? existing.max_bytes ?? 524288000)
  const maxFiles = Number(body.maxFiles ?? existing.max_files ?? 5000)
  const coursewarePath = workspacePath(body.coursewarePath ?? existing.courseware_path ?? `course/${title}/materials`)
  const assignmentPath = workspacePath(body.assignmentPath ?? existing.assignment_path ?? `course/${title}/homework`)
  const lateHours = body.lateHours === undefined ? existing.late_hours ?? null : body.lateHours
  if (lateHours !== null && lateHours !== 0 && !validHours(lateHours)) throw new Error('晚交时长须为 1–8760 的整数小时')
  const rawDeadline = body.deadlineAt === undefined ? existing.deadline_at ?? null : body.deadlineAt
  const deadlineAt = rawDeadline === null || rawDeadline === '' ? null : Number(rawDeadline)
  const ignoredNames = Array.isArray(body.ignoredNames) ? body.ignoredNames.map((name) => safeName(name)).filter(Boolean) : ignored(existing)
  if (!Number.isInteger(position) || position < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 5 * 1024 ** 3 || !Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 50000) throw new Error('课次顺序或文件限制无效')
  if (deadlineAt !== null && !Number.isSafeInteger(deadlineAt)) throw new Error('截止时间无效')
  return {
    title, position, maxBytes, maxFiles, lateHours, coursewarePath, assignmentPath, deadlineAt,
    lessonDate: String(body.lessonDate ?? existing.lesson_date ?? '').slice(0, 10) || null,
    description: String(body.description ?? existing.description ?? '').slice(0, 5000),
    assignmentInstructions: String(body.assignmentInstructions ?? existing.assignment_instructions ?? '').slice(0, 10000),
    published: body.published === undefined ? Boolean(existing.published) : Boolean(body.published),
    ignoredNames: [...new Set(ignoredNames)].slice(0, 30)
  }
}

export function courseRouter({ auth, adminOnly, readyStudent, audit, scope = (_q,_r,next)=>next() }) {
  const router = express.Router()
  if (!config.demo) restoreExportJobs()

  router.get('/course', auth, readyStudent, (req, res) => {
    const rows = db.prepare('SELECT * FROM course_lessons WHERE section_id IS ? AND published=1 ORDER BY position DESC,id DESC').all(req.section?.id ?? null)
    res.json({ course: courseSettings(req.section?.id ?? null), lessons: rows.map((row) => lessonView(row, req.user.id)) })
  })

  router.get('/course/workspace', auth, readyStudent, async (req, res) => {
    res.json({ entries: await listWorkspace(req.user.id, String(req.query.path || '')), path: String(req.query.path || '') })
  })

  router.get('/course/workspace-summary', auth, readyStudent, async (req, res) => {
    const row = lesson(req.query.lessonId, true)
    if (!row) return res.status(404).json({ error: '课次不存在或尚未发布' })
    res.json(await inspectWorkspace(req.user.id, String(req.query.path || ''), ignored(row)))
  })

  router.post('/course/lessons/:id/submit', auth, readyStudent, async (req, res) => {
    const row = lesson(req.params.id, true)
    if (!row) return res.status(404).json({ error: '课次不存在或尚未发布' })
    const effectiveDeadlineAt = effectiveDeadline(row.id, req.user.id, row.deadline_at)
    // Use the time the submission was accepted, so copying a large workspace
    // across the deadline cannot silently turn an on-time submission into a late one.
    const createdAt = now()
    if (isLate(createdAt, effectiveDeadlineAt)) {
      if (!lateSubmissionAllowed(row.id, req.user.id, createdAt)) {
        return res.status(409).json({ error: '本节作业已截止，请申请延期或联系老师开放晚交' })
      }
      if (req.body?.confirmLate !== true) {
        const previousOnTime = db.prepare(`SELECT id FROM assignment_submissions
          WHERE lesson_id = ? AND user_id = ? AND created_at <= ? LIMIT 1`).get(row.id, req.user.id, effectiveDeadlineAt)
        return res.status(409).json({ code: 'LATE_CONFIRMATION_REQUIRED', error: previousOnTime
          ? '如果你现在提交，状态将会被标记为晚交，尽管你在截止时间以前提交过'
          : '如果你现在提交，状态将会被标记为晚交' })
      }
    }
    const note = String(req.body?.note || '').trim()
    if (note.length > 500) return res.status(400).json({ error: '提交备注最多 500 个字符' })
    const sourcePath = workspacePath(req.body?.path || row.assignment_path)
    const latest = db.prepare('SELECT max(version) version FROM assignment_submissions WHERE lesson_id = ? AND user_id = ?').get(row.id, req.user.id)
    const version = (latest.version || 0) + 1
    const storedName = `${row.id}-${req.user.id}-${version}-${Date.now()}`
    const destination = path.join(submissionDir, storedName)
    const copied = await copyFromWorkspace(req.user.id, sourcePath, destination, { maxBytes: row.max_bytes, maxFiles: row.max_files }, ignored(row))
    if (req.section) sectionFor(req.user,req.section.id,true)
    const result = db.prepare(`INSERT INTO assignment_submissions
      (lesson_id, user_id, version, source_path, standard_path, stored_name, original_name, size, file_count, late, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, req.user.id, version, sourcePath,
      sourcePath === row.assignment_path ? 1 : 0, storedName, copied.originalName, copied.size, copied.fileCount,
      isLate(createdAt, effectiveDeadlineAt) ? 1 : 0, note, createdAt)
    audit(req.user.id, 'course.assignment_submitted', req.user.id, { lessonId: row.id, version, sourcePath, hasNote: Boolean(note) })
    res.status(201).json({ submission: submissionView(db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(Number(result.lastInsertRowid)), effectiveDeadlineAt) })
  })

  router.post('/course/lessons/:id/extension-requests', auth, readyStudent, (req, res) => {
    const row = lesson(req.params.id, true)
    if (!row) return res.status(404).json({ error: '课次不存在或尚未发布' })
    const baseDeadline = effectiveDeadline(row.id, req.user.id, row.deadline_at)
    if (!baseDeadline) return res.status(409).json({ error: '本节作业没有截止时间，无需申请延期' })
    const requestedHours = Number(req.body?.requestedHours)
    const reason = String(req.body?.reason || '').trim()
    if (!Number.isInteger(requestedHours) || requestedHours < 12 || requestedHours > 168 || requestedHours % 12 !== 0) {
      return res.status(400).json({ error: '延期时长须为 12–168 小时，并以 12 小时递增' })
    }
    if (reason.length < 10 || reason.length > 500) return res.status(400).json({ error: '申请理由需为 10–500 个字符' })
    const pending = db.prepare(`SELECT id FROM assignment_extension_requests
      WHERE lesson_id = ? AND user_id = ? AND status = 'pending'`).get(row.id, req.user.id)
    if (pending) return res.status(409).json({ error: '已有待审批申请，请等待老师处理' })
    const requestedDeadline = baseDeadline + requestedHours * 60 * 60 * 1000
    const createdAt = now()
    const result = db.prepare(`INSERT INTO assignment_extension_requests
      (lesson_id,user_id,requested_hours,base_deadline_at,requested_deadline_at,reason,status,created_at)
      VALUES (?,?,?,?,?,?,'pending',?)`).run(row.id, req.user.id, requestedHours, baseDeadline, requestedDeadline, reason, createdAt)
    const request = db.prepare('SELECT * FROM assignment_extension_requests WHERE id = ?').get(Number(result.lastInsertRowid))
    audit(req.user.id, 'course.extension_requested', req.user.id, { lessonId: row.id, requestId: request.id, requestedHours, requestedDeadline })
    void notifyStudentRequest('extension', { user: req.user, request, lesson: row })
    res.status(201).json({ request: extensionRequestView(request) })
  })

  router.patch('/course/extension-requests/:id', auth, readyStudent, (req, res) => {
    const request = db.prepare('SELECT * FROM assignment_extension_requests WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id)
    if (!request) return res.status(404).json({ error: '延期申请不存在' })
    if (request.status !== 'pending') return res.status(409).json({ error: '只有待审批申请可以修改' })
    const row = lesson(request.lesson_id, true)
    if (!row) return res.status(404).json({ error: '课次不存在或尚未发布' })
    const baseDeadline = effectiveDeadline(row.id, req.user.id, row.deadline_at)
    if (!baseDeadline) return res.status(409).json({ error: '本节作业没有截止时间，无需申请延期' })
    const requestedHours = Number(req.body?.requestedHours)
    const reason = String(req.body?.reason || '').trim()
    if (!Number.isInteger(requestedHours) || requestedHours < 12 || requestedHours > 168 || requestedHours % 12 !== 0) {
      return res.status(400).json({ error: '延期时长须为 12–168 小时，并以 12 小时递增' })
    }
    if (reason.length < 10 || reason.length > 500) return res.status(400).json({ error: '申请理由需为 10–500 个字符' })
    db.prepare(`UPDATE assignment_extension_requests SET requested_hours=?,reason=?,base_deadline_at=?,requested_deadline_at=?
      WHERE id=? AND status='pending'`).run(requestedHours, reason, baseDeadline, baseDeadline + requestedHours * 60 * 60 * 1000, request.id)
    audit(req.user.id, 'course.extension_updated', req.user.id, { lessonId: row.id, requestId: request.id, requestedHours })
    res.json({ request: extensionRequestView(db.prepare('SELECT * FROM assignment_extension_requests WHERE id=?').get(request.id)) })
  })

  router.delete('/course/extension-requests/:id', auth, readyStudent, (req, res) => {
    const request = db.prepare('SELECT * FROM assignment_extension_requests WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id)
    if (!request) return res.status(404).json({ error: '延期申请不存在' })
    const result = db.prepare("UPDATE assignment_extension_requests SET status='withdrawn' WHERE id=? AND status='pending'").run(request.id)
    if (!result.changes) return res.status(409).json({ error: '只有待审批申请可以撤回' })
    audit(req.user.id, 'course.extension_withdrawn', req.user.id, { lessonId: request.lesson_id, requestId: request.id })
    res.json({ ok: true })
  })

  router.get('/course/materials/:id/download', auth, readyStudent, async (req, res) => {
    const material = db.prepare(`SELECT m.* FROM lesson_materials m JOIN course_lessons l ON l.id=m.lesson_id
      WHERE m.id = ? AND l.published = 1`).get(Number(req.params.id))
    if (!material) return res.status(404).json({ error: '课件不存在' })
    const row = lesson(material.lesson_id, true)
    if (!req.section?.archived) await copyToWorkspace(req.user.id, [], row.assignment_path)
    audit(req.user.id, 'course.assignment_directory_prepared', req.user.id, { lessonId: row.id, path: row.assignment_path, trigger: 'material_download' })
    return sendStored(res, path.join(materialDir, material.stored_name), material.filename)
  })

  router.post('/course/lessons/:id/copy-materials', auth, readyStudent, async (req, res) => {
    const row = lesson(req.params.id, true)
    if (!row) return res.status(404).json({ error: '课次不存在或尚未发布' })
    const materials = db.prepare(`SELECT * FROM lesson_materials WHERE lesson_id = ? AND id IN
      (SELECT max(id) FROM lesson_materials WHERE lesson_id = ? GROUP BY filename)`).all(row.id, row.id)
    if (!materials.length) return res.status(409).json({ error: '本节课还没有课件' })
    await copyToWorkspace(req.user.id, materials.map((item) => ({ path: path.join(materialDir, item.stored_name), filename: item.filename })), row.courseware_path)
    await copyToWorkspace(req.user.id, [], row.assignment_path)
    audit(req.user.id, 'course.materials_copied', req.user.id, { lessonId: row.id, count: materials.length })
    res.json({ ok: true, path: `/workspace/${row.courseware_path}` })
  })

  router.get('/course/submissions/:id/download', auth, scope, (req, res) => {
    const submission = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(Number(req.params.id))
    if (!submission || (req.user.role === 'student' && submission.user_id !== req.user.id)) return res.status(404).json({ error: '提交记录不存在' })
    return sendStored(res, path.join(submissionDir, submission.stored_name), submission.original_name)
  })

  router.get('/admin/course', auth, adminOnly, (req, res) => {
    const rows = db.prepare('SELECT * FROM course_lessons WHERE section_id IS ? ORDER BY position DESC,id DESC').all(req.section?.id ?? null)
    res.json({ course: courseSettings(req.section?.id ?? null), lessons: rows.map((row) => lessonView(row, null, true)) })
  })

  router.put('/admin/course', auth, adminOnly, (req, res) => {
    const courseName = String(req.body?.COURSE_NAME || '').trim()
    if (!courseName || courseName.length > 100) return res.status(400).json({ error: '课程名称需为 1–100 个字符' })
    const settings = { ...courseSettings(req.section?.id ?? null), COURSE_NAME: courseName }
    if (req.user.role==='teacher') check(courseName===getCourseSettings().COURSE_NAME,'课程名称由管理员统一设置')
    if (req.body.lateEnabled !== undefined) {
      if (typeof req.body.lateEnabled !== 'boolean') return res.status(400).json({ error: '请选择课程默认晚交规则' })
      settings.COURSE_LATE_ENABLED = req.body.lateEnabled ? '1' : '0'
    }
    if (req.body.lateHours !== undefined) {
      if (!validHours(req.body.lateHours)) return res.status(400).json({ error: '默认晚交时长须为 1–8760 的整数小时' })
      settings.COURSE_LATE_HOURS = String(req.body.lateHours)
    }
    if (req.section) {
      db.prepare('UPDATE sections SET late_enabled=?,late_hours=? WHERE id=?').run(Number(settings.COURSE_LATE_ENABLED), Number(settings.COURSE_LATE_HOURS),req.section.id)
      if (req.user.role==='admin') updateCourseSettings({...getCourseSettings(),COURSE_NAME:courseName})
    } else updateCourseSettings(settings)
    const course = courseSettings(req.section?.id ?? null)
    audit(req.user.id, 'admin.course_updated', null, {...course,sectionId:req.section?.id})
    res.json({ course })
  })

  router.post('/admin/course/lessons', auth, adminOnly, (req, res) => {
    let value
    try { value = parseLessonBody(req.body) } catch (error) { return res.status(400).json({ error: error.message }) }
    const time = now()
    const result = db.prepare(`INSERT INTO course_lessons
      (position,title,lesson_date,description,assignment_instructions,courseware_path,assignment_path,deadline_at,published,max_bytes,max_files,ignored_names,late_hours,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(value.position, value.title, value.lessonDate, value.description,
      value.assignmentInstructions, value.coursewarePath, value.assignmentPath, value.deadlineAt, value.published ? 1 : 0,
      value.maxBytes, value.maxFiles, JSON.stringify(value.ignoredNames), value.lateHours, time, time)
    if (req.section) {
      db.prepare('UPDATE course_lessons SET section_id=? WHERE id=?').run(req.section.id,result.lastInsertRowid)
      setLessonPaths(req.section.id,Number(result.lastInsertRowid))
    }
    const row = lesson(Number(result.lastInsertRowid))
    audit(req.user.id, 'admin.lesson_created', null, { lessonId: row.id, title: row.title })
    res.status(201).json({ lesson: lessonView(row) })
  })

  router.put('/admin/course/lessons/:id', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    let value
    try { value = parseLessonBody(req.body, row) } catch (error) { return res.status(400).json({ error: error.message }) }
    db.prepare(`UPDATE course_lessons SET position=?,title=?,lesson_date=?,description=?,assignment_instructions=?,courseware_path=?,assignment_path=?,deadline_at=?,published=?,max_bytes=?,max_files=?,ignored_names=?,late_hours=?,updated_at=? WHERE id=?`)
      .run(value.position, value.title, value.lessonDate, value.description, value.assignmentInstructions, value.coursewarePath,
        value.assignmentPath, value.deadlineAt, value.published ? 1 : 0, value.maxBytes, value.maxFiles, JSON.stringify(value.ignoredNames), value.lateHours, now(), row.id)
    if (req.section) setLessonPaths(req.section.id,row.id)
    recalculateLate(row.id)
    audit(req.user.id, 'admin.lesson_updated', null, { lessonId: row.id })
    res.json({ lesson: lessonView(lesson(row.id)) })
  })

  router.delete('/admin/course/lessons/:id', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const count = db.prepare('SELECT count(*) count FROM assignment_submissions WHERE lesson_id = ?').get(row.id).count
    if (count) return res.status(409).json({ error: '该课次已有提交记录，请先隐藏；为防止误删不能直接删除' })
    const materials = db.prepare('SELECT stored_name FROM lesson_materials WHERE lesson_id = ?').all(row.id)
    db.prepare('DELETE FROM course_lessons WHERE id = ?').run(row.id)
    for (const item of materials) fs.rm(path.join(materialDir, item.stored_name), { force: true }, () => {})
    audit(req.user.id, 'admin.lesson_deleted', null, { lessonId: row.id, sectionId:row.section_id })
    res.json({ ok: true })
  })

  router.post('/admin/course/lessons/:id/materials', auth, adminOnly, async (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const filename = safeName(decodeURIComponent(String(req.headers['x-file-name'] || '')))
    const storedName = `${row.id}-${Date.now()}-${Math.random().toString(16).slice(2)}-${filename}`
    const destination = path.join(materialDir, storedName)
    const size = await streamUpload(req, destination, row.max_bytes)
    if (req.section) {
      try { sectionFor(req.user,req.section.id,true); check(lesson(row.id)?.section_id===req.section.id) }
      catch(e) { fs.rmSync(destination,{force:true});throw e }
    }
    const result = db.prepare('INSERT INTO lesson_materials (lesson_id, filename, stored_name, size, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.id, filename, storedName, size, req.user.id, now())
    audit(req.user.id, 'admin.material_uploaded', null, { lessonId: row.id, filename, size })
    res.status(201).json({ material: db.prepare('SELECT * FROM lesson_materials WHERE id = ?').get(Number(result.lastInsertRowid)) })
  })

  router.get('/admin/course/materials/:id/download', auth, adminOnly, (req, res) => {
    const material = db.prepare('SELECT * FROM lesson_materials WHERE id = ?').get(Number(req.params.id))
    if (!material) return res.status(404).json({ error: '课件不存在' })
    return sendStored(res, path.join(materialDir, material.stored_name), material.filename)
  })

  router.patch('/admin/course/materials/:id', auth, adminOnly, (req, res) => {
    const material = db.prepare('SELECT * FROM lesson_materials WHERE id = ?').get(Number(req.params.id))
    if (!material) return res.status(404).json({ error: '课件不存在' })
    const filename = safeName(String(req.body?.filename || ''))
    if (!String(req.body?.filename || '').trim()) return res.status(400).json({ error: '请输入新的课件名称' })
    const conflict = db.prepare('SELECT id FROM lesson_materials WHERE lesson_id = ? AND filename = ? AND filename != ?').get(material.lesson_id, filename, material.filename)
    if (conflict) return res.status(409).json({ error: '本节课已有同名课件，请先删除或换一个名称' })
    db.prepare('UPDATE lesson_materials SET filename = ? WHERE lesson_id = ? AND filename = ?').run(filename, material.lesson_id, material.filename)
    audit(req.user.id, 'admin.material_renamed', null, { lessonId: material.lesson_id, from: material.filename, to: filename })
    res.json({ ok: true, filename })
  })

  router.delete('/admin/course/materials/:id', auth, adminOnly, (req, res) => {
    const material = db.prepare('SELECT * FROM lesson_materials WHERE id = ?').get(Number(req.params.id))
    if (!material) return res.status(404).json({ error: '课件不存在' })
    const versions = db.prepare('SELECT id,stored_name FROM lesson_materials WHERE lesson_id = ? AND filename = ?').all(material.lesson_id, material.filename)
    db.prepare('DELETE FROM lesson_materials WHERE lesson_id = ? AND filename = ?').run(material.lesson_id, material.filename)
    for (const item of versions) fs.rm(path.join(materialDir, item.stored_name), { force: true }, () => {})
    audit(req.user.id, 'admin.material_deleted', null, { lessonId: material.lesson_id, filename: material.filename, versions: versions.length })
    res.json({ ok: true })
  })

  router.post('/admin/course/lessons/:id/distribute', auth, adminOnly, async (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const requestedIds = Array.isArray(req.body?.userIds) ? req.body.userIds.map(Number) : []
    const users = roster(row,false,true).filter(u=>!requestedIds.length || requestedIds.includes(u.id))
    const materials = db.prepare(`SELECT * FROM lesson_materials WHERE lesson_id = ? AND id IN
      (SELECT max(id) FROM lesson_materials WHERE lesson_id = ? GROUP BY filename)`).all(row.id, row.id)
    if (!materials.length) return res.status(409).json({ error: '本节课还没有课件' })
    const sources = materials.map((item) => ({ path: path.join(materialDir, item.stored_name), filename: item.filename }))
    const results = []
    for (const user of users) {
      if (req.section) {
        sectionFor(req.user,req.section.id,true)
        if (!enrolled(req.section.id,user.id)) continue
      }
      try { await copyToWorkspace(user.id, sources, row.courseware_path); results.push({ id: user.id, ok: true }) }
      catch (error) { results.push({ id: user.id, ok: false, error: error.message }) }
    }
    audit(req.user.id, 'admin.materials_distributed', null, { lessonId: row.id, students: users.length, success: results.filter((item) => item.ok).length })
    res.json({ results })
  })

  router.put(['/admin/course/lessons/:id/students/:userId/late-submission', '/admin/course/lessons/:id/late-submission'], auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const ids = req.params.userId ? [Number(req.params.userId)] : req.body?.userIds
    if (!Array.isArray(ids) || !ids.length || !ids.every(Number.isSafeInteger)) return res.status(400).json({ error: '请选择学生' })
    const userIds = [...new Set(ids)]
    const enabled = req.body?.enabled
    if (![true, false, null].includes(enabled)) return res.status(400).json({ error: '请指定是否开放晚交' })
    const hours = req.body.hours === undefined ? row.late_hours || Number(courseSettings(row.section_id).COURSE_LATE_HOURS) : req.body.hours
    if (enabled && !validHours(hours)) return res.status(400).json({ error: '晚交时长须为 1–8760 的整数小时' })
    const time = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of userIds) {
        const user = findUserById(id)
        if (user?.role !== 'student' || user.disabled) {
          db.exec('ROLLBACK')
          return res.status(404).json({ error: '学生不存在或已停用' })
        }
        if (enabled === null) db.prepare('DELETE FROM lesson_extensions WHERE lesson_id=? AND user_id=?').run(row.id, id)
        else savePersonalLateHours(row, id, enabled ? hours : 0, time)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    audit(req.user.id, 'admin.late_submission_updated', null, { lessonId: row.id, userIds, enabled, hours: enabled ? hours : null })
    const students = userIds.map(id => ({ id, ...lateSubmissionPolicy(row.id, id, time) }))
    res.json({ students, ...(req.params.userId ? students[0] : {}) })
  })

  router.put('/admin/course/lessons/:id/students/:userId/deadline', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const user = findUserById(Number(req.params.userId))
    if (!user || user.role !== 'student') return res.status(404).json({ error: '学生不存在' })
    const deadlineAt = Number(req.body?.deadlineAt)
    if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= 0) return res.status(400).json({ error: '个人截止时间无效' })
    const updatedAt = now()
    db.prepare(`INSERT INTO assignment_deadline_overrides (lesson_id,user_id,deadline_at,updated_by,updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(lesson_id,user_id) DO UPDATE SET
      deadline_at=excluded.deadline_at,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .run(row.id, user.id, deadlineAt, req.user.id, updatedAt)
    recalculateLate(row.id, user.id)
    const effectiveDeadlineAt = effectiveDeadline(row.id, user.id, row.deadline_at)
    audit(req.user.id, 'admin.assignment_deadline_updated', user.id, { lessonId: row.id, deadlineAt })
    res.json({ deadlineOverrideAt: deadlineAt, effectiveDeadlineAt, updatedAt })
  })

  router.delete('/admin/course/lessons/:id/students/:userId/deadline', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const user = findUserById(Number(req.params.userId))
    if (!user || user.role !== 'student') return res.status(404).json({ error: '学生不存在' })
    db.prepare('DELETE FROM assignment_deadline_overrides WHERE lesson_id = ? AND user_id = ?').run(row.id, user.id)
    recalculateLate(row.id, user.id)
    const effectiveDeadlineAt = effectiveDeadline(row.id, user.id, row.deadline_at)
    audit(req.user.id, 'admin.assignment_deadline_reset', user.id, { lessonId: row.id, effectiveDeadlineAt })
    res.json({ deadlineOverrideAt: null, effectiveDeadlineAt })
  })

  router.get('/admin/course/lessons/:id/submissions', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const submissions = db.prepare(`SELECT s.*,u.username,u.display_name FROM assignment_submissions s
      JOIN users u ON u.id=s.user_id WHERE s.lesson_id=? ORDER BY u.username,s.version DESC`).all(row.id)
    const students = roster(row,true)
    const extensionRequests = db.prepare(`SELECT r.*,u.username,u.display_name FROM assignment_extension_requests r
      JOIN users u ON u.id=r.user_id WHERE r.lesson_id=? AND u.disabled=0 ORDER BY r.created_at DESC`).all(row.id)
    const deadlines = new Map(students.map((user) => {
      const override = deadlineOverride(row.id, user.id)
      return [user.id, { override, effectiveDeadlineAt: effectiveDeadline(row.id, user.id, row.deadline_at) }]
    }))
    res.json({ submissions: submissions.map((item) => submissionView(item, deadlines.get(item.user_id)?.effectiveDeadlineAt, true)),
      extensionRequests: extensionRequests.map(extensionRequestView),
      students: students.map((user) => ({
        id: user.id, username: user.username, displayName: user.display_name, former: !!user.former,
        ...lateSubmissionPolicy(row.id, user.id),
        deadlineOverrideAt: deadlines.get(user.id).override?.deadlineAt || null,
        effectiveDeadlineAt: deadlines.get(user.id).effectiveDeadlineAt
      })) })
  })

  router.get('/admin/course/submissions/:id/files', auth, adminOnly, (req, res) => {
    const submission = db.prepare(`SELECT s.*,u.username,u.display_name FROM assignment_submissions s
      JOIN users u ON u.id=s.user_id WHERE s.id=?`).get(Number(req.params.id))
    if (!submission) return res.status(404).json({ error: '提交记录不存在' })
    const storedPath = path.join(submissionDir, submission.stored_name)
    if (!fs.existsSync(storedPath)) return res.status(404).json({ error: '提交快照文件已不存在' })
    const stat = fs.statSync(storedPath)
    const files = stat.isDirectory()
      ? filesUnder(storedPath).slice(0, 2000).map((item) => ({ path: item.name, size: fs.statSync(item.path).size }))
      : [{ path: submission.original_name, size: stat.size }]
    const row = lesson(submission.lesson_id)
    const effectiveDeadlineAt = effectiveDeadline(submission.lesson_id, submission.user_id, row?.deadline_at || null)
    res.json({ submission: submissionView(submission, effectiveDeadlineAt, true), files, truncated: submission.file_count > files.length })
  })

  async function buildSubmissionArchive(row, includeRelayLogs, onProgress = () => {}) {
    const students = roster(row,true)
    const runId = randomUUID()
    const fallbackRoot = path.join(exportDir, `fallback-${runId}`)
    const partsRoot = path.join(exportDir, `parts-run-${runId}`)
    const relayRoot = includeRelayLogs ? path.join(exportDir, `relay-logs-${runId}`) : null
    const exportedAt = now()
    const previous = includeRelayLogs ? previousLesson(row) : null
    // Freeze metadata before starting either branch, so a submission arriving
    // during collection cannot change the assignment/dialogue pairing.
    const plans = students.map((user) => {
      const item = db.prepare(`SELECT * FROM assignment_submissions WHERE lesson_id=? AND user_id=?
        ORDER BY version DESC LIMIT 1`).get(row.id, user.id)
      return {
        user, item, prefix: safeName(`${user.username}-${user.display_name}`),
        effectiveDeadlineAt: effectiveDeadline(row.id, user.id, row.deadline_at),
        startAt: Math.max(user.joined_at || 0,previous ? (effectiveDeadline(previous.id, user.id, previous.deadline_at) || previous.created_at) : row.created_at),
        endAt: item?.created_at || exportedAt,
        outputDir: relayRoot ? path.join(relayRoot, `${user.id}`) : null
      }
    })
    const relayWindows = plans.filter(({ user }) => user.new_api_user_id && !user.former).map((plan) => ({
      userId: plan.user.new_api_user_id, startAt: plan.startAt, endAt: plan.endAt, outputDir: plan.outputDir
    }))
    let reportPath
    activeArchiveBuilds += 1
    try {
      let collected = 0
      const activeStudents = new Map()
      const collectedCounts = { submitted: 0, fallback: 0, missing: 0 }
      const reportCollection = () => onProgress({ phase: 'collecting', completed: collected, total: students.length,
        ...collectedCounts, activeStudents: [...activeStudents.values()] })
      const collection = mapConcurrent(plans, 2, async (plan) => {
        const { user, item, prefix, effectiveDeadlineAt } = plan
        const late = item ? isLate(item.created_at, effectiveDeadlineAt) : false
        const storedPath = item ? path.join(submissionDir, item.stored_name) : ''
        const result = { entries: [], source: 'missing' }
        activeStudents.set(user.id, `${user.display_name}（${item ? '读取提交快照' : '回收工作区'}）`)
        reportCollection()
        if (item && fs.existsSync(storedPath)) {
          result.entries = fs.statSync(storedPath).isDirectory() ? filesUnder(storedPath, prefix)
            : [{ path: storedPath, name: `${prefix}/${safeName(item.original_name)}` }]
          result.source = 'submitted'
          result.report = [user.username, user.display_name, late ? '晚交' : '已交', '学生提交', item.version,
            new Date(item.created_at).toISOString(), `/workspace/${item.source_path}`, item.file_count, item.size,
            effectiveDeadlineAt ? new Date(effectiveDeadlineAt).toISOString() : '', late ? '是' : '否', item.note || '',
            item.admin_note || '', item.private_note || '', '采用最新冻结快照']
        } else {
          try {
            if (row.section_id && (!enrolled(row.section_id,user.id) || db.prepare('SELECT archived FROM sections WHERE id=?').get(row.section_id)?.archived)) throw new Error('仅保留历史提交')
            const destination = path.join(fallbackRoot, prefix)
            const copied = await copyFromWorkspace(user.id, row.assignment_path, destination,
              { maxBytes: row.max_bytes, maxFiles: row.max_files }, ignored(row))
            result.entries = fs.statSync(destination).isDirectory() ? filesUnder(destination, prefix)
              : [{ path: destination, name: `${prefix}/${safeName(copied.originalName)}` }]
            result.source = 'fallback'
            result.report = [user.username, user.display_name, '已回收', '约定路径 fallback', '', '',
              `/workspace/${row.assignment_path}`, copied.fileCount, copied.size,
              effectiveDeadlineAt ? new Date(effectiveDeadlineAt).toISOString() : '', '否', item?.note || '',
              item?.admin_note || '', item?.private_note || '',
              item ? '提交快照缺失，已改用约定路径' : '学生未主动提交，已从约定路径回收']
          } catch (error) {
            result.report = [user.username, user.display_name, '未找到', '无', item?.version || '', item ? new Date(item.created_at).toISOString() : '',
              `/workspace/${row.assignment_path}`, '', '', effectiveDeadlineAt ? new Date(effectiveDeadlineAt).toISOString() : '',
              late ? '是' : '否', item?.note || '', item?.admin_note || '', item?.private_note || '', error.message]
          }
        }
        collected += 1
        collectedCounts[result.source] += 1
        activeStudents.delete(user.id)
        reportCollection()
        return result
      })
      const conversations = includeRelayLogs ? exportNewApiAuditArchives(relayWindows, relayRoot, {
        onProgress: (progress) => onProgress({ phase: 'auditing', ...progress,
          currentStudent: plans.find((plan) => Number(plan.user.new_api_user_id) === progress.currentUserId)?.user.display_name || null })
      }) : Promise.resolve({ counts: new Map(), revision: '' })
      // Wait for both branches even after an error before removing their files.
      const outcomes = await Promise.allSettled([collection, conversations])
      const failure = outcomes.find((outcome) => outcome.status === 'rejected')
      if (failure) throw failure.reason
      const results = outcomes[0].value
      const relay = outcomes[1].value
      onProgress({ phase: 'collecting', done: true })
      onProgress({ phase: 'auditing', done: true })
      const entries = results.flatMap((result) => result.entries)
      const studentEntries = results.map((result) => [...result.entries])
      const studentKeys = plans.map((plan, index) => results[index].source === 'submitted' ? createHash('sha256').update(JSON.stringify({
        format: 1, row, plan, relayRevision: relay.studentRevisions?.get(plan.user.new_api_user_id) || '',
        files: results[index].entries.map((entry) => {
          const stat = fs.statSync(entry.path)
          return [entry.name, entry.path, stat.size, stat.mtimeMs, stat.ctimeMs]
        })
      }, (key, value) => key === 'outputDir' ? undefined : value)).digest('hex') : null)
      // Live fallback workspaces and missing snapshots never reuse a whole ZIP.
      const signature = results.every((result) => result.source === 'submitted') ? createHash('sha256').update(JSON.stringify({
        format: 4, row, includeRelayLogs, plans, relayRevision: relay.revision,
        files: entries.map((entry) => {
          const stat = fs.statSync(entry.path)
          return [entry.name, entry.path, stat.size, stat.mtimeMs, stat.ctimeMs]
        })
      }, (key, value) => key === 'outputDir' ? undefined : value)).digest('hex') : null
      const cached = signature && [...submissionExportJobs.values()].find((job) => job.status === 'done' &&
        job.signature === signature && job.archive && job.expiresAt > Date.now() && fs.existsSync(job.archive))
      if (cached) {
        const archive = path.join(exportDir, `${runId}.zip`)
        await fs.promises.link(cached.archive, archive)
        onProgress({ phase: 'packing', stage: 'reused', reusedStudents: students.length, updatedStudents: 0, studentsTotal: students.length })
        return { archive, filename: cached.filename, details: { ...cached.details, reusedStudents: students.length, updatedStudents: 0,
          wholeArchiveReused: true, auditProcessed: relay.processed || 0, checkedAt: exportedAt }, signature }
      }
      if (includeRelayLogs) {
        entries.push({ path: fileURLToPath(new URL('./export-dialogue-reader.html', import.meta.url)), name: '对话阅读器.html' })
        for (const [index, plan] of plans.entries()) {
          const { user, item, prefix, startAt, endAt, outputDir } = plan
          fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 })
          const metadataPath = path.join(relayRoot, `${user.id}.json`)
          fs.writeFileSync(metadataPath, `${JSON.stringify({
            source: 'New API course audit archive', userId: user.id, relayUserId: user.new_api_user_id || null,
            from: new Date(startAt).toISOString(), to: new Date(endAt).toISOString(),
            fromReason: previous ? '上次课次有效截止时间（含个人延期）' : '本课次创建时间（首个课次）',
            toReason: item ? '学生最新提交被接受的时间' : '导出时刻（学生尚未提交）',
            count: relay.counts.get(user.new_api_user_id) || 0,
            note: user.new_api_user_id
              ? '对话记录.jsonl 保留时间、模型、问答、工具信息和必要状态；流式 delta 合并为完整回复，完全相同的历史前缀通过 historyRef 引用本文件前面的 recordId（取其还原后 messages 的前 messageCount 条，再接上当前 messages）。系统提示词、请求参数、请求头、媒体原文不打包。captureVersion 缺省为 2 的旧索引可能缺少工具详情；超大正文保留截断标记。尚未结束的请求在完成后纳入后续导出'
              : '该学生没有已配置的中转站账号'
          })}\n`, { mode: 0o600 })
          const dialogueEntries = [...filesUnder(outputDir, prefix), { path: metadataPath, name: `${prefix}/中转站审计说明.json` }]
          entries.push(...dialogueEntries)
          studentEntries[index].push(...dialogueEntries)
        }
      }
      const header = ['账号', '姓名', '状态', '来源类型', '版本', '提交时间', '来源路径', '文件数', '字节数',
        '有效截止时间', '是否晚交', '学生提交备注', '管理员评语', '教师私有备注', '系统备注']
      const report = [header, ...results.map((result) => result.report)].map((values) => values.map(csvCell).join(',')).join('\n')
      reportPath = path.join(exportDir, `submissions-${runId}.csv`)
      fs.writeFileSync(reportPath, `\ufeff${report}\n`, { mode: 0o600 })
      entries.push({ path: reportPath, name: '提交汇总.csv' })
      const archive = path.join(exportDir, `${runId}.zip`)
      let reusedStudents = 0
      let updatedStudents = 0
      if (includeRelayLogs) {
        fs.mkdirSync(partsRoot, { recursive: true, mode: 0o700 })
        fs.mkdirSync(exportPartsDir, { recursive: true, mode: 0o700 })
        const archives = []
        for (const [index, plan] of plans.entries()) {
          const key = studentKeys[index]
          const part = key ? path.join(exportPartsDir, `${key}.zip`) : path.join(partsRoot, `${plan.user.id}.zip`)
          if (key && fs.existsSync(part)) {
            reusedStudents += 1
            fs.utimesSync(part, new Date(), new Date())
          } else {
            const temporary = `${part}.${randomUUID()}.tmp`
            try {
              await createZip(temporary, studentEntries[index], { onProgress: (progress) => onProgress({ phase: 'packing', ...progress,
                stage: 'students', currentStudent: plan.user.display_name, reusedStudents, updatedStudents, studentsTotal: students.length }) })
              fs.renameSync(temporary, part)
            } catch (error) { fs.rmSync(temporary, { force: true }); throw error }
            updatedStudents += 1
          }
          archives.push(part)
          onProgress({ phase: 'packing', stage: 'students', reusedStudents, updatedStudents, studentsTotal: students.length })
        }
        const summary = path.join(partsRoot, 'summary.zip')
        await createZip(summary, [
          { path: reportPath, name: '提交汇总.csv' },
          { path: fileURLToPath(new URL('./export-dialogue-reader.html', import.meta.url)), name: '对话阅读器.html' }
        ])
        archives.push(summary)
        await mergeZips(archive, archives, { onProgress: (progress) => onProgress({ phase: 'packing', ...progress,
          currentStudent: null, currentFile: null, reusedStudents, updatedStudents, studentsTotal: students.length }) })
      } else {
        onProgress({ phase: 'packing', completed: 0, total: entries.length })
        await createZip(archive, entries, { onProgress: (progress) => onProgress({ phase: 'packing', ...progress }) })
      }
      return {
        archive, signature, filename: `${safeName(row.title)}-${includeRelayLogs ? '作业与对话记录' : '正式提交'}.zip`,
        details: { lessonId: row.id, students: students.length, reusedStudents, updatedStudents,
          wholeArchiveReused: false, auditProcessed: relay.processed || 0, checkedAt: exportedAt,
          submittedCount: results.filter((result) => result.source === 'submitted').length,
          fallbackCount: results.filter((result) => result.source === 'fallback').length,
          missingCount: results.filter((result) => result.source === 'missing').length }
      }
    } finally {
      activeArchiveBuilds -= 1
      if (reportPath) fs.rmSync(reportPath, { force: true })
      fs.rmSync(fallbackRoot, { recursive: true, force: true })
      fs.rmSync(partsRoot, { recursive: true, force: true })
      if (relayRoot) fs.rmSync(relayRoot, { recursive: true, force: true })
    }
  }

  function enqueueSubmissionExport(job) {
    job.status = 'queued'
    job.progress = { phase: 'queued', tasks: {} }
    job.error = null
    saveExportJob(job)
    activeSubmissionExports.set(job.key, job.id)
    const task = async () => {
      if (job.status !== 'queued') return
      job.status = 'running'
      job.startedAt = Date.now()
      updateSubmissionExportProgress(job, { phase: 'collecting', completed: 0, total: 0 })
      try {
        saveExportJob(job)
        if (job.kind === 'snapshot' || job.sectionId) {
          const actor = findUserById(job.actorId)
          if (!actor || actor.role !== 'admin' || actor.disabled) throw new Error('创建快照的管理员账号已不可用，请由有效管理员重新创建任务')
        }
        const current = lesson(job.lessonId)
        if (!current || (current.section_id ?? null)!==(job.sectionId ?? null)) throw new Error('课次已不存在或归属改变')
        if (job.sectionId) sectionFor(findUserById(job.actorId),job.sectionId,true)
        const result = await buildSubmissionArchive(current, job.includeRelayLogs, (progress) => updateSubmissionExportProgress(job, progress))
        job.archive = result.archive
        job.filename = result.filename
        job.signature = result.signature
        job.details = result.details
        job.expiresAt = Date.now() + (job.kind === 'snapshot' ? snapshotRetentionMs : exportRetentionMs)
        job.completedAt = Date.now()
        job.status = 'done'
        updateSubmissionExportProgress(job, { phase: 'done', completed: 1, total: 1 })
        const details = { ...result.details, includeRelayLogs: job.includeRelayLogs }
        audit(job.actorId, job.kind === 'snapshot' ? 'admin.course_export_snapshot_completed'
          : job.includeRelayLogs ? 'admin.submissions_and_relay_logs_downloaded' : 'admin.submissions_downloaded', null, details)
        saveExportJob(job)
      } catch (error) {
        job.status = 'error'
        job.error = error.message || '导出失败'
        job.updatedAt = Date.now()
        job.expiresAt = Date.now() + (job.kind === 'snapshot' ? snapshotRetentionMs : exportRetentionMs)
        try { saveExportJob(job) } catch { /* Keep the error visible even if the disk is full. */ }
      } finally {
        if (activeSubmissionExports.get(job.key) === job.id) activeSubmissionExports.delete(job.key)
      }
    }
    submissionExportQueue = submissionExportQueue.then(task, task)
  }

  launchSnapshot = enqueueSubmissionExport

  function startSubmissionExport(row, includeRelayLogs, actorId, options = {}) {
    pruneSubmissionExportJobs()
    const kind = options.snapshot ? 'snapshot' : 'download'
    const key = kind === 'snapshot' ? `snapshot:${row.id}` : `${actorId}:${row.id}:${includeRelayLogs ? 'relay' : 'plain'}`
    const existing = [...submissionExportJobs.values()].find((job) => job.key === key && ['scheduled', 'queued', 'running'].includes(job.status))
    if (existing) return existing
    const job = {
      id: randomUUID(), kind, actorId, sectionId: row.section_id, includeRelayLogs, status: 'scheduled', archive: null, filename: null, error: null,
      createdAt: Date.now(), startedAt: Date.now(), updatedAt: Date.now(), key, lessonId: row.id, downloads: 0,
      scheduledAt: options.scheduledAt || Date.now(),
      progress: { phase: 'queued', tasks: {}, percent: null, etaSeconds: null }
    }
    saveExportJob(job)
    submissionExportJobs.set(job.id, job)
    if (kind !== 'snapshot' || job.scheduledAt <= Date.now()) enqueueSubmissionExport(job)
    return job
  }

  router.get('/admin/course/export-snapshots', auth, adminOnly, (req, res) => {
    pruneSubmissionExportJobs()
    const snapshots = [...submissionExportJobs.values()].filter((job) => job.kind === 'snapshot' && (job.sectionId ?? null)===(req.section?.id ?? null))
      .sort((a, b) => b.createdAt - a.createdAt).map(publicSubmissionExportJob)
    res.json({ snapshots, retentionDays: 7 })
  })

  router.post('/admin/course/lessons/:id/export-snapshots', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const scheduledAt = req.body?.scheduledAt == null ? Date.now() : req.body.scheduledAt
    if (!Number.isSafeInteger(scheduledAt) || scheduledAt < Date.now() - 60_000 || scheduledAt > Date.now() + 30 * 86_400_000) {
      return res.status(400).json({ error: '请选择当前时间至未来 30 天内的执行时间' })
    }
    check(!config.demo,'本地演示未接入对话服务',409)
    const job = startSubmissionExport(row, true, req.user.id, { snapshot: true, scheduledAt })
    audit(req.user.id, 'admin.course_export_snapshot_scheduled', null, { lessonId: row.id, jobId: job.id, scheduledAt: job.scheduledAt })
    res.status(202).json(publicSubmissionExportJob(job))
  })

  router.delete('/admin/course/export-snapshots/:jobId', auth, adminOnly, (req, res) => {
    const job = submissionExportJobs.get(req.params.jobId)
    if (job) check((job.sectionId ?? null)===(req.section?.id ?? null))
    if (!job || job.kind !== 'snapshot') return res.status(404).json({ error: '快照任务不存在或已过期' })
    if (!['scheduled', 'queued'].includes(job.status)) return res.status(409).json({ error: '只能取消尚未开始的任务' })
    job.status = 'cancelled'
    job.updatedAt = Date.now()
    job.expiresAt = Date.now() + exportRetentionMs
    saveExportJob(job)
    if (activeSubmissionExports.get(job.key) === job.id) activeSubmissionExports.delete(job.key)
    audit(req.user.id, 'admin.course_export_snapshot_cancelled', null, { lessonId: job.lessonId, jobId: job.id })
    res.json(publicSubmissionExportJob(job))
  })

  router.post('/admin/course/lessons/:id/submissions/export', auth, adminOnly, (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    check(!config.demo,'本地演示未接入对话服务',409)
    const job = startSubmissionExport(row, true, req.user.id)
    res.status(202).json(publicSubmissionExportJob(job))
  })

  router.get('/admin/course/exports/:jobId', auth, adminOnly, (req, res) => {
    pruneSubmissionExportJobs()
    const job = submissionExportJobs.get(req.params.jobId)
    if (job) check((job.sectionId ?? null)===(req.section?.id ?? null))
    if (!job) return res.status(404).json({ error: '导出任务不存在或已过期' })
    res.json(publicSubmissionExportJob(job))
  })

  router.get('/admin/course/exports/:jobId/download', auth, adminOnly, (req, res, next) => {
    pruneSubmissionExportJobs()
    const job = submissionExportJobs.get(req.params.jobId)
    if (job) check((job.sectionId ?? null)===(req.section?.id ?? null))
    if (!job) return res.status(404).json({ error: '导出任务不存在或已过期' })
    if (job.status !== 'done' || !job.archive) return res.status(409).json({ error: '导出尚未完成' })
    if (!fs.existsSync(job.archive)) return res.status(404).json({ error: '导出文件已不存在，请重新导出' })
    job.downloads += 1
    res.download(job.archive, job.filename, (error) => {
      job.downloads -= 1
      if (error && !res.headersSent && !res.destroyed) next(error)
    })
  })

  router.get('/admin/course/lessons/:id/submissions/download', auth, adminOnly, async (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    if (req.query.includeRelayLogs === '1') {
      check(req.user.role==='admin' && !req.section?.archived && !config.demo,'仅正式环境的管理员可导出对话')
      const job = startSubmissionExport(row, true, req.user.id)
      return res.status(202).json(publicSubmissionExportJob(job))
    }
    try {
      const result = await buildSubmissionArchive(row, false)
      audit(req.user.id, 'admin.submissions_downloaded', null, result.details)
      res.download(result.archive, result.filename, (error) => {
        fs.rm(result.archive, {force:true},()=>{})
        if (error && !res.headersSent) res.status(500).json({error:'作业文件发送失败'})
      })
    } catch (error) {
      res.status(500).json({ error: error.message || '导出失败' })
    }
  })

  router.post('/admin/course/extension-requests/:id/review', auth, adminOnly, (req, res) => {
    const request = db.prepare('SELECT * FROM assignment_extension_requests WHERE id = ?').get(Number(req.params.id))
    if (!request) return res.status(404).json({ error: '延期申请不存在' })
    if (request.status !== 'pending') return res.status(409).json({ error: '该申请已经处理' })
    const status = String(req.body?.status || '')
    const allowLateSubmission = req.body?.allowLateSubmission === true
    const responseNote = String(req.body?.responseNote || '').trim()
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: '审批结果无效' })
    if (allowLateSubmission && status !== 'rejected') return res.status(400).json({ error: '只有拒绝延期申请时可以允许晚交' })
    if (responseNote.length > 500) return res.status(400).json({ error: '审批说明最多 500 个字符' })
    let approvedDeadlineAt = null
    if (status === 'approved') {
      approvedDeadlineAt = req.body?.approvedDeadlineAt === undefined ? request.requested_deadline_at : Number(req.body.approvedDeadlineAt)
      if (!Number.isSafeInteger(approvedDeadlineAt) || !Number.isFinite(new Date(approvedDeadlineAt).getTime()) || approvedDeadlineAt <= 0) {
        return res.status(400).json({ error: '批准的截止时间无效' })
      }
      if (approvedDeadlineAt <= now()) {
        return res.status(409).json({ error: '批准的截止时间已经过去，请自定义更晚的截止时间' })
      }
      if (approvedDeadlineAt <= request.base_deadline_at) {
        return res.status(400).json({ error: '批准的截止时间须晚于申请前的截止时间' })
      }
    }
    const reviewedAt = now()
    db.prepare(`UPDATE assignment_extension_requests SET status=?,response_note=?,reviewed_by=?,reviewed_at=?,approved_deadline_at=?
      WHERE id=? AND status='pending'`).run(status, responseNote, req.user.id, reviewedAt, approvedDeadlineAt, request.id)
    if (allowLateSubmission) {
      const row = lesson(request.lesson_id)
      savePersonalLateHours(row, request.user_id, row.late_hours || Number(courseSettings(row.section_id).COURSE_LATE_HOURS), reviewedAt)
    }
    if (status === 'approved') recalculateLate(request.lesson_id, request.user_id)
    audit(req.user.id, `admin.extension_${status}`, request.user_id,
      { lessonId: request.lesson_id, requestId: request.id, requestedHours: request.requested_hours, approvedDeadlineAt, allowLateSubmission, responseNote })
    const updated = db.prepare('SELECT * FROM assignment_extension_requests WHERE id = ?').get(request.id)
    res.json({ request: extensionRequestView(updated) })
  })

  router.patch('/admin/course/submissions/:id/note', auth, adminOnly, (req, res) => {
    const submission = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(Number(req.params.id))
    if (!submission) return res.status(404).json({ error: '提交记录不存在' })
    const adminNote = String(req.body?.adminNote || '').trim()
    if (adminNote.length > 1000) return res.status(400).json({ error: '教师评语最多 1000 个字符' })
    const adminNoteAt = adminNote ? now() : null
    db.prepare('UPDATE assignment_submissions SET admin_note = ?, admin_note_by = ?, admin_note_at = ? WHERE id = ?')
      .run(adminNote, adminNote ? req.user.id : null, adminNoteAt, submission.id)
    audit(req.user.id, 'admin.submission_note_updated', submission.user_id,
      { lessonId: submission.lesson_id, submissionId: submission.id, hasNote: Boolean(adminNote) })
    res.json({ adminNote, adminNoteAt })
  })

  router.patch('/admin/course/submissions/:id/private-note', auth, adminOnly, (req, res) => {
    const submission = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(Number(req.params.id))
    if (!submission) return res.status(404).json({ error: '提交记录不存在' })
    const privateNote = String(req.body?.privateNote || '').trim()
    if (privateNote.length > 1000) return res.status(400).json({ error: '教师私有备注最多 1000 个字符' })
    const privateNoteAt = privateNote ? now() : null
    db.prepare('UPDATE assignment_submissions SET private_note = ?, private_note_by = ?, private_note_at = ? WHERE id = ?')
      .run(privateNote, privateNote ? req.user.id : null, privateNoteAt, submission.id)
    audit(req.user.id, 'admin.submission_private_note_updated', submission.user_id,
      { lessonId: submission.lesson_id, submissionId: submission.id, hasNote: Boolean(privateNote) })
    res.json({ privateNote, privateNoteAt })
  })

  router.delete('/admin/course/submissions/:id', auth, adminOnly, (req, res) => {
    const submission = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(Number(req.params.id))
    if (!submission) return res.status(404).json({ error: '提交记录不存在' })
    db.prepare('DELETE FROM assignment_submissions WHERE id = ?').run(submission.id)
    fs.rm(path.join(submissionDir, submission.stored_name), { recursive: true, force: true }, () => {})
    audit(req.user.id, 'admin.submission_deleted', submission.user_id, { lessonId: submission.lesson_id, submissionId: submission.id })
    res.json({ ok: true })
  })

  router.post('/admin/course/lessons/:id/collect', auth, adminOnly, async (req, res) => {
    const row = lesson(req.params.id)
    if (!row) return res.status(404).json({ error: '课次不存在' })
    const users = roster(row)
    const root = path.join(exportDir, `collect-${row.id}-${randomUUID()}`)
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const results = []
    for (const user of users) {
      try {
        if (req.section) {
          sectionFor(req.user,req.section.id,true)
          if (!enrolled(req.section.id,user.id)) continue
        }
        const destination = path.join(root, safeName(`${user.username}-${user.display_name}`))
        const copied = await copyFromWorkspace(user.id, row.assignment_path, destination, { maxBytes: row.max_bytes, maxFiles: row.max_files }, ignored(row))
        results.push({ id: user.id, username: user.username, ok: true, ...copied })
      } catch (error) { results.push({ id: user.id, username: user.username, ok: false, error: error.message }) }
    }
    fs.writeFileSync(path.join(root, '收取结果.csv'), `账号,状态,文件数,字节数,错误\n${results.map((item) => [item.username, item.ok ? '成功' : '失败', item.fileCount || '', item.size || '', JSON.stringify(item.error || '')].join(',')).join('\n')}\n`)
    const archive = `${root}.zip`
    await createZip(archive, filesUnder(root))
    fs.rmSync(root, { recursive: true, force: true })
    audit(req.user.id, 'admin.assignments_collected', null, { lessonId: row.id, success: results.filter((item) => item.ok).length, total: users.length })
    res.download(archive, `${safeName(row.title)}-工作区收取.zip`, () => fs.rm(archive, { force: true }, () => {}))
  })

  return router
}
