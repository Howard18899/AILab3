import { db, getCourseSettings, now } from './db.js'

export function check(ok, message = '无权访问该教学班或资源', status = 403) {
  if (!ok) throw Object.assign(new Error(message), { status })
}

export function sectionFor(user, id, write = false) {
  const section = db.prepare('SELECT * FROM sections WHERE id=?').get(Number(id))
  check(section && !user.disabled && !user.must_change_password)
  if (user.role === 'teacher') check(db.prepare('SELECT 1 FROM section_staff WHERE section_id=? AND user_id=?').get(section.id,user.id))
  else if (user.role === 'student') check(enrolled(section.id, user.id))
  else check(user.role === 'admin')
  if (write) check(!section.archived, '班级已归档，仅可查看历史记录', 409)
  return section
}
export function enrolled(sectionId, userId) {
  return db.prepare('SELECT 1 FROM enrollments WHERE section_id=? AND user_id=? AND left_at IS NULL').get(sectionId,Number(userId))
}
export function enroll(sectionId, userId, exemptPrevious = false) {
  const section = db.prepare('SELECT * FROM sections WHERE id=? AND archived=0').get(Number(sectionId))
  check(section, '请选择未归档班级',400)
  check(db.prepare("SELECT 1 FROM users WHERE id=? AND role='student'").get(userId), '学生不存在',404)
  check(!db.prepare('SELECT 1 FROM enrollments WHERE user_id=? AND term=? AND left_at IS NULL').get(userId,section.term),
    '该学生本学期已分班，请使用转班功能',409)
  db.prepare('INSERT INTO enrollments(section_id,user_id,term,joined_at) VALUES(?,?,?,?)').run(section.id,userId,section.term,now())
  if (exemptPrevious) db.prepare(`INSERT OR IGNORE INTO lesson_exemptions SELECT id,? FROM course_lessons l
    WHERE section_id=? AND published=1 AND NOT EXISTS (SELECT 1 FROM assignment_submissions s WHERE s.lesson_id=l.id AND s.user_id=?)`)
    .run(userId,section.id,userId)
}
export function courseSettings(sectionId) {
  const section = db.prepare('SELECT * FROM sections WHERE id=?').get(sectionId)
  const settings = getCourseSettings()
  if (section) Object.assign(settings,{COURSE_LATE_ENABLED:String(section.late_enabled), COURSE_LATE_HOURS:String(section.late_hours)})
  return settings
}
export function roster(row, history = false, includeExempt = false) {
  if (row.section_id == null) return db.prepare("SELECT id,username,display_name,new_api_user_id FROM users WHERE role='student' AND disabled=0 ORDER BY username").all()
  return db.prepare(`SELECT u.id,u.username,u.display_name,u.new_api_user_id, e.joined_at,
    e.id IS NULL AS former FROM users u LEFT JOIN enrollments e ON e.user_id=u.id AND e.section_id=? AND e.left_at IS NULL
    WHERE u.role='student' AND ((e.id IS NOT NULL AND u.disabled=0 AND (? OR NOT EXISTS
      (SELECT 1 FROM lesson_exemptions x WHERE x.lesson_id=? AND x.user_id=u.id)))
      OR (? AND EXISTS (SELECT 1 FROM assignment_submissions s WHERE s.lesson_id=? AND s.user_id=u.id)))
    ORDER BY u.username`).all(row.section_id,Number(includeExempt),row.id,Number(history),row.id)
}
export function teachingOnly(req,res,next) {
  check(['teacher','admin'].includes(req.user.role) && !req.user.must_change_password)
  next()
}

