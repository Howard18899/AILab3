import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { createHash,randomUUID } from 'node:crypto'
import { db,now,updateCourseSettings,findUserById,audit } from './db.js'
import { config } from './config.js'
import { hashPassword } from './security.js'
import { check,enroll,sectionFor } from './sections.js'
import { localPath,localCopy } from './local-workspace.js'
import { materialDir,submissionDir,safeName,workspacePath,streamUpload } from './course.js'
import { createZip,filesUnder } from './zip.js'
import { transaction,removeMember,withTeamLock } from './teams.js'

const day=86400000
function put(file,text) {
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,text)
}
// Store the original account ID once. A disabled, reset or deleted sample
// administrator must never be replaced or restored on the next launch.
export function sampleAdminUsername() {
  if (!config.demo || config.blankDemo) return null
  return db.prepare(`SELECT u.username FROM users u JOIN platform_settings s
    ON s.key='SAMPLE_REGULAR_ADMIN_ID' AND u.id=CAST(s.value AS INTEGER)
    WHERE u.role='admin' AND u.is_super_admin=0 AND u.disabled=0 AND u.must_change_password=0`)
    .get()?.username ?? null
}

async function ensureSampleAdmin() {
  const exists = db.prepare("SELECT 1 FROM platform_settings WHERE key='SAMPLE_REGULAR_ADMIN_ID'")
  if (exists.get()) return
  const hash = await hashPassword(config.adminPassword)
  transaction(() => {
    if (exists.get()) return
    const occupied = db.prepare('SELECT 1 FROM users WHERE username=?')
    let name = 'demo_admin'
    for (let n=2; occupied.get(name); n++) name = 'demo_admin' + n
    const created = now()
    const {lastInsertRowid} = db.prepare(`INSERT INTO users
      (username,display_name,role,password_hash,must_change_password,is_super_admin,created_at)
      VALUES (?, '教学管理员', 'admin', ?, 0, 0, ?)`).run(name, hash, created)
    db.prepare("INSERT INTO platform_settings(key,value,updated_at) VALUES ('SAMPLE_REGULAR_ADMIN_ID',?,?)")
      .run(String(lastInsertRowid), created)
  })
}

