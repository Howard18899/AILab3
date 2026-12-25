import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

// Keep this integration fixture completely separate from the two application databases.
const root=fileURLToPath(new URL('../',import.meta.url))
const fixture=fs.mkdtempSync(path.join(root,'section-test-'))
const cwd=process.cwd()
process.chdir(fixture)
process.argv.push('--demo')
const {config}=await import('../server/config.js')
assert.equal(config.dataDir,path.join(fixture,'demo-data'))
config.port=0
const {server}=await import('../server/index.js')
if(!server.listening) await once(server,'listening')
const {db}=await import('../server/db.js')
const origin='http://127.0.0.1:'+server.address().port+'/lab-api/'
after(async()=>{
  server.closeAllConnections()
  await new Promise(done=>server.close(done))
  db.close()
  process.chdir(cwd)
  if (path.dirname(fixture)===path.resolve(root) && path.basename(fixture).startsWith('section-test-')) fs.rmSync(fixture,{recursive:true,force:true,maxRetries:4})
})
async function access(cookie,url,body,code,verb) {
  const binary=Buffer.isBuffer(body)
  const res=await fetch(origin+url,{signal:AbortSignal.timeout(10000),method:verb || (body===undefined?'GET':'POST'),
    headers:{cookie,origin:new URL(origin).origin,'Content-Type':binary?'application/octet-stream':'application/json','x-file-name':'sample.txt'},
    body:binary?body:JSON.stringify(body)})
  const raw=Buffer.from(await res.arrayBuffer())
  assert.ok(code ? res.status===code : res.ok, url+' '+res.status+' '+raw.toString().slice(0,240))
  if (url==='auth/login') return res.headers.get('set-cookie').split(';')[0]
  if (res.headers.get('content-type')?.includes('application/json')) return JSON.parse(raw)
  return raw
}
async function login(username,password='Demo2027!') {
  const cookie=await access('','auth/login',{username,password})
  return (...args)=>access(cookie,...args)
}
const admin=await login('admin'), monday=await login('teacher01'), both=await login('teacher03')
const alice=await login('student01'), bob=await login('student31')
const list=(await admin('sections')).sections
const [first,second]=list
const getCourse=(who,id)=>who('admin/course?sectionId='+id)
const studentCourse=(who,id)=>who('course?sectionId='+id)
const a=(await getCourse(monday,first.id)).lessons[0]
const b=(await getCourse(both,second.id)).lessons[0]
const r1=(await admin('sections/1/roster')).students
const r2=(await admin('sections/2/roster')).students

