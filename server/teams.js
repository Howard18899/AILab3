import { db, findUserById, now } from './db.js'

export function teamError(message, status = 400, code = 'TEAM_ERROR') {
  return Object.assign(new Error(message), { status, code })
}

// One queue covers membership changes and Git operations, including permission rechecks.
let queue = Promise.resolve()
export function withTeamLock(task) {
  const result = queue.then(task)
  queue = result.catch(() => {})
  return result
}

export function transaction(task) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = task()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function eligible(userId) {
  const user = findUserById(Number(userId))
  if (!user || user.role !== 'student' || user.disabled || !user.teamwork_enabled) {
    throw teamError('团队协作尚未开放或账号不可用', 403, 'TEAMWORK_DISABLED')
  }
  return user
}

export function member(userId) {
  return db.prepare(`SELECT m.*, t.archived FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = ?`).get(Number(userId))
}

export function getTeam(id) {
  const row = db.prepare('SELECT * FROM teams WHERE id = ?').get(Number(id))
  if (!row) throw teamError('团队不存在', 404)
  return {
    id: row.id, name: row.name, description: row.description, projectName: row.project_name,
    projectDescription: row.project_description, version: row.version, archived: Boolean(row.archived),
    repositoryState: row.repository_state, createdAt: row.created_at,
    members: row.archived ? JSON.parse(row.archived_members) : db.prepare(`SELECT m.user_id id, m.role, u.username, u.display_name displayName,
      u.teamwork_enabled teamworkEnabled, u.disabled FROM team_members m JOIN users u ON u.id = m.user_id
      WHERE m.team_id = ? ORDER BY m.role, m.user_id`).all(row.id)
  }
}

export function requireTeam(userId, teamId, captain = false) {
  eligible(userId)
  const membership = member(userId)
  if (!membership || membership.team_id !== Number(teamId) || membership.archived) throw teamError('你不是这个团队的成员', 403)
  if (captain && membership.role !== 'captain') throw teamError('此操作需要队长处理', 403)
  return membership
}

export function fields(body) {
  const result = {}
  for (const [key, max] of [['name', 80], ['description', 2000], ['projectName', 120], ['projectDescription', 4000]]) {
    if (typeof body[key] !== 'string' || body[key].trim().length > max) throw teamError('请填写有效的团队信息')
    result[key] = body[key].trim()
  }
  if (!result.name) throw teamError('请填写团队名称')
  return result
}

export function createTeam(userId, body, sectionId=null) {
  eligible(userId)
  const data = fields(body)
  return transaction(() => {
    if (member(userId)) throw teamError('请先退出当前团队', 409)
    const id = Number(db.prepare(`INSERT INTO teams (name,description,project_name,project_description,created_at,section_id)
      VALUES (?,?,?,?,?,?)`).run(data.name, data.description, data.projectName, data.projectDescription, now(),sectionId).lastInsertRowid)
    addMember(id, userId, 'captain')
    return getTeam(id)
  })
}

export function editTeam(id, body) {
  const team = getTeam(id)
  if (team.archived) throw teamError('团队已归档，无法修改', 409)
  const data = fields(body)
  const result = db.prepare(`UPDATE teams SET name=?,description=?,project_name=?,project_description=?,version=version+1
    WHERE id=? AND version=?`).run(data.name, data.description, data.projectName, data.projectDescription, id, Number(body.version))
  if (!result.changes) throw teamError('队友刚刚更新了信息，请刷新后重新编辑', 409, 'STALE_TEAM')
  return getTeam(id)
}

export function addMember(teamId, userId, role = 'member') {
  eligible(userId)
  if (getTeam(teamId).archived) throw teamError('团队已归档', 409)
  const {section_id} = db.prepare('SELECT section_id FROM teams WHERE id=?').get(teamId)
  if (section_id && !db.prepare('SELECT 1 FROM enrollments WHERE user_id=? AND section_id=? AND left_at IS NULL').get(userId,section_id)) throw teamError('仅允许本班学生加入团队',403)
  if (member(userId)) throw teamError('该学生已经加入其他团队', 409)
  db.prepare('INSERT INTO team_members (team_id,user_id,role,joined_at) VALUES (?,?,?,?)').run(teamId, userId, role, now())
  db.prepare("UPDATE team_requests SET status='closed',reviewed_at=? WHERE user_id=? AND status='pending'").run(now(), userId)
}

export function removeMember(userId, allowTransfer = false) {
  const membership = member(userId)
  if (!membership) return
  const others = db.prepare('SELECT user_id FROM team_members WHERE team_id=? AND user_id<>? ORDER BY joined_at,user_id').all(membership.team_id, userId)
  if (membership.role === 'captain' && others.length && !allowTransfer) throw teamError('请先把队长转让给另一位成员', 409)
  if (!others.length) db.prepare('UPDATE teams SET archived_members=? WHERE id=?').run(JSON.stringify(getTeam(membership.team_id).members), membership.team_id)
  db.prepare('DELETE FROM team_members WHERE user_id=?').run(userId)
  if (!others.length) {
    db.prepare('UPDATE teams SET archived=1,version=version+1 WHERE id=?').run(membership.team_id)
    db.prepare("UPDATE team_requests SET status='closed',reviewed_at=? WHERE team_id=? AND status='pending'").run(now(), membership.team_id)
  } else if (membership.role === 'captain') {
    db.prepare("UPDATE team_members SET role='captain' WHERE user_id=?").run(others[0].user_id)
  }
}

export function transferCaptain(teamId, userId) {
  const target = member(userId)
  if (!target || target.team_id !== teamId) throw teamError('请选择本队成员')
  eligible(userId)
  db.prepare("UPDATE team_members SET role='member' WHERE team_id=? AND role='captain'").run(teamId)
  db.prepare("UPDATE team_members SET role='captain' WHERE team_id=? AND user_id=?").run(teamId, userId)
}

export function archiveTeam(id) {
  const team = getTeam(id)
  if (team.archived) return
  db.prepare('UPDATE teams SET archived=1,archived_members=?,version=version+1 WHERE id=?').run(JSON.stringify(team.members), id)
  db.prepare('DELETE FROM team_members WHERE team_id=?').run(id)
  db.prepare("UPDATE team_requests SET status='closed',reviewed_at=? WHERE team_id=? AND status='pending'").run(now(), id)
}
