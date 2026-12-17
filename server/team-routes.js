import express from 'express'
import { db, findUserById, now } from './db.js'
import {
  addMember, archiveTeam, createTeam, editTeam, eligible, getTeam, member,
  removeMember, requireTeam, teamError, transaction, transferCaptain, withTeamLock
} from './teams.js'
import { teamGit } from './team-git.js'
import { teamKeys } from './team-keys.js'

export function teamRouter({ auth, adminOnly, readyStudent, audit, git = teamGit, keys = teamKeys, scope }) {
  const router = express.Router()
  const student = [auth, readyStudent]
  const admin = [auth, adminOnly]
  router.use((req, res, next) => {
    if (req.path.includes('/model-key')) res.set('Cache-Control', 'no-store')
    next()
  })
  const handle = (handler, adminRoute = false) => async (req, res) => {
    try {
      if (['POST', 'PATCH'].includes(req.method) && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw teamError('请提交有效的操作参数')
      const result = await withTeamLock(async () => {
        // Recheck after queued operations, including flag and membership changes.
        const user = findUserById(req.user.id)
        if (!user || user.disabled) throw teamError('请先登录', 401)
        if (scope) scope(req,user)
        if (adminRoute) {
          if (user.role !== 'admin' && !(scope && user.role==='teacher')) throw teamError('需要管理员权限', 403)
        } else eligible(user.id)
        return handler(req, user)
      })
      res.json(result ?? { ok: true })
    } catch (error) {
      if (!error.status) console.error('[teamwork] operation failed', error.code || error.name)
      res.status(error.status || 500).json({ error: error.status ? error.message : '操作未完成，请刷新后重试', code: error.code || 'TEAM_ERROR' })
    }
  }
  const record = (req, action, details = {}) => audit(req.user.id, `teamwork.${action}`, null, {...details,sectionId:req.section?.id})
  const requests = (req,where, ...params) => db.prepare(`SELECT r.*,u.display_name displayName,u.username,t.name teamName
    FROM team_requests r JOIN users u ON u.id=r.user_id JOIN teams t ON t.id=r.team_id
    WHERE t.section_id IS ? AND (${where}) ORDER BY r.created_at DESC LIMIT 200`).all(req.section?.id ?? null,...params)

  const ownTeam = user => {
    const membership = member(user.id)
    requireTeam(user.id, membership?.team_id)
    return membership.team_id
  }
  const page = req => Math.max(1, Number.parseInt(req.query.page, 10) || 1)
  router.get('/teamwork/model-key', ...student, handle((req, user) => keys.view(ownTeam(user), { page: page(req) })))
  router.post('/teamwork/model-key/reveal', ...student, handle((req, user) => {
    const teamId = ownTeam(user)
    const result = keys.reveal(teamId)
    record(req, 'model_key_viewed', { teamId })
    return result
  }))
  router.get('/admin/teams/:id/model-key', ...admin, handle(req => keys.view(req.params.id, { page: page(req) }), true))
  router.patch('/admin/teams/:id/model-key', ...admin, handle(async req => {
    // Keep operations separate so a failed relay call cannot partially save a policy change.
    if (Object.keys(req.body).length !== 1) throw teamError('每次请选择一项设置')
    if (Object.hasOwn(req.body, 'enabled')) await keys.setEnabled(req.params.id, req.body.enabled)
    else if (Object.hasOwn(req.body, 'weeklyQuota')) keys.setPolicy(req.params.id, req.body.weeklyQuota)
    else throw teamError('无效的团队 Key 设置')
    record(req, 'model_key_updated', { teamId: Number(req.params.id), ...req.body })
    return { ok: true }
  }, true))
  router.post('/admin/teams/:id/model-key/reset', ...admin, handle(async req => {
    await keys.reset(req.params.id)
    record(req, 'model_key_quota_reset', { teamId: Number(req.params.id), weeklyQuota: keys.summary(req.params.id).weeklyQuota })
    return { ok: true }
  }, true))

  router.get('/teams', ...student, handle(req => ({ teams: db.prepare('SELECT id FROM teams WHERE archived=0 AND section_id IS ? ORDER BY id DESC').all(req.section?.id ?? null).map(({ id }) => {
    const team = getTeam(id)
    return { id, name: team.name, description: team.description, projectName: team.projectName, memberCount: team.members.length }
  }) })))
  router.get('/teamwork', ...student, handle((req, user) => {
    const membership = db.prepare('SELECT m.* FROM team_members m JOIN teams t ON m.team_id=t.id WHERE t.section_id IS ? AND m.user_id=?').get(req.section?.id ?? null,user.id)
    return {
      team: membership ? { ...getTeam(membership.team_id), modelKey: { enabled: keys.summary(membership.team_id).enabled } } : null,
      requests: requests(req,'r.user_id=?', user.id),
      pending: membership?.role === 'captain' ? requests(req,"r.team_id=? AND r.status='pending'", membership.team_id) : []
    }
  }))
  router.post('/teams', ...student, handle((req, user) => {
    const team = createTeam(user.id, req.body,req.section?.id ?? null)
    record(req, 'created', { teamId: team.id })
    return { team }
  }))
  router.patch('/teams/:id', ...student, handle((req, user) => {
    requireTeam(user.id, req.params.id)
    const team = editTeam(Number(req.params.id), req.body)
    record(req, 'updated', { teamId: team.id })
    return { team }
  }))
  router.post('/teams/:id/requests', ...student, handle((req, user) => {
    const team = getTeam(req.params.id)
    if (team.archived || member(user.id)) throw teamError('已加入团队或该团队不再接收申请', 409)
    if (db.prepare("SELECT id FROM team_requests WHERE team_id=? AND user_id=? AND status='pending'").get(team.id, user.id)) throw teamError('申请已提交，请等待队长审核', 409)
    const message = String(req.body.message || '').trim()
    if (message.length > 500) throw teamError('申请说明最多 500 字')
    db.prepare('INSERT INTO team_requests (team_id,user_id,message,created_at) VALUES (?,?,?,?)').run(team.id, user.id, message, now())
    record(req, 'requested', { teamId: team.id })
  }))
  router.post('/teams/requests/:id/withdraw', ...student, handle((req, user) => {
    const result = db.prepare("UPDATE team_requests SET status='withdrawn',reviewed_at=? WHERE id=? AND user_id=? AND status='pending'").run(now(), Number(req.params.id), user.id)
    if (!result.changes) throw teamError('申请状态已改变，请刷新', 409)
    record(req, 'request_withdrawn', { requestId: Number(req.params.id) })
  }))
  router.post('/teams/requests/:id/review', ...student, handle((req, user) => {
    const request = db.prepare('SELECT * FROM team_requests WHERE id=?').get(Number(req.params.id))
    if (!request) throw teamError('申请不存在', 404)
    requireTeam(user.id, request.team_id, true)
    if (request.status !== 'pending') throw teamError('申请已处理', 409)
    if (!['approved', 'rejected'].includes(req.body.decision)) throw teamError('请选择通过或拒绝')
    transaction(() => {
      if (req.body.decision === 'approved') addMember(request.team_id, request.user_id)
      db.prepare('UPDATE team_requests SET status=?,reviewed_at=? WHERE id=?').run(req.body.decision, now(), request.id)
    })
    record(req, 'request_reviewed', { requestId: request.id, decision: req.body.decision })
  }))
  router.post('/teams/:id/leave', ...student, handle(async (req, user) => {
    const membership = requireTeam(user.id, req.params.id)
    if (membership.role === 'captain' && getTeam(req.params.id).members.length > 1) throw teamError('请先把队长转让给另一位成员', 409)
    await keys.disableForUser(user.id)
    transaction(() => removeMember(user.id))
    record(req, 'left', { teamId: Number(req.params.id) })
  }))
  router.delete('/teams/:id/members/:userId', ...student, handle(async (req, user) => {
    requireTeam(user.id, req.params.id, true)
    const target = member(Number(req.params.userId))
    if (!target || target.team_id !== Number(req.params.id)) throw teamError('成员不存在', 404)
    if (target.role === 'captain' && getTeam(req.params.id).members.length > 1) throw teamError('请先把队长转让给另一位成员', 409)
    await keys.disableForUser(Number(req.params.userId))
    transaction(() => removeMember(Number(req.params.userId)))
    record(req, 'member_removed', { teamId: target.team_id, userId: Number(req.params.userId) })
  }))
  router.post('/teams/:id/captain', ...student, handle((req, user) => {
    requireTeam(user.id, req.params.id, true)
    transaction(() => transferCaptain(Number(req.params.id), Number(req.body.userId)))
    record(req, 'captain_changed', { teamId: Number(req.params.id), userId: Number(req.body.userId) })
  }))
  const gitActions = new Set(['prepare', 'commit', 'pull', 'push', 'resolve', 'abort', 'finish'])
  for (const action of ['status', 'diff']) {
    router.get(`/teamwork/git/${action}`, ...student, handle((req, user) => {
      const membership = member(user.id)
      requireTeam(user.id, membership?.team_id)
      return git(membership.team_id, user, action, req.query)
    }))
  }
  router.get('/teamwork/git/commit/:commit', ...student, handle((req, user) => {
    const membership = member(user.id)
    requireTeam(user.id, membership?.team_id)
    return git(membership.team_id, user, 'commit-diff', { commit: req.params.commit })
  }))
  router.post('/teamwork/git/:action', ...student, handle(async (req, user) => {
    if (!gitActions.has(req.params.action)) throw teamError('操作不存在', 404)
    const membership = member(user.id)
    requireTeam(user.id, membership?.team_id)
    const result = await git(membership.team_id, user, req.params.action, req.body)
    record(req, `git_${req.params.action}`, { teamId: membership.team_id, head: result.head, backupPath: result.backupPath })
    return result
  }))

  router.patch('/admin/teamwork/accounts', ...admin, handle(async (req) => {
    const ids = [...new Set(Array.isArray(req.body.userIds) ? req.body.userIds : [])]
    if (!ids.length || ids.length > 200 || ids.some((id) => !Number.isSafeInteger(id)) || typeof req.body.enabled !== 'boolean') throw teamError('请选择学生及有效的开放状态')
    for (const id of ids) if (findUserById(id)?.role !== 'student') throw teamError('学生不存在', 404)
    if (!req.body.enabled) for (const id of ids) await keys.disableForUser(id)
    transaction(() => {
      for (const id of ids) {
        if (findUserById(id)?.role !== 'student') throw teamError('学生不存在', 404)
        db.prepare('UPDATE users SET teamwork_enabled=? WHERE id=?').run(Number(req.body.enabled), id)
      }
    })
    record(req, 'access_updated', { userIds: ids, enabled: req.body.enabled })
  }, true))
  router.get('/admin/teams', ...admin, handle(async (req) => {
    const teams = db.prepare('SELECT id FROM teams WHERE section_id IS ? ORDER BY archived,id DESC').all(req.section?.id ?? null).map(({ id }) => ({ ...getTeam(id), modelKey: req.user.role==='teacher'?undefined:keys.summary(id) }))
    const enrichedTeams = await Promise.all(teams.map(async (team) => {
      try {
        return { ...team, repositorySummary: await git(team.id, null, 'remote-summary') }
      } catch {
        return { ...team, repositorySummary: { ready: false, latest: null } }
      }
    }))
    return {
      teams: enrichedTeams,
      students: db.prepare(`SELECT u.id,u.username,u.display_name displayName,u.teamwork_enabled teamworkEnabled,u.disabled,
        m.team_id teamId FROM users u LEFT JOIN team_members m ON m.user_id=u.id AND m.team_id IN (SELECT id FROM teams WHERE section_id IS ?)
        WHERE u.role='student' AND (? IS NULL OR u.id IN (SELECT user_id FROM enrollments WHERE section_id=? AND left_at IS NULL)) ORDER BY u.id`).all(req.section?.id ?? null,req.section?.id ?? null,req.section?.id ?? null),
      requests: requests(req,'1=1')
    }
  }, true))
  router.patch('/admin/teams/:id', ...admin, handle((req) => {
    const team = editTeam(Number(req.params.id), req.body)
    record(req, 'admin_updated', { teamId: team.id })
    return { team }
  }, true))
  router.post('/admin/teams/:id/members', ...admin, handle(async (req) => {
    const teamId = Number(req.params.id)
    const userId = Number(req.body.userId)
    eligible(userId)
    if (member(userId) && req.section && !db.prepare('SELECT 1 FROM teams WHERE id=? AND section_id=?').get(member(userId).team_id,req.section.id)) throw teamError('学生仍在其他学期的团队中，请先处理旧团队',409)
    if (member(userId)?.team_id === teamId) throw teamError('该学生已经是本队成员', 409)
    if (getTeam(teamId).archived) throw teamError('团队已归档', 409)
    await keys.disableForUser(userId)
    transaction(() => {
      removeMember(userId, true)
      addMember(teamId, userId)
    })
    record(req, 'admin_member_added', { teamId, userId })
  }, true))
  router.delete('/admin/teams/:id/members/:userId', ...admin, handle(async (req) => {
    const membership = member(Number(req.params.userId))
    if (!membership || membership.team_id !== Number(req.params.id)) throw teamError('成员不存在', 404)
    await keys.disableForUser(Number(req.params.userId))
    transaction(() => removeMember(Number(req.params.userId), true))
    record(req, 'admin_member_removed', { teamId: membership.team_id, userId: Number(req.params.userId) })
  }, true))
  router.post('/admin/teams/:id/captain', ...admin, handle((req) => {
    transaction(() => transferCaptain(Number(req.params.id), Number(req.body.userId)))
    record(req, 'admin_captain_changed', { teamId: Number(req.params.id), userId: Number(req.body.userId) })
  }, true))
  router.post('/admin/teams/:id/archive', ...admin, handle(async (req) => {
    await keys.disable(req.params.id)
    transaction(() => archiveTeam(Number(req.params.id)))
    record(req, 'archived', { teamId: Number(req.params.id) })
  }, true))
  router.get('/admin/teams/:id/repository', ...admin, handle((req) => git(Number(req.params.id), null, 'remote', req.query), true))
  return router
}
