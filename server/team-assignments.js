import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import express from 'express'
import { config } from './config.js'
import { db, findUserById, now } from './db.js'
import { getTeam, requireTeam, withTeamLock, transaction, teamError } from './teams.js'
import { teamGit } from './team-git.js'
import { safeName, streamUpload } from './course.js'
import { createZip } from './zip.js'

const root = path.join(config.dataDir, 'team-assignments')
fs.mkdirSync(root, { recursive: true, mode: 0o700 })
const secret = randomBytes(32)
const sign = payload => createHmac('sha256', secret).update(payload).digest('base64url')
const tokenFor = data => {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url')
  return `${payload}.${sign(payload)}`
}
function verifyToken(token) {
  if (typeof token !== 'string' || token.length > 10000) throw teamError('请重新检查提交版本', 409, 'STALE_SUBMISSION')
  const [payload, signature = ''] = token.split('.')
  const expected = sign(payload)
  if (Buffer.byteLength(signature) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw teamError('请重新检查提交版本', 409, 'STALE_SUBMISSION')
  const data = JSON.parse(Buffer.from(payload, 'base64url'))
  if (data.expires < now()) throw teamError('版本确认已过期，请重新检查', 409, 'STALE_SUBMISSION')
  return data
}
function assignment(id) {
  const row = db.prepare('SELECT * FROM team_assignments WHERE id=?').get(Number(id))
  if (!row) throw teamError('小组作业不存在', 404)
  return row
}
function targetFor(id, teamId) {
  const row = assignment(id)
  const target = db.prepare('SELECT * FROM team_assignment_targets WHERE assignment_id=? AND team_id=?').get(row.id, Number(teamId))
  if (!row.published || !target) throw teamError('小组作业不存在或尚未发布', 404)
  return { ...row, deadline_at: target.deadline_at ?? row.deadline_at, late_allowed: Boolean(target.late_allowed) }
}
function deadline(value) {
  if (value === null || value === '' || value === undefined) return null
  if (!Number.isSafeInteger(value) || value <= 0 || value > 8640000000000000) throw teamError('截止时间无效')
  return value
}
function materials(id) {
  return db.prepare(`SELECT * FROM team_assignment_materials WHERE assignment_id=?
    AND id IN (SELECT max(id) FROM team_assignment_materials WHERE assignment_id=? GROUP BY filename) ORDER BY filename`).all(id, id)
}
function submissions(id, teamId) {
  return db.prepare(`SELECT id,assignment_id,team_id,submitted_by,submitter_name,team_snapshot,version,commit_sha,
    file_count,size,late,note,admin_note,reviewed_at,created_at FROM team_assignment_submissions
    WHERE assignment_id=? AND team_id=? ORDER BY version DESC`).all(id, teamId)
}
function view(row, teamId) {
  return { ...row, materials: materials(row.id).map(({ stored_name, ...item }) => item),
    ...(teamId ? { submissions: submissions(row.id, teamId) } : {
      targets: db.prepare(`SELECT x.*,t.name,t.archived FROM team_assignment_targets x JOIN teams t ON t.id=x.team_id
        WHERE assignment_id=? ORDER BY team_id`).all(row.id).map(item => ({ ...item, submissions: submissions(row.id, item.team_id) }))
    }) }
}
function checkDeadline(row) {
  const late = Boolean(row.deadline_at && now() > row.deadline_at)
  if (late && !row.late_allowed) throw teamError('小组作业已截止，请联系老师调整截止时间或开放晚交', 409)
  return late
}

export function teamAssignmentRouter({ auth, adminOnly, readyStudent, audit, git = teamGit, scope }) {
  const router = express.Router()
  const admin = [auth, adminOnly]
  const student = [auth, readyStudent]
  const handle = (handler, isAdmin = false, captain = false) => async (req, res) => {
    try {
      const result = await withTeamLock(async () => {
        const user = findUserById(req.user.id)
        if (!user || user.disabled) throw teamError('请先登录', 401)
        if (scope) scope(req,user)
        if (isAdmin) {
          if (user.role !== 'admin' && !(scope && user.role==='teacher')) throw teamError('需要管理员权限', 403)
        } else requireTeam(user.id, req.params.teamId, captain)
        return handler(req, res, user)
      })
      // Stream immutable downloads after releasing the membership/Git queue.
      if (typeof result === 'function') await result()
      else if (!res.headersSent) res.json(result ?? { ok: true })
    } catch (error) {
      if (!res.headersSent) res.status(error.status || 500).json({ error: error.status ? error.message : '小组作业操作失败，请重试', code: error.code || 'TEAM_ASSIGNMENT_ERROR' })
    }
  }
  const record = (req, action, details) => audit(req.user.id, `team_assignment.${action}`, null, {...details,sectionId:req.section?.id})
  const download = (res, file, name, cleanup = false) => new Promise((resolve, reject) => {
    res.download(file, name, error => {
      if (cleanup) fs.rmSync(file, { force: true })
      if (error) reject(error)
      else resolve()
    })
  })
  async function distributeTo(row, user) {
    const result = await git(getTeamForUser(user.id), user, 'distribute-materials', {
      assignmentId: row.id, title: row.title, instructions: row.instructions,
      materials: materials(row.id).map(({ filename, stored_name }) => ({ filename, stored_name }))
    })
    return result.path
  }

  function getTeamForUser(id) {
    return db.prepare('SELECT team_id FROM team_members WHERE user_id=?').get(id).team_id
  }
  router.get('/admin/team-assignments', ...admin, handle(req => ({
    assignments: db.prepare('SELECT * FROM team_assignments WHERE section_id IS ? ORDER BY id DESC').all(req.section?.id ?? null).map(row => view(row)),
    teams: db.prepare('SELECT id,name,archived FROM teams WHERE section_id IS ? ORDER BY archived,id').all(req.section?.id ?? null)
  }), true))
  for (const method of ['post', 'patch']) {
    router[method](`/admin/team-assignments${method === 'patch' ? '/:id' : ''}`, ...admin, handle(req => {
      const existing = method === 'patch' ? assignment(req.params.id) : null
      const body = req.body || {}
      const title = String(body.title ?? existing?.title ?? '').trim()
      const instructions = String(body.instructions ?? existing?.instructions ?? '')
      if (!title || title.length > 120 || instructions.length > 10000 || typeof body.published !== 'boolean') throw teamError('请填写标题、作业要求和发布状态')
      const ids = body.allTeams === true
        ? [...new Set([...db.prepare('SELECT id FROM teams WHERE archived=0 AND section_id IS ?').all(req.section?.id ?? null).map(row => row.id),
          ...(existing ? db.prepare('SELECT x.team_id FROM team_assignment_targets x JOIN teams t ON t.id=x.team_id WHERE x.assignment_id=? AND t.archived=1').all(existing.id).map(row => row.team_id) : [])])]
        : [...new Set(Array.isArray(body.teamIds) ? body.teamIds : [])]
      if (!ids.length || ids.some(id => !Number.isSafeInteger(id))) throw teamError('请选择目标队伍')
      for (const id of ids) {
        if (!db.prepare('SELECT 1 FROM teams WHERE id=? AND section_id IS ?').get(id,req.section?.id ?? null)) throw teamError('只能选择本班团队',403)
        const team = getTeam(id)
        if (team.archived && !db.prepare('SELECT 1 FROM team_assignment_targets WHERE assignment_id=? AND team_id=?').get(existing?.id || 0, id)) throw teamError('不能向归档队伍发布新作业')
      }
      const due = deadline(body.deadlineAt)
      const id = transaction(() => {
        const stamp = now()
        const id = existing?.id || Number(db.prepare('INSERT INTO team_assignments(title,instructions,published,all_teams,deadline_at,created_at,updated_at,section_id) VALUES (?,?,?,?,?,?,?,?)')
          .run(title, instructions, Number(body.published), Number(body.allTeams === true && !body.published), due,stamp,stamp,req.section?.id ?? null).lastInsertRowid)
        if (existing) {
          const old = db.prepare('SELECT team_id FROM team_assignment_targets WHERE assignment_id=?').all(id)
          for (const item of old) {
            if (ids.includes(item.team_id)) continue
            if (submissions(id, item.team_id).length) throw teamError('已有提交的队伍不能移除', 409)
            db.prepare('DELETE FROM team_assignment_targets WHERE assignment_id=? AND team_id=?').run(id, item.team_id)
          }
          db.prepare('UPDATE team_assignments SET title=?,instructions=?,published=?,all_teams=?,deadline_at=?,updated_at=? WHERE id=?').run(title, instructions, Number(body.published), Number(body.allTeams === true && !body.published), due, stamp, id)
        }
        for (const teamId of ids) db.prepare('INSERT OR IGNORE INTO team_assignment_targets(assignment_id,team_id) VALUES (?,?)').run(id, teamId)
        return id
      })
      record(req, 'saved', { assignmentId: id, teamIds: ids })
      return { assignment: view(assignment(id)) }
    }, true))
  }
  router.post('/admin/team-assignments/:id/materials', ...admin, handle(async req => {
    const row = assignment(req.params.id)
    let filename
    try { filename = decodeURIComponent(req.headers['x-file-name'] || '') } catch { throw teamError('文件名无效') }
    if (!filename || safeName(filename) !== filename || /[\\/\x00-\x1f\x7f]/.test(filename)) throw teamError('文件名无效或过长')
    const storedName = randomUUID()
    const file = path.join(root, storedName)
    const size = await streamUpload(req, file, 100 * 1024 * 1024)
    try {
      db.prepare('INSERT INTO team_assignment_materials(assignment_id,filename,stored_name,size,created_at) VALUES (?,?,?,?,?)').run(row.id, filename, storedName, size, now())
    } catch (error) { fs.rmSync(file, { force: true }); throw error }
    record(req, 'material_uploaded', { assignmentId: row.id, filename })
  }, true))
  router.delete('/admin/team-assignments/:id/materials/:materialId', ...admin, handle(req => {
    const item = db.prepare('SELECT * FROM team_assignment_materials WHERE id=? AND assignment_id=?').get(Number(req.params.materialId), assignment(req.params.id).id)
    if (!item) throw teamError('附件不存在', 404)
    const versions = db.prepare('SELECT stored_name FROM team_assignment_materials WHERE assignment_id=? AND filename=?').all(item.assignment_id, item.filename)
    db.prepare('DELETE FROM team_assignment_materials WHERE assignment_id=? AND filename=?').run(item.assignment_id, item.filename)
    for (const item of versions) fs.rmSync(path.join(root, item.stored_name), { force: true })
    record(req, 'material_deleted', { assignmentId: item.assignment_id, filename: item.filename })
  }, true))
  router.post('/admin/team-assignments/:id/distribute', ...admin, handle(async req => {
    const row = assignment(req.params.id)
    if (!row.published) throw teamError('请先发布作业', 409)
    const users = db.prepare(`SELECT u.* FROM users u JOIN team_members m ON m.user_id=u.id
      JOIN teams t ON t.id=m.team_id JOIN team_assignment_targets x ON x.team_id=t.id
      WHERE x.assignment_id=? AND t.archived=0`).all(row.id)
    const requested = req.body?.userIds
    if (requested !== undefined && (!Array.isArray(requested) || !requested.length || requested.some(id => !users.some(user => user.id === id)))) throw teamError('重试对象不属于目标队伍')
    const results = []
    for (const user of users.filter(user => !requested || requested.includes(user.id))) {
      try { await distributeTo(row, user); results.push({ id: user.id, name: user.display_name, ok: true }) }
      catch (error) { results.push({ id: user.id, name: user.display_name, ok: false, error: error.status ? error.message : '发放失败，请重试' }) }
    }
    record(req, 'distributed', { assignmentId: row.id, results })
    return { results }
  }, true))
  router.put('/admin/team-assignments/:id/teams/:teamId', ...admin, handle(req => {
    const row = assignment(req.params.id)
    if (typeof req.body?.lateAllowed !== 'boolean') throw teamError('晚交设置无效')
    const result = db.prepare('UPDATE team_assignment_targets SET deadline_at=?,late_allowed=? WHERE assignment_id=? AND team_id=?')
      .run(deadline(req.body.deadlineAt), Number(req.body.lateAllowed), row.id, Number(req.params.teamId))
    if (!result.changes) throw teamError('目标队伍不存在', 404)
    record(req, 'deadline_updated', { assignmentId: row.id, teamId: Number(req.params.teamId) })
  }, true))
  router.patch('/admin/team-assignments/:id/submissions/:submissionId', ...admin, handle(req => {
    const note = String(req.body?.adminNote || '').trim()
    if (note.length > 5000) throw teamError('评语最多 5000 字')
    const result = db.prepare('UPDATE team_assignment_submissions SET admin_note=?,reviewed_by=?,reviewed_at=? WHERE assignment_id=? AND id=?')
      .run(note, req.user.id, now(), Number(req.params.id), Number(req.params.submissionId))
    if (!result.changes) throw teamError('提交记录不存在', 404)
    record(req, 'reviewed', { submissionId: Number(req.params.submissionId) })
  }, true))
  router.get('/admin/team-assignments/:id/download', ...admin, handle(async (req, res) => {
    const row = view(assignment(req.params.id))
    const manifest = row.targets.map(target => ({ teamId: target.team_id, teamName: target.name, submission: target.submissions[0] || null }))
    const manifestPath = path.join(root, `${randomUUID()}.json`)
    const zipPath = path.join(root, `${randomUUID()}.zip`)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 })
    try {
      const entries = [{ path: manifestPath, name: '提交清单.json' }]
      for (const target of row.targets) {
        const latest = target.submissions[0]
        if (!latest) continue
        const saved = db.prepare('SELECT stored_name FROM team_assignment_submissions WHERE id=?').get(latest.id)
        entries.push({ path: path.join(root, saved.stored_name), name: `team-${target.team_id}/${safeName(target.name)}-v${latest.version}.zip` })
      }
      await createZip(zipPath, entries)
      return () => download(res, zipPath, `${safeName(row.title)}-小组作业.zip`, true)
    } catch (error) {
      fs.rmSync(zipPath, { force: true })
      throw error
    } finally {
      fs.rmSync(manifestPath, { force: true })
    }
  }, true))
  router.get('/teams/:teamId/assignments', ...student, handle(req => ({ assignments:
    db.prepare(`SELECT a.id FROM team_assignments a JOIN team_assignment_targets x ON x.assignment_id=a.id
      WHERE x.team_id=? AND a.published=1 ORDER BY a.id DESC`).all(Number(req.params.teamId))
      .map(row => view(targetFor(row.id, req.params.teamId), Number(req.params.teamId)))
  })))
  router.post('/teams/:teamId/assignments/:id/copy-materials', ...student, handle(async (req, _res, user) => {
    const row = targetFor(req.params.id, req.params.teamId)
    const directory = await distributeTo(row, user)
    record(req, 'materials_copied', { assignmentId: row.id, teamId: Number(req.params.teamId) })
    return { path: directory }
  }))
  async function preview(row, teamId, user) {
    const late = checkDeadline(row)
    const info = await git(teamId, null, 'submission-info')
    if (!/^[a-f0-9]{40}$/.test(info.commit)) throw teamError('共享仓库没有可提交版本', 409)
    let state
    try { state = await git(teamId, user, 'status') } catch { state = { ready: false } }
    const warnings = []
    if (!state.ready) warnings.push('队长工作区未准备或无法确认状态')
    else {
      if (state.changes?.length) warnings.push(`${state.changes.length} 个文件有未保存的修改`)
      if (state.ahead) warnings.push(`${state.ahead} 个本地版本尚未分享`)
      if (state.behind) warnings.push(`${state.behind} 个团队版本尚未拉取`)
      if (state.merging) warnings.push('队长工作区正在合并')
    }
    if (late) warnings.push('本次提交将标记为晚交')
    const fingerprint = JSON.stringify({ commit: info.commit, token: state.token, warnings, deadline: row.deadline_at, lateAllowed: row.late_allowed })
    return { ...info, warnings, late, fingerprint }
  }
  router.post('/teams/:teamId/assignments/:id/preflight', ...student, handle(async (req, _res, user) => {
    const teamId = Number(req.params.teamId)
    const row = targetFor(req.params.id, teamId)
    const result = await preview(row, teamId, user)
    const token = tokenFor({ assignmentId: row.id, teamId, userId: user.id, fingerprint: result.fingerprint, expires: now() + 10 * 60 * 1000 })
    const { fingerprint, ...publicResult } = result
    return { ...publicResult, token }
  }, false, true))
  router.post('/teams/:teamId/assignments/:id/submit', ...student, handle(async (req, _res, user) => {
    const teamId = Number(req.params.teamId)
    const row = targetFor(req.params.id, teamId)
    const token = verifyToken(req.body?.token)
    if (token.assignmentId !== row.id || token.teamId !== teamId || token.userId !== user.id) throw teamError('请重新检查提交版本', 409, 'STALE_SUBMISSION')
    const result = await preview(row, teamId, user)
    if (token.fingerprint !== result.fingerprint) throw teamError('共享版本或工作区状态已变化，请重新检查提交', 409, 'STALE_SUBMISSION')
    if (result.warnings.length && req.body?.confirmed !== true) throw teamError('请先确认提交版本及提示', 409, 'CONFIRMATION_REQUIRED')
    const note = String(req.body?.note || '').trim()
    if (note.length > 500) throw teamError('提交备注最多 500 字')
    const createdAt = now()
    const late = checkDeadline(row)
    const name = `${randomUUID()}.zip`
    const source = path.join(config.dataDir, 'teamwork', 'checkouts', String(teamId), 'admin', name)
    const destination = path.join(root, name)
    try {
      const exported = await git(teamId, null, 'export-submission', { commit: result.commit, exportName: name })
      requireTeam(user.id, teamId, true)
      fs.renameSync(source, destination)
      const version = (db.prepare('SELECT max(version) version FROM team_assignment_submissions WHERE assignment_id=? AND team_id=?').get(row.id, teamId).version || 0) + 1
      const saved = db.prepare(`INSERT INTO team_assignment_submissions
        (assignment_id,team_id,submitted_by,submitter_name,team_snapshot,version,commit_sha,stored_name,file_count,size,late,note,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, teamId, user.id, user.display_name, JSON.stringify(getTeam(teamId)), version, result.commit, name, exported.fileCount, exported.size, Number(late), note, createdAt)
      record(req, 'submitted', { assignmentId: row.id, teamId, commit: result.commit, version })
      return { submission: submissions(row.id, teamId).find(item => item.id === Number(saved.lastInsertRowid)) }
    } catch (error) {
      if (!db.prepare('SELECT id FROM team_assignment_submissions WHERE stored_name=?').get(name)) fs.rmSync(destination, { force: true })
      throw error
    } finally { fs.rmSync(source, { force: true }) }
  }, false, true))
  for (const isAdmin of [true, false]) {
    const prefix = isAdmin ? '/admin/team-assignments/:id' : '/teams/:teamId/assignments/:id'
    router.get(`${prefix}/materials/:materialId/download`, ...(isAdmin ? admin : student), handle(async (req, res) => {
      const row = isAdmin ? assignment(req.params.id) : targetFor(req.params.id, req.params.teamId)
      const item = db.prepare('SELECT * FROM team_assignment_materials WHERE assignment_id=? AND id=?').get(row.id, Number(req.params.materialId))
      if (!item) throw teamError('附件不存在', 404)
      return () => download(res, path.join(root, item.stored_name), item.filename)
    }, isAdmin))
    router.get(`${prefix}/submissions/:submissionId/download`, ...(isAdmin ? admin : student), handle(async (req, res) => {
      const row = isAdmin ? assignment(req.params.id) : targetFor(req.params.id, req.params.teamId)
      const item = db.prepare('SELECT * FROM team_assignment_submissions WHERE assignment_id=? AND id=?').get(row.id, Number(req.params.submissionId))
      if (!item || (!isAdmin && item.team_id !== Number(req.params.teamId))) throw teamError('提交记录不存在', 404)
      return () => download(res, path.join(root, item.stored_name), `team-${item.team_id}-v${item.version}-${item.commit_sha.slice(0, 8)}.zip`)
    }, isAdmin))
  }
  return router
}