test('Three roles, teaching assignments, roster and restricted accounts',async()=>{
  assert.deepEqual(list.map(x=>x.count),[30,30])
  assert.equal((await both('sections')).sections.length,2)
  assert.equal((await monday('sections')).sections.length,1)
  assert.equal((await alice('sections')).sections[0].count,undefined)
  await monday('sections/accounts',undefined,403)
  await alice('sections/1/roster',undefined,403)
  await alice('admin/course?sectionId=1',undefined,403)
  await monday('admin/course?sectionId=2',undefined,403)
  await monday('admin/course?sectionId=1',{COURSE_NAME:'Wrong'},403,'PUT')
  await monday('admin/course/lessons/'+a.id+'/submissions/export',{},403)
  await monday('admin/course/lessons/'+a.id+'/submissions/download?includeRelayLogs=1',undefined,403)
  await bob('course/materials/'+a.materials[0].id+'/download',undefined,403)
  await monday('admin/course/lessons/'+b.id+'/submissions?sectionId=1',undefined,403)
  await monday('admin/course/lessons/'+a.id+'/distribute',{userIds:[r1[0].id,r2[0].id]},403)
  await monday('admin/course/lessons/'+a.id+'/students/'+r2[0].id+'/deadline',{deadlineAt:Date.now()+100000},403,'PUT')
  await admin('sections/2/enroll',{userIds:[r1[0].id]},409)
  await admin('sections/2/enroll',{userIds:[r1[0].id],from:1},409)
})
test('Local upload, submission, private review, extension, roster export and class-only distribution',async()=>{
  const adminLesson='admin/course/lessons/'+a.id
  const ownLesson='course/lessons/'+a.id
  await monday(adminLesson+'/materials',Buffer.from('sample'))
  const dist=await monday(adminLesson+'/distribute',{})
  assert.equal(dist.results.length,30)
  const collected=await monday(adminLesson+'/collect',{})
  assert.ok(collected.includes(Buffer.from('student01')) && !collected.includes(Buffer.from('student31')))
  assert.equal(fs.existsSync(path.join(config.dataDir,'workspaces',String(r2[0].id),a.coursewarePath,'sample.txt')),false)
  await alice('local/files?sectionId=1&lessonId='+a.id+'&name=answer.txt',Buffer.from('my work'))
  const {submission}=await alice(ownLesson+'/submit',{note:'提交测试'})
  assert.equal(submission.version,2)
  const review='admin/course/submissions/'+submission.id
  await monday(review+'/note',{adminNote:'看到了'},200,'PATCH')
  await monday(review+'/private-note',{privateNote:'内部记录'},200,'PATCH')
  await monday(review,undefined,403,'DELETE')
  await bob('course/submissions/'+submission.id+'/download',undefined,403)
  assert.equal((await monday(review+'/files')).files.length,2)
  const before=(await studentCourse(alice,1)).lessons[0]
  assert.equal(before.submissions[0].adminNote,'看到了')
  assert.equal(before.pendingExtensionCount,undefined)
  assert.ok(!JSON.stringify(before).includes('内部记录'))
  const {request}=await alice(ownLesson+'/extension-requests',{requestedHours:24,reason:'需要延长一天以完成附件整理与测试'})
  await monday('admin/course/extension-requests/'+request.id+'/review',{status:'approved'})
  assert.equal((await studentCourse(alice,1)).lessons[0].effectiveDeadlineAt,a.deadlineAt+86400000)
  const zip=await monday(adminLesson+'/submissions/download')
  assert.equal(zip.subarray(0,2).toString(),'PK')
  assert.ok(zip.includes(Buffer.from('student01')) && !zip.includes(Buffer.from('student31')))
  await monday(adminLesson,undefined,409,'DELETE')
})
test('Multi-class copy uses independent files, deadlines and submissions',async()=>{
  const input={lessonId:a.id,targets:[{id:2,deadline:a.deadlineAt+3600000}],publish:true}
  await monday('sections/1/copy',input,403)
  await both('sections/1/copy',input)
  const copy=(await studentCourse(bob,2)).lessons.find(row=>row.title===a.title && row.id!==b.id)
  assert.equal(copy.deadlineAt,input.targets[0].deadline)
  assert.equal(copy.submissions.length,0)
  assert.notEqual(copy.assignmentPath,a.assignmentPath)
  const original=(await getCourse(both,1)).lessons[0]
  assert.equal(original.deadlineAt,a.deadlineAt)
  const upload=original.materials.find(m=>m.filename==='sample.txt')
  await monday('admin/course/materials/'+upload.id,undefined,200,'DELETE')
  assert.equal((await bob('course/materials/'+copy.materials.find(m=>m.filename==='sample.txt').id+'/download')).toString(),'sample')
})
test('Team membership, group assignments and captain snapshots stay in their section',async()=>{
  const teams=(await monday('admin/teams?sectionId=1')).teams
  const other=(await both('admin/teams?sectionId=2')).teams[0]
  assert.equal(teams.length,3)
  await monday('admin/teams/'+teams[0].id+'/members',{userId:r2[25].id},403)
  await alice('teams/'+other.id+'/requests',{},403)
  await monday('admin/team-assignments?sectionId=1',{title:'测试',published:true,teamIds:[other.id]},403)
  const team=(await alice('teamwork?sectionId=1')).team
  const groupWork=(await alice('teams/'+team.id+'/assignments')).assignments[0]
  const url='teams/'+team.id+'/assignments/'+groupWork.id
  await alice('local/team?sectionId=1&name=hello.txt',Buffer.from('team content'))
  const preview=await alice(url+'/preflight',{})
  const result=await alice(url+'/submit',{token:preview.token,confirmed:true})
  assert.equal(result.submission.version,1)
  assert.equal((await monday('admin/team-assignments/'+groupWork.id+'/download')).slice(0,2).toString(),'PK')
})
test('Transfer keeps history, waives previous work and lets teachers assign makeups',async()=>{
  const user=r1.find(u=>u.username==='student20')
  const student=await login(user.username)
  await admin('sections/2/enroll',{userIds:[user.id],from:1})
  await student('course?sectionId=1',undefined,403)
  assert.ok((await studentCourse(student,2)).lessons.every(l=>l.exempt))
  const old=(await getCourse(monday,1)).lessons.at(-1)
  assert.ok((await monday('admin/course/lessons/'+old.id+'/submissions')).students.find(u=>u.id===user.id).former)
  const list='admin/course/lessons/'+b.id+'/submissions'
  assert.equal((await both(list)).students.length,30)
  await both('sections/2/makeup',{userId:user.id,lessonId:b.id,deadline:Date.now()+86400000})
  assert.equal((await both(list)).students.length,31)
})
test('Transferred work remains readable without contributing to pending reviews',async()=>{
  const student=r1.find(u=>u.username==='student17')
  const before=(await monday('sections')).sections[0]
  await admin('sections/2/enroll',{userIds:[student.id],from:1})
  const after=(await monday('sections')).sections[0]
  assert.equal(after.reviews,before.reviews-1)
  assert.equal(after.expected,before.expected-5)
  assert.equal(after.done,before.done-4)
  const lesson=(await getCourse(monday,1)).lessons.find(l=>l.position===4)
  const records=await monday('admin/course/lessons/'+lesson.id+'/submissions')
  assert.equal(records.students.find(u=>u.id===student.id).former,true)
  const latest=records.submissions.find(s=>s.userId===student.id)
  assert.ok(latest)
  await monday('admin/course/submissions/'+latest.id+'/note',{adminNote:'转出后不可更改'},409,'PATCH')
})
test('Teacher lifecycle, clean classroom, new account and second term',async()=>{
  const teacher=await admin('sections/teachers',{username:'newteacher',displayName:'新教师',password:'password01'})
  const {id}=await admin('sections',{name:'实验课',term:'下学期',staff:[teacher.id]})
  const t=await login('newteacher','password01')
  await t('sections',undefined,403)
  await t('auth/change-password',{newPassword:'password02'})
  assert.equal((await t('sections')).sections[0].id,id)
  await admin('sections/'+id+'/enroll',{userIds:[r1[0].id]})
  assert.equal((await alice('sections')).sections.length,2)
  const data=await admin('admin/users/batch',{sectionId:id,users:[{username:'newstudent',displayName:'新同学',password:'password03'}]})
  assert.equal(JSON.parse(data.toString().trim().split('\n').at(-1)).type,'complete')
  assert.equal((await t('sections/'+id+'/roster')).students.length,2)
  const created=await t('admin/course/lessons?sectionId='+id,{title:'新课次',published:true})
  assert.equal((await studentCourse(alice,id)).lessons[0].id,created.lesson.id)
  await admin('sections/teachers',{id:teacher.id,displayName:'教师',disabled:true})
  await t('sections',undefined,401)
})
test('Archive is read-only and restorable with student and teacher history',async()=>{
  await monday('sections/1/archive',{archived:true},403)
  await admin('sections/1/archive',{archived:true})
  assert.ok((await studentCourse(alice,1)).lessons.length)
  await monday('admin/course/lessons?sectionId=1',{title:'应被拒绝'},409)
  await alice('course/lessons/'+a.id+'/submit',{},409)
  await alice('teams?sectionId=1',{},409)
  await alice('course/materials/'+a.materials[0].id+'/download')
  const history=await alice('sections/1/team-history')
  assert.equal(history.assignments[0].submissions.length,1)
  const snapshot=history.assignments[0].submissions[0].id
  assert.ok((await alice('sections/1/team-history/'+snapshot)).length)
  await bob('sections/1/team-history/'+snapshot,undefined,403)
  await admin('sections/1/archive',{archived:false})
  assert.equal((await alice('teamwork?sectionId=1')).team.name,history.name)
  assert.equal((await monday('sections')).sections[0].archived,0)
})

