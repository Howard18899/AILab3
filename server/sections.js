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
export function teachingOnly(req,res,next) {
  check(['teacher','admin'].includes(req.user.role) && !req.user.must_change_password)
  next()
}
