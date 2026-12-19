import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('../',import.meta.url))
const fixture=fs.mkdtempSync(path.join(root,'section-test-'))
process.env.DOTENV_CONFIG_PATH=path.join(fixture,'empty.env')
process.env.DATA_DIR=fixture
process.env.HOST='127.0.0.1'
process.env.PORT='0'
process.env.ADMIN_USERNAME='admin'
process.env.ADMIN_PASSWORD=randomUUID()
process.env.PUBLIC_ORIGIN=''
process.env.WECOM_WEBHOOK_URL=''
const {config}=await import('../server/config.js')
assert.equal(config.dataDir,fixture)
assert.equal(config.demo,false)
const {server}=await import('../server/index.js')
if (!server.listening) await once(server,'listening')
const {db}=await import('../server/db.js')
const url='http://127.0.0.1:'+server.address().port+'/lab-api/'
after(async()=>{
  server.closeAllConnections()
  await new Promise(done=>server.close(done))
  db.close()
  if (path.dirname(fixture)===path.resolve(root) && path.basename(fixture).startsWith('section-test-')) fs.rmSync(fixture,{recursive:true,force:true,maxRetries:4})
})
test('Formal startup creates only an administrator and supports section setup without demo routes',async()=>{
  const mode = await fetch(url+'mode')
  assert.equal(mode.headers.get('x-ailab-demo-instance'),null)
  const details = await mode.json()
  assert.equal(details.demo,false)
  assert.ok(!('sampleAdmin' in details))
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,1)
  const login=await fetch(url+'auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:process.env.ADMIN_PASSWORD})})
  assert.equal(login.status,200)
  const cookie=login.headers.get('set-cookie').split(';')[0]
  assert.ok(cookie.startsWith('vibe_session='))
  async function request(endpoint,body,status=200) {
    const response=await fetch(url+endpoint,{method:body?'POST':'GET',headers:{cookie,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
    const result=await response.json()
    assert.equal(response.status,status,result.error)
    return result
  }
  assert.deepEqual((await request('sections')).sections,[])
  await request('local/audit',null,404)
  const staff=await request('sections/teachers',{username:'lecturer01',displayName:'测试教师',password:randomUUID()})
  const group=await request('sections',{name:'实验班',term:'2027秋季',staff:[staff.id]})
  const {lesson}=await request('admin/course/lessons?sectionId='+group.id,{title:'课堂练习',published:true},201)
  assert.ok(lesson.assignmentPath.startsWith('course/'+group.id+'/'))
  assert.equal((await request('sections')).sections[0].staff[0].id,staff.id)
  const second=await request('sections',{name:'晚班',term:'2027秋季',staff:[]})
  const job=await request('admin/course/lessons/'+lesson.id+'/export-snapshots',{scheduledAt:Date.now()+600000},202)
  await request('admin/course/exports/'+job.jobId+'?sectionId='+second.id,null,403)
  await request('sections/'+group.id+'/archive',{archived:true})
  await request('sections/'+group.id+'/archive',{archived:false})
  assert.equal((await request('admin/course/exports/'+job.jobId+'?sectionId='+group.id)).status,'cancelled')
})

test('Formal administrators share operations but only the unique owner manages accounts',async()=>{
  async function send(route,cookie='',body,status=200) {
    const r=await fetch(url+route,{method:body?'POST':'GET',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)})
    const data=await r.json()
    assert.equal(r.status,status,data.error)
    return {...data,cookie:r.headers.get('set-cookie')?.split(';')[0]}
  }
  const owner=await send('auth/login','',{username:'admin',password:process.env.ADMIN_PASSWORD})
  assert.equal(owner.user.isSuperAdmin,true)
  const account={username:'coadmin',displayName:'共同管理',password:randomUUID()}
  const path='admin/administrators'
  await send(path,owner.cookie,account,201)
  const ordinary=await send('auth/login','',account)
  await send('auth/change-password',ordinary.cookie,{newPassword:randomUUID()})
  await send('admin/runtime-settings',ordinary.cookie)
  await send('sections/accounts',ordinary.cookie)
  await send(path,ordinary.cookie,undefined,403)
  const list=await send(path,owner.cookie)
  assert.equal(list.accounts.filter(a=>a.isSuperAdmin).length,1)
  assert.ok(!JSON.stringify(list.accounts).includes('password_hash'))
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_logs').all()).includes(account.password))
  assert.throws(()=>db.exec("UPDATE users SET is_super_admin=1 WHERE username='coadmin'"))
  assert.throws(()=>db.exec('UPDATE users SET disabled=1 WHERE is_super_admin=1'))
  assert.throws(()=>db.exec('DELETE FROM users WHERE is_super_admin=1'))
  const {ensureAdmin}=await import('../server/db.js')
  await ensureAdmin()
  assert.equal(db.prepare("SELECT count(*) n FROM users WHERE role='admin'").get().n,2)
})