test('Guests can download resources but only students and teachers can send feedback', async () => {
  assert.ok(Array.isArray((await access('', 'public-resources')).resources))
  await access('', 'feedback', {content:'访客'}, 401)
  await access('', 'feedback/mine', undefined, 401)
  await access('', 'admin/feedback', undefined, 401)
  await admin('feedback', {content:'管理员'}, 403)
  for (const user of [monday, alice]) {
    await user('admin/feedback', undefined, 403)
    await user('admin/feedback/ABC', {status:'resolved', version:0}, 403, 'PATCH')
    await user('feedback', {content:'  '}, 400)
    await user('feedback', {content:'x'.repeat(2001)}, 400)
    await user('feedback', {content:'匿名', anonymous:'true'}, 400)
  }
})

test('Both admin levels handle feedback, only the owner receives replies, even when anonymous', async () => {
  const account = await admin('admin/administrators', {
    username:'feedbackadmin', displayName:'反馈管理员', password:'Feedback123!'
  })
  const ordinary = await login('feedbackadmin', 'Feedback123!')
  await ordinary('admin/feedback', undefined, 403)
  await ordinary('auth/change-password', {newPassword:'Feedback456!'})
  const signed = await monday('feedback', {content:'教师反馈原文'}, 201)
  const anonymous = await alice('feedback', {content:'匿名学生反馈原文', anonymous:true}, 201)
  const box = await ordinary('admin/feedback?status=pending')
  const teacherItem = box.items.find(item => item.id === signed.id)
  assert.equal(teacherItem.username, 'teacher01')
  assert.equal(teacherItem.content, '教师反馈原文')
  const item = box.items.find(entry => entry.id === anonymous.id)
  assert.equal(item.content, '匿名学生反馈原文')
  assert.equal(item.anonymous, true)
  assert.equal(item.username, null)
  assert.equal(item.displayName, null)
  assert.ok(!('mailbox' in item))
  assert.equal(db.prepare('SELECT author_id FROM feedback WHERE id=?').get(item.id).author_id, null)
  assert.equal((await admin('admin/feedback')).total, 2)
  const route = 'admin/feedback/' + item.id
  await ordinary(route, {status:'processing', version:0, reply:'已接收，请稍候'}, 200, 'PATCH')
  await admin(route, {status:'resolved', version:0, reply:'过期修改'}, 409, 'PATCH')
  await admin(route, {status:'resolved', version:1, reply:'问题已修复'}, 200, 'PATCH')
  assert.equal((await ordinary('admin/feedback?status=resolved')).items[0].version, 2)
  const returning = await login('student01')
  const progress = (await returning('feedback/mine')).items
  assert.equal(progress.length, 1)
  assert.equal(progress[0].id, item.id)
  assert.equal(progress[0].status, 'resolved')
  assert.deepEqual(progress[0].replies.map(r => r.content), ['已接收，请稍候','问题已修复'])
  assert.ok(!('content' in progress[0]) && !('mailbox' in progress[0]))
  assert.equal((await bob('feedback/mine?userId=' + r1[0].id)).total, 0)
  const other = (await monday('feedback/mine')).items
  assert.deepEqual(other.map(it => it.id), [signed.id])
  assert.deepEqual(other[0].replies, [])
  assert.ok(!('content' in other[0]))
  assert.doesNotMatch(JSON.stringify(await access('', 'public-resources')), /反馈原文|问题已修复/)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM audit_logs').all()), /反馈原文|问题已修复/)
  await admin('admin/administrators/' + account.id, {disabled:true}, 200, 'PATCH')
  await ordinary('admin/feedback', undefined, 401)
})