export async function initializeDemo() {
  check(config.demo)
  db.exec('CREATE TABLE IF NOT EXISTS demo_usage(user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,weekly INTEGER NOT NULL,used INTEGER NOT NULL)')
  const ready = db.prepare("SELECT key FROM platform_settings WHERE key IN ('SAMPLE_READY','BLANK_DEMO_READY') AND value='1'").all()
  if (ready.length) {
    check(ready.length === 1 && ready[0].key === config.demoMarker, '演示数据与运行模式不匹配')
    if (!config.blankDemo) await ensureSampleAdmin()
    return
  }
  const markReady = db.prepare("INSERT INTO platform_settings(key,value,updated_at) VALUES(?,'1',?)")
  if (config.blankDemo) {
    markReady.run(config.demoMarker, now())
    return
  }
  const hash=await hashPassword(config.adminPassword)
  const base=now()
  updateCourseSettings({COURSE_NAME:'Vibe Coding · 智能编程实践',COURSE_LATE_ENABLED:'1',COURSE_LATE_HOURS:'24'})
  transaction(()=>{
    const account=(username,name,role)=>Number(db.prepare(`INSERT INTO users
      (username,display_name,role,password_hash,must_change_password,teamwork_enabled,created_at)
      VALUES(?,?,?,?,0,?,?)`).run(username,name,role,hash,Number(role==='student'),base-60*day).lastInsertRowid)
    const teachers=['林知远','陈嘉禾','谢清和'].map((n,i)=>account('teacher0'+(i+1),n,'teacher'))
    const titles=['初识智能编程','用 HTML 搭建个人主页','响应式布局','交互式任务清单','数据可视化']
    const briefs=['记录一个由需求到代码的完整过程。','制作一张个人名片，说明网页结构。','用网格布局适配手机和桌面设备。','实现任务新增、完成、筛选和本地保存。','将一周的学习记录绘制成可交互的图表。']
    for (let group=0;group<2;group++) {
      const sid=Number(db.prepare(`INSERT INTO sections(name,term,schedule,location,description,announcement,late_hours)
        VALUES(?,?,?,?,?,?,?)`).run(group?'周三班':'周一班',new Date(base).getFullYear()+(new Date(base).getMonth()<7?'春季':'秋季'),group?'周三 14:00–15:50':'周一 09:00–10:50',group?'理科楼 302':'理科楼 201',
          '通过小型 Web 项目练习编程、调试与协作。',group?'本周请携带电脑，课前下载数据样例。':'本周课堂将展示小组作品，请提前测试页面。',group?48:24).lastInsertRowid)
      for (const tid of [teachers[group],teachers[2]]) db.prepare('INSERT INTO section_staff VALUES(?,?)').run(sid,tid)
      const students=Array.from({length:30},(_,i)=>{
        const n=i+group*30
        const name='周李张王赵林沈唐韩徐'[n%10]+['子涵','思远','一诺','小满','文博','安然'][Math.floor(n/10)]
        const uid=account('student'+String(n+1).padStart(2,'0'),name,'student')
        enroll(sid,uid)
        db.prepare('INSERT INTO demo_usage VALUES (?,?,?)').run(uid,500,76+(n*31)%387)
        db.prepare('UPDATE enrollments SET joined_at=? WHERE user_id=?').run(base-55*day,uid)
        return uid
      })
      for (let i=0;i<3;i++) {
        const team=Number(db.prepare('INSERT INTO teams(name,description,project_name,section_id,created_at) VALUES(?,?,?,?,?)')
          .run(['像素研究所','星图计划','青柠实验室','纸飞机','云上工坊','春日来信'][3*group+i],'探索校园生活中的数字工具',['校园地图','阅读手记','自习室预约'][i],sid,base-21*day).lastInsertRowid)
        for (let j=0;j<5;j++) db.prepare('INSERT INTO team_members(team_id,user_id,role,joined_at) VALUES(?,?,?,?)')
          .run(team,students[i*5+j],j?'member':'captain',base-20*day)
        put(path.join(config.dataDir,'demo-teams',String(team),'README.md'),'# 团队项目 '+team+'\n这是团队共享目录，可在团队协作页面上传项目文件。')
      }
      for (let i=0;i<5;i++) {
        const deadline=base+((i-3)*7+2+group*2)*day
        const created=Math.min(base-day,deadline-7*day)
        const id=Number(db.prepare(`INSERT INTO course_lessons(section_id,position,title,lesson_date,description,assignment_instructions,
          courseware_path,assignment_path,deadline_at,published,created_at,updated_at) VALUES(?,?,?,?,?,?,'','',?,1,?,?)`)
          .run(sid,i+1,titles[i],new Date(created).toISOString().slice(0,10),briefs[i],'请提交可运行的网页和简短的实现说明。'+briefs[i],deadline,created,created).lastInsertRowid)
        const root='course/'+sid+'/'+id
        db.prepare('UPDATE course_lessons SET courseware_path=?,assignment_path=? WHERE id=?').run(root+'/materials',root+'/homework',id)
        const source='sample-'+id+'.md'
        put(path.join(materialDir,source),'# '+titles[i]+'\n\n'+briefs[i]+'\n\n## 实践步骤\n1. 写下预期效果。\n2. 创建 index.html 并在浏览器调试。\n3. 记录修改过程，提交作品。')
        db.prepare('INSERT INTO lesson_materials(lesson_id,filename,stored_name,size,created_by,created_at) VALUES(?,?,?,?,?,?)')
          .run(id,'第'+(i+1)+'课-练习指南.md',source,fs.statSync(path.join(materialDir,source)).size,teachers[group],created)
        for (let j=0;j<30;j++) {
          const uid=students[j]
          const relative=root+'/homework'
          const html='<!doctype html><meta charset="utf-8"><h1>'+titles[i]+'</h1><p>'+findUserById(uid).display_name+' 的练习</p>'
          put(localPath(uid,relative+'/index.html'),html)
          if (j>=[29,28,26,18,6][i]-group*3) continue
          const stored='sample-'+id+'-'+uid
          put(path.join(submissionDir,stored,'index.html'),html)
          const late=i===2 && j===1
          const time=Math.min(base-3600000*(j+1),deadline+(late?2:-12)*3600000)
          db.prepare(`INSERT INTO assignment_submissions(lesson_id,user_id,version,source_path,standard_path,stored_name,original_name,
            size,file_count,late,admin_note,created_at) VALUES(?,?,1,?,1,?,'homework',?,1,?,?,?)`)
            .run(id,uid,relative,stored,Buffer.byteLength(html),Number(late),i<3 || j%3===0?'结构清晰，建议补充不同屏幕宽度下的测试。':'',time)
        }
        if (i===3) for (const uid of students.slice(28)) db.prepare(`INSERT INTO assignment_extension_requests
          (lesson_id,user_id,requested_hours,base_deadline_at,requested_deadline_at,reason,status,created_at)
          VALUES(?,?,24,?,?,'需要多一天完成移动端适配和测试。','pending',?)`).run(id,uid,deadline,deadline+day,base-3600000)
      }
      const assignment=Number(db.prepare(`INSERT INTO team_assignments(title,instructions,published,all_teams,deadline_at,created_at,updated_at,section_id)
        VALUES('校园生活工具原型','小组协作完成一个可交互的网页原型，由队长提交。',1,0,?,?,?,?)`).run(base+10*day,base-day,base-day,sid).lastInsertRowid)
      db.prepare('INSERT INTO team_assignment_targets(assignment_id,team_id) SELECT ?,id FROM teams WHERE section_id=?').run(assignment,sid)
    }
    markReady.run(config.demoMarker, base)
  })
  await ensureSampleAdmin()
}

