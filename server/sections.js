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
}
export function teachingOnly(req,res,next) {
  check(['teacher','admin'].includes(req.user.role) && !req.user.must_change_password)
  next()
}
