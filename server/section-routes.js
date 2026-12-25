import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { db, now, findUserById, findUserByUsername, publicUser, audit } from './db.js'
import { normalizeUsername, validUsername, hashPassword } from './security.js'
import { transaction, withTeamLock, member, archiveTeam } from './teams.js'
import { teamKeys } from './team-keys.js'
import { sectionFor, enrolled, enroll, check, teachingOnly, roster } from './sections.js'
import { config } from './config.js'
import { materialDir, submissionDir } from './course.js'

function clean(value,n) { return String(value ?? '').trim().slice(0,n) }
function overview(section,user) {
  const staff = db.prepare(`SELECT u.id,u.display_name displayName FROM users u JOIN section_staff s ON s.user_id=u.id
    WHERE s.section_id=? ORDER BY u.id`).all(section.id)
  if (user.role==='student') return {...section,staff}
  const count = db.prepare('SELECT count(*) n FROM enrollments WHERE section_id=? AND left_at IS NULL').get(section.id).n
  let pending=0, reviews=0, expected=0, done=0
  const lessons = db.prepare('SELECT * FROM course_lessons WHERE section_id=? AND published=1 ORDER BY position DESC,id DESC').all(section.id)
  for (const row of lessons) {
    const work = db.prepare(`SELECT s.user_id,s.admin_note FROM assignment_submissions s WHERE id IN
      (SELECT max(id) FROM assignment_submissions WHERE lesson_id=? GROUP BY user_id)`).all(row.id)
    const due = roster(row)
    const ids = new Set(due.map(u=>u.id))
    if (row.assignment_instructions || row.deadline_at || work.length) expected+=ids.size
    for (const item of work) {
      if (!ids.has(item.user_id)) continue
      done++
      if (!item.admin_note) reviews++
    }
    const requests=db.prepare("SELECT user_id FROM assignment_extension_requests WHERE lesson_id=? AND status='pending'").all(row.id)
    pending += requests.filter(r=>ids.has(r.user_id)).length
  }
  const upcoming=lessons.filter(l=>l.deadline_at>now()).map(l=>({title:l.title,deadline:l.deadline_at,id:l.id}))
  return {...section,staff,count,pending,reviews,expected,done,upcoming,lessons:lessons.length}
}
function setStaff(id,staff) {
  check(Array.isArray(staff) && staff.every(uid=>Number.isSafeInteger(uid) && findUserById(uid)?.role==='teacher'),'请选择有效教师',400)
  db.prepare('DELETE FROM section_staff WHERE section_id=?').run(id)
  for (const uid of new Set(staff)) db.prepare('INSERT INTO section_staff VALUES(?,?)').run(id,uid)
}
export function sectionRouter({auth,adminOnly,cancelExports}) {
  const router=express.Router()
  const ready=[auth,(req,res,next)=>{check(!req.user.must_change_password,'请先修改密码');next()}]
  const admin=[...ready,adminOnly]
  const staff=[...ready,teachingOnly]
  router.get('/sections',...ready,(req,res)=>{
    const rows=db.prepare(`SELECT * FROM sections WHERE ?='admin' OR
      (?='teacher' AND id IN (SELECT section_id FROM section_staff WHERE user_id=?)) OR
      (?='student' AND id IN (SELECT section_id FROM enrollments WHERE user_id=? AND left_at IS NULL))
      ORDER BY archived, term DESC, id`).all(req.user.role,req.user.role,req.user.id,req.user.role,req.user.id)
    res.json({sections: rows.map(s=>overview(s,req.user))})
  })
  router.get('/sections/accounts',...admin,(_req,res)=>{
    const users=db.prepare("SELECT * FROM users WHERE role!='admin' ORDER BY username").all().map(publicUser)
    res.json({users,enrollments:db.prepare('SELECT user_id,section_id,term FROM enrollments WHERE left_at IS NULL').all()})
  })
  router.post('/sections/teachers',...admin,async(req,res)=>{
    const {id,password,disabled}=req.body
    const teacher=id && findUserById(Number(id))
    const username=teacher?.username || normalizeUsername(req.body.username)
    const name=clean(req.body.displayName,50)
    check(!id || teacher?.role==='teacher','教师不存在',404)
    check(validUsername(username) && name,'请填写姓名及有效的登录账号',400)
    check(teacher || !findUserByUsername(username),'账号已存在',409)
    check((teacher && !password) || (typeof password==='string' && password.length>=8 && password.length<=128),'密码长度须为 8 至 128 位',400)
    const hash=password && await hashPassword(password)
    let uid=teacher?.id
    transaction(()=>{
      if (!teacher) uid=Number(db.prepare("INSERT INTO users(username,display_name,password_hash,role,created_at) VALUES(?,?,?,'teacher',?)").run(username,name,hash,now()).lastInsertRowid)
      else {
        db.prepare('UPDATE users SET display_name=?,disabled=? WHERE id=?').run(name,Number(!!disabled),uid)
        if (hash) db.prepare('UPDATE users SET password_hash=?,must_change_password=1 WHERE id=?').run(hash,uid)
        if (hash || disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid)
      }
      audit(req.user.id,'sections.teacher_saved',uid)
    })
    res.json({id:uid})
  })
  router.post('/sections',...admin,(req,res)=>{
    const body=req.body
    const name=clean(body.name,60), term=clean(body.term,40).replace(/\s/g,'')
    check(name && term,'请填写班级名称和学期',400)
    const previous=body.id ? sectionFor(req.user,body.id,true) : null
    check(!db.prepare('SELECT 1 FROM sections WHERE name=? AND term=? AND id!=?').get(name,term,previous?.id || 0),'本学期已有同名班级',409)
    const id=transaction(()=>{
      const fields=[name,term,clean(body.schedule,120),clean(body.location,120),clean(body.description,1000)]
      if (previous && previous.term!==term) {
        check(!db.prepare('SELECT 1 FROM enrollments WHERE section_id=?').get(previous.id),'已有学生记录的班级不能更换学期',409)
      }
      if (previous) db.prepare('UPDATE sections SET name=?,term=?,schedule=?,location=?,description=? WHERE id=?').run(...fields,previous.id)
      const sid=previous?.id || Number(db.prepare('INSERT INTO sections(name,term,schedule,location,description) VALUES(?,?,?,?,?)').run(...fields).lastInsertRowid)
      setStaff(sid,body.staff || [])
      audit(req.user.id,'sections.saved',null,{sectionId:sid,name,term,staff:body.staff})
      return sid
    })
    res.json({id})
  })
  router.delete('/sections/:id',...admin,async(req,res)=>{
    await withTeamLock(async()=>{
      const section=sectionFor(req.user,req.params.id)
      const {id,name,term}=section
      check(req.body?.name===name && req.body?.term===term,
        '班级信息已变化，请刷新后重新确认',409)
      const teams=db.prepare('SELECT id FROM teams WHERE section_id=? AND archived=0').all(id)
      for (const team of teams) await teamKeys.disable(team.id)
      const files=[]
      transaction(()=>{
        const current=sectionFor(req.user,id)
        check(current.name===name && current.term===term,'班级信息已变化，请刷新后重新确认',409)
        for (const team of teams) archiveTeam(team.id)
        db.prepare('UPDATE teams SET section_id=NULL WHERE section_id=?').run(id)
        const teamDir=path.join(config.dataDir,'team-assignments')
        const assignments='SELECT id FROM team_assignments WHERE section_id=?'
        const lessons='SELECT id FROM course_lessons WHERE section_id=?'
        for (const [table,dir,condition] of [
          ['lesson_materials',materialDir,'lesson_id IN ('+lessons+')'],
          ['assignment_submissions',submissionDir,'lesson_id IN ('+lessons+')'],
          ['team_assignment_materials',teamDir,'assignment_id IN ('+assignments+')'],
          ['team_assignment_submissions',teamDir,'assignment_id IN ('+assignments+')']
        ]) {
          for (const row of db.prepare('SELECT stored_name FROM '+table+' WHERE '+condition).all(id)) {
            const file=path.resolve(dir,row.stored_name)
            if (path.dirname(file)===path.resolve(dir)) files.push({file,recursive:dir===submissionDir})
          }
        }
        for (const table of ['team_assignment_targets','team_assignment_materials','team_assignment_submissions'])
          db.prepare('DELETE FROM '+table+' WHERE assignment_id IN ('+assignments+')').run(id)
        // Lesson children cascade. User accounts and personal workspaces stay intact.
        for (const table of ['team_assignments','course_lessons','section_archived_teams','enrollments','section_staff'])
          db.prepare('DELETE FROM '+table+' WHERE section_id=?').run(id)
        db.prepare('DELETE FROM sections WHERE id=?').run(id)
        audit(req.user.id,'sections.deleted',null,{sectionId:id,name,term})
      })
      cancelExports(id)
      return files
    }).then(async files=>{
      for (const {file,recursive} of files) {
        try { await fs.promises.rm(file,{force:true,recursive,maxRetries:3}) }
        catch (err) { console.error('班级附件清理失败',req.params.id,err) }
      }
    })
    res.json({ok:true})
  })
  router.post('/sections/:id/archive',...admin,async(req,res)=>{
    const archived=req.body.archived
    check(typeof archived==='boolean','请选择班级状态',400)
    await withTeamLock(async()=>{
      const section=sectionFor(req.user,req.params.id)
      if (Boolean(section.archived)===archived) return
      const teams=db.prepare('SELECT id FROM teams WHERE section_id=? AND archived=0').all(section.id)
      if (archived) for (const team of teams) await teamKeys.disable(team.id)
      transaction(()=>{
        if (archived) {
          for (const team of teams) {
            db.prepare('INSERT INTO section_archived_teams VALUES (?,?)').run(section.id,team.id)
            archiveTeam(team.id)
          }
        } else {
          check(!db.prepare(`SELECT 1 FROM enrollments a JOIN enrollments b ON a.user_id=b.user_id
            WHERE a.section_id=? AND b.section_id!=a.section_id AND a.term=b.term AND a.left_at IS NULL AND b.left_at IS NULL`).get(section.id),'存在同学期班级冲突',409)
          // Restore only teams frozen by this class, never a previously retired team.
          const frozen=db.prepare(`SELECT t.id,t.archived_members FROM section_archived_teams f
            JOIN teams t ON t.id=f.team_id WHERE f.section_id=?`).all(section.id)
          for (const team of frozen) {
            const people=JSON.parse(team.archived_members).filter(u=>enrolled(section.id,u.id))
            if (!people.length) continue
            check(!people.some(p=>member(p.id)),'原团队成员已加入其他团队，请先处理冲突',409)
            db.prepare("UPDATE teams SET archived=0,archived_members='[]',version=version+1 WHERE id=?").run(team.id)
            if (!people.some(p=>p.role==='captain')) people[0].role='captain'
            for (const p of people) db.prepare('INSERT INTO team_members(user_id,team_id,role,joined_at) VALUES(?,?,?,?)').run(p.id,team.id,p.role,now())
          }
          db.prepare('DELETE FROM section_archived_teams WHERE section_id=?').run(section.id)
        }
        db.prepare('UPDATE sections SET archived=? WHERE id=?').run(Number(archived),section.id)
        audit(req.user.id,archived?'sections.archived':'sections.restored',null,{sectionId:section.id})
      })
      if (archived) cancelExports(section.id)
    })
    res.json({ok:true})
  })
  function frozenTeam(req) {
    const s=sectionFor(req.user,req.params.id)
    check(s.archived && req.user.role==='student')
    return db.prepare(`SELECT t.* FROM teams t JOIN section_archived_teams f ON f.team_id=t.id WHERE f.section_id=?`)
      .all(s.id).find(t=>JSON.parse(t.archived_members).some(p=>p.id===req.user.id))
  }
  router.get('/sections/:id/team-history',...ready,(req,res)=>{
    const team=frozenTeam(req)
    if(!team) return res.json({assignments:[]})
    const rows=db.prepare(`SELECT a.id,a.title,a.instructions FROM team_assignments a
      JOIN team_assignment_targets x ON x.assignment_id=a.id WHERE x.team_id=? AND a.published=1 AND a.section_id=?`).all(team.id,team.section_id)
    const assignments=rows.map(a=>({...a,submissions:db.prepare(`SELECT id,version,created_at,admin_note FROM team_assignment_submissions
      WHERE team_id=? AND assignment_id=? ORDER BY version DESC`).all(team.id,a.id)}))
    res.json({name:team.name,assignments})
  })
  router.get('/sections/:id/team-history/:submission',...ready,(req,res)=>{
    const team=frozenTeam(req)
    check(team)
    const item=db.prepare(`SELECT s.stored_name FROM team_assignment_submissions s JOIN team_assignments a ON a.id=s.assignment_id
      WHERE s.id=? AND a.published=1 AND s.team_id=? AND a.section_id=?`).get(Number(req.params.submission),team.id,team.section_id)
    check(item)
    res.download(path.join(config.dataDir,'team-assignments',item.stored_name),'team-submission.zip')
  })
  router.post('/sections/:id/announcement',...staff,(req,res)=>{
    const s=sectionFor(req.user,req.params.id,true)
    db.prepare('UPDATE sections SET announcement=? WHERE id=?').run(clean(req.body.text,3000),s.id)
    audit(req.user.id,'sections.announcement',null,{sectionId:s.id})
    res.json({ok:true})
  })
  router.get('/sections/:id/roster',...staff,(req,res)=>{
    const s=sectionFor(req.user,req.params.id)
    const students=db.prepare(`SELECT u.id,u.username,u.display_name displayName,u.disabled,e.joined_at joinedAt,e.left_at leftAt,
      (SELECT t.name FROM teams t JOIN team_members m ON t.id=m.team_id WHERE t.section_id=e.section_id AND m.user_id=u.id) team
      FROM enrollments e JOIN users u ON u.id=e.user_id WHERE e.section_id=? ORDER BY e.left_at,u.username`).all(s.id)
    const exemptions=db.prepare(`SELECT x.user_id,l.title,l.id FROM lesson_exemptions x JOIN course_lessons l ON l.id=x.lesson_id WHERE l.section_id=?`).all(s.id)
    res.json({students,exemptions})
  })
  router.post('/sections/:id/enroll',...admin,async(req,res)=>{
    const {userIds,from}=req.body
    check(Array.isArray(userIds) && userIds.length && userIds.every(Number.isSafeInteger),'请选择要分班的学生',400)
    await withTeamLock(()=>transaction(()=>{
      const target=sectionFor(req.user,req.params.id,true)
      const old=from && sectionFor(req.user,from,true)
      if (old) check(old.id!==target.id && old.term===target.term,'请在同一学期选择不同的班级',400)
      for (const uid of new Set(userIds)) {
        if (old) {
          check(enrolled(old.id,uid))
          check(!member(uid),'请先在团队管理中处理该学生的原团队关系',409)
          db.prepare('UPDATE enrollments SET left_at=? WHERE user_id=? AND section_id=? AND left_at IS NULL').run(now(),uid,old.id)
          db.prepare(`UPDATE team_requests SET status='closed',reviewed_at=? WHERE user_id=? AND status='pending'
            AND team_id IN (SELECT id FROM teams WHERE section_id=?)`).run(now(),uid,old.id)
          db.prepare(`UPDATE assignment_extension_requests SET status='withdrawn' WHERE user_id=? AND status='pending'
            AND lesson_id IN (SELECT id FROM course_lessons WHERE section_id=?)`).run(uid,old.id)
        }
        enroll(target.id,uid,!!old)
        audit(req.user.id,old?'sections.transferred':'sections.enrolled',uid,{sectionId:target.id,from:old?.id})
      }
    }))
    res.json({ok:true})
  })
  router.post('/sections/:id/makeup',...staff,(req,res)=>{
    const s=sectionFor(req.user,req.params.id,true)
    const {userId,lessonId,deadline}=req.body
    check(enrolled(s.id,userId) && db.prepare('SELECT 1 FROM course_lessons WHERE section_id=? AND id=?').get(s.id,lessonId))
    check(Number.isSafeInteger(deadline) && deadline>now(),'请选择未来的补交截止时间',400)
    transaction(()=>{
      check(db.prepare('DELETE FROM lesson_exemptions WHERE user_id=? AND lesson_id=?').run(userId,lessonId).changes,'该任务无需补交',409)
      db.prepare('INSERT OR REPLACE INTO assignment_deadline_overrides VALUES(?,?,?,?,?)').run(lessonId,userId,deadline,req.user.id,now())
      audit(req.user.id,'sections.makeup',userId,{sectionId:s.id,lessonId,deadline})
    })
    res.json({ok:true})
  })
  router.post('/sections/:id/copy',...staff,(req,res)=>{
    const s=sectionFor(req.user,req.params.id)
    const row=db.prepare('SELECT * FROM course_lessons WHERE section_id=? AND id=?').get(s.id,Number(req.body.lessonId))
    check(row,'课次不存在',404)
    const {targets,publish}=req.body
    check(Array.isArray(targets) && targets.length && new Set(targets.map(t=>Number(t.id))).size===targets.length,'请选择目标班级',400)
    const created=[]
    try {
      transaction(()=>{
        if (req.body.publishSource) {
          check(!s.archived && publish)
          db.prepare('UPDATE course_lessons SET published=1,updated_at=? WHERE id=?').run(now(),row.id)
        }
        for (const target of targets) {
          const dest=sectionFor(req.user,target.id,true)
          check(dest.id!==s.id,'请选择其他班级',400)
          check(target.deadline==null || Number.isSafeInteger(target.deadline),'无效截止时间',400)
          const id=Number(db.prepare(`INSERT INTO course_lessons(section_id,position,title,lesson_date,description,assignment_instructions,
            courseware_path,assignment_path,deadline_at,published,max_bytes,max_files,ignored_names,late_hours,created_at,updated_at)
            VALUES(?,?,?,?,?,?,'','',?,?,?,?,?,?,?,?)`).run(dest.id,row.position,row.title,row.lesson_date,row.description,row.assignment_instructions,
              target.deadline,Number(!!publish),row.max_bytes,row.max_files,row.ignored_names,row.late_hours,now(),now()).lastInsertRowid)
          setLessonPaths(dest.id,id)
          for (const item of db.prepare('SELECT * FROM lesson_materials WHERE lesson_id=? ORDER BY id').all(row.id)) {
            const name=randomUUID()
            fs.copyFileSync(path.join(materialDir,item.stored_name),path.join(materialDir,name))
            created.push(path.join(materialDir,name))
            db.prepare('INSERT INTO lesson_materials(lesson_id,filename,stored_name,size,created_by,created_at) VALUES(?,?,?,?,?,?)').run(id,item.filename,name,item.size,req.user.id,now())
          }
          audit(req.user.id,'sections.copied',null,{sectionId:dest.id,lessonId:id,source:row.id})
        }
      })
    } catch (e) { for (const file of created) fs.rmSync(file,{force:true}); throw e }
    res.json({ok:true})
  })
  return router
}
export function setLessonPaths(sectionId,id) {
  const root='course/'+sectionId+'/'+id
  db.prepare('UPDATE course_lessons SET courseware_path=?,assignment_path=? WHERE id=?').run(root+'/materials',root+'/homework',id)
}