function teamDir(teamId) { return path.join(config.dataDir,'demo-teams',String(Number(teamId))) }
export async function demoGit(teamId,user,action,input={}) {
  check(config.demo)
  const dir=teamDir(teamId)
  fs.mkdirSync(dir,{recursive:true})
  if (action==='distribute-materials') {
    const target='team/'+teamId+'/'+input.assignmentId
    localCopy(user.id,target,input.materials.map(m=>({filename:m.filename,path:path.join(config.dataDir,'team-assignments',m.stored_name)})))
    return {path:target}
  }
  const files=filesUnder(dir)
  const hash=createHash('sha1')
  let size=0
  for (const file of files) {
    const bytes=fs.readFileSync(file.path)
    hash.update(file.name).update(bytes)
    size+=bytes.length
  }
  const commit=hash.digest('hex')
  if (action==='export-submission') {
    check(input.commit===commit && files.length,'请先上传团队文件并重新检查',409)
    const folder=path.join(config.dataDir,'teamwork','checkouts',String(teamId),'admin')
    fs.mkdirSync(folder,{recursive:true})
    await createZip(path.join(folder,input.exportName),files)
  }
  if (action==='submission-info') check(files.length,'请先上传团队文件',409)
  check(['status','remote','remote-summary','submission-info','export-submission'].includes(action),'演示使用本地共享目录',409)
  return {ready:true,commit,head:commit,token:commit,fileCount:files.length,size,files:files.map(f=>f.name),changes:[],message:'本地共享文件快照'}
}
export function demoRouter({auth,readyStudent,adminOnly}) {
  const router=express.Router()
  const student=[auth,readyStudent]
  router.get('/local/usage',...student,(req,res)=>{
    res.json(db.prepare('SELECT weekly,used FROM demo_usage WHERE user_id=?').get(req.user.id) || {weekly:500,used:0})
  })
  router.get('/local/students/:id/usage',auth,adminOnly,(req,res)=>{
    res.json(db.prepare('SELECT weekly,used FROM demo_usage WHERE user_id=?').get(Number(req.params.id)) || {weekly:500,used:0})
  })
  router.get('/local/files',...student,(req,res)=>{
    const target=localPath(req.user.id,workspacePath(req.query.path))
    check(fs.statSync(target,{throwIfNoEntry:false})?.isFile(),'文件不存在',404)
    res.download(target)
  })
  router.post('/local/files',...student,async(req,res)=>{
    const sid=sectionFor(req.user,req.query.sectionId,true).id
    const lesson=db.prepare('SELECT * FROM course_lessons WHERE section_id=? AND id=? AND published=1').get(sid,Number(req.query.lessonId))
    check(lesson)
    const target=localPath(req.user.id,lesson.assignment_path+'/'+safeName(req.query.name))
    fs.mkdirSync(path.dirname(target),{recursive:true})
    const temp=target+'.'+randomUUID()
    await streamUpload(req,temp,lesson.max_bytes)
    fs.renameSync(temp,target)
    res.json({ok:true})
  })
  router.get('/local/team/:id',auth,(req,res)=>{
    const group=sectionFor(req.user,req.query.sectionId)
    const id=Number(req.params.id)
    check(db.prepare('SELECT 1 FROM teams WHERE id=? AND section_id=?').get(id,group.id))
    if (req.user.role==='student') check(req.user.teamwork_enabled && db.prepare('SELECT 1 FROM team_members WHERE team_id=? AND user_id=?').get(id,req.user.id))
    const name=safeName(req.query.name)
    localPath(req.user.id,name)
    res.download(path.join(teamDir(id),name))
  })
  router.post('/local/team',...student,async(req,res)=>withTeamLock(async()=>{
    check(req.user.teamwork_enabled)
    const sid=sectionFor(req.user,req.query.sectionId,true).id
    const team=db.prepare('SELECT t.id FROM teams t JOIN team_members m ON m.team_id=t.id WHERE t.section_id=? AND m.user_id=? AND t.archived=0').get(sid,req.user.id)
    check(team)
    const dir=teamDir(team.id)
    fs.mkdirSync(dir,{recursive:true})
    const name=safeName(req.query.name)
    localPath(req.user.id,name)
    const tmp=path.join(dir,randomUUID())
    await streamUpload(req,tmp,52428800)
    fs.renameSync(tmp,path.join(dir,name))
    res.json({ok:true})
  }))
  router.patch('/local/students/:id',auth,adminOnly,(req,res)=>{
    const uid=Number(req.params.id)
    check(findUserById(uid)?.role==='student')
    const name=String(req.body.displayName || '').trim().slice(0,50)
    check(name,'请填写姓名',400)
    if (req.body.weekly!=null) {
      check(Number.isSafeInteger(req.body.weekly) && req.body.weekly>=0,'请填写有效周额度',400)
      db.prepare('INSERT INTO demo_usage VALUES(?,?,0) ON CONFLICT(user_id) DO UPDATE SET weekly=excluded.weekly').run(uid,req.body.weekly)
    }
    db.prepare('UPDATE users SET display_name=?,disabled=? WHERE id=?').run(name,Number(!!req.body.disabled),uid)
    if (req.body.disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(uid)
    audit(req.user.id,'demo.student_updated',uid)
    res.json({ok:true})
  })
  router.delete('/local/students/:id',auth,adminOnly,async(req,res)=>{
    const uid=Number(req.params.id)
    check(findUserById(uid)?.role==='student')
    await withTeamLock(()=>transaction(()=>{
      removeMember(uid,true)
      db.prepare("DELETE FROM users WHERE role='student' AND id=?").run(uid)
      audit(req.user.id,'demo.student_removed',null,{uid})
    }))
    fs.rmSync(localPath(uid),{recursive:true,force:true})
    res.json({ok:true})
  })
  router.get('/local/audit',auth,adminOnly,(_req,res)=>res.json({logs:db.prepare(`SELECT a.action,a.created_at,u.display_name,a.details
    FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 80`).all()}))
  return router
}