test('Feedback state, page bounds and sending limits', async () => {
  await admin('admin/feedback?status=oops', undefined, 400)
  await admin('admin/feedback?page=-1', undefined, 400)
  const {id} = await bob('feedback', {content:'作业提示建议'}, 201)
  const route = 'admin/feedback/' + id
  await admin(route, {version:0, status:'bad'}, 400, 'PATCH')
  await admin(route, {version:0, status:'pending', reply:'   '}, 400, 'PATCH')
  await admin(route, {version:0, status:'processing', reply:'a'.repeat(2001)}, 400, 'PATCH')
  await admin(route, {version:0, status:'resolved'}, 200, 'PATCH')
  assert.equal((await bob('feedback/mine')).items[0].status, 'resolved')
  for (let i=1;i<5;i++) await bob('feedback', {content:'建议 '+i, anonymous:true}, 201)
  await bob('feedback', {content:'第六次'}, 429)
  assert.equal((await bob('feedback/mine?page=2')).items.length, 0)
})

test('Only admins may delete a confirmed section, retaining accounts and other classes', async()=>{
  const {name,term}=first
  const route='sections/'+first.id
  const users=db.prepare('SELECT id FROM users ORDER BY id').all()
  const other=await admin('sections/'+second.id+'/roster')
  await monday(route,{name,term},403,'DELETE')
  await alice(route,{name,term},403,'DELETE')
  await admin(route,{name:'wrong',term},409,'DELETE')
  const {submissionDir}=await import('../server/course.js')
  const files=db.prepare('SELECT stored_name FROM assignment_submissions WHERE lesson_id IN (SELECT id FROM course_lessons WHERE section_id=?)').all(first.id)
  assert.ok(files.some(row=>fs.existsSync(path.join(submissionDir,row.stored_name))))
  await admin(route,{name,term},200,'DELETE')
  assert.ok(files.every(row=>!fs.existsSync(path.join(submissionDir,row.stored_name))))
  assert.ok(!(await admin('sections')).sections.some(s=>s.id===first.id))
  assert.deepEqual(db.prepare('SELECT id FROM users ORDER BY id').all(),users)
  assert.deepEqual(await admin('sections/'+second.id+'/roster'),other)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  const {id}=await admin('sections',{name,term})
  await admin('sections/'+id,{name,term},200,'DELETE')
})