// Resolve the actual parent lesson for file, submission and extension routes.
export function courseScope(req,res,next) {
  const route = String(req.route.path)
  const staff = req.user.role !== 'student'
  const id = Number(req.params.id)
  let lessonId
  if (route.includes('/lessons/:id')) lessonId = id
  else if (route.endsWith('workspace-summary')) lessonId = Number(req.query.lessonId)
  else {
    for (const [key,table] of [['materials','lesson_materials'],['submissions','assignment_submissions'],['extension-requests','assignment_extension_requests']]) {
      if (!route.includes('/'+key+'/:id')) continue
      const item = db.prepare('SELECT * FROM '+table+' WHERE id=?').get(id)
      check(item,'记录不存在',404)
      lessonId = item.lesson_id
      if (key !== 'materials' && !staff) check(item.user_id===req.user.id)
      if (key==='submissions' && req.method==='DELETE') check(req.user.role==='admin')
    }
  }
  const lesson = lessonId === undefined ? null : db.prepare('SELECT * FROM course_lessons WHERE id=?').get(lessonId)
  if (lessonId !== undefined) check(lesson,'课次不存在',404)
  const requested = req.query.sectionId ?? req.get('X-Section-Id') ?? lesson?.section_id
  const section = sectionFor(req.user,requested,!['GET','HEAD'].includes(req.method))
  req.section = section
  if (lesson) {
    check(lesson.section_id===section.id)
    if (route.includes('/submissions/:id') && ['PATCH','PUT'].includes(req.method)) {
      const target=db.prepare('SELECT user_id FROM assignment_submissions WHERE id=?').get(id)
      check(enrolled(section.id,target.user_id),'转出学生的历史提交仅可查看',409)
    }
    if (!staff) {
      check(lesson.published)
      if (req.method!=='GET' && !route.endsWith('/copy-materials')) check(!db.prepare('SELECT 1 FROM lesson_exemptions WHERE lesson_id=? AND user_id=?').get(lesson.id,req.user.id),'转班前的免交任务需由教师先安排补交',409)
    }
  }
  const ids = req.params.userId ? [Number(req.params.userId)] : req.body?.userIds
  if (ids!==undefined) check(Array.isArray(ids) && ids.every(x=>Number.isSafeInteger(x) && enrolled(section.id,x)))
  if (/\/(exports|export-snapshots)(\/|$)|\/submissions\/export$/.test(route))
    check(req.user.role==='admin' && !section.archived, '对话导出仅对在授班级的管理员开放')
  next()
}

export function teamScope(req,user) {
  const route = req.route.path
  const teamId = req.params.teamId ?? (route.includes('/teams/:id') ? req.params.id : null)
  const assignmentId = route.includes('assignments/:id') ? req.params.id : null
  const team = teamId && db.prepare('SELECT section_id FROM teams WHERE id=?').get(Number(teamId))
  const assignment = assignmentId && db.prepare('SELECT section_id FROM team_assignments WHERE id=?').get(Number(assignmentId))
  // Match sessionUser's password policy after re-reading the account in the team queue.
  if (req.user.auth_method==='iaaa') user.must_change_password=0
  const section = sectionFor(user,req.query.sectionId ?? req.get('X-Section-Id') ?? team?.section_id ?? assignment?.section_id, !['GET','HEAD'].includes(req.method))
  req.section = section
  if (teamId) check(team?.section_id===section.id)
  if (assignmentId) check(assignment?.section_id===section.id)
  if (route.includes('/teams/requests/')) {
    const request = db.prepare('SELECT r.user_id,t.section_id FROM team_requests r JOIN teams t ON r.team_id=t.id WHERE r.id=?').get(Number(req.params.id))
    check(request?.section_id===section.id && enrolled(section.id,request.user_id))
  }
  if (route.startsWith('/teamwork/') && !route.startsWith('/admin/')) {
    check(db.prepare('SELECT 1 FROM team_members m JOIN teams t ON m.team_id=t.id WHERE user_id=? AND t.section_id=?').get(user.id,section.id))
  }
  if (route.includes('/model-key') && process.argv.includes('--demo')) check(false,'本地演示未启用团队密钥',409)
  if (route.includes('/model-key') || route.endsWith('/accounts')) check(user.role!=='teacher')
  for (const id of [req.params.userId,req.body?.userId,...(Array.isArray(req.body?.userIds)?req.body.userIds:[])]) {
    if (id!==undefined) check(enrolled(section.id,id))
  }
  return section
}
