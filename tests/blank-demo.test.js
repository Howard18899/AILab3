import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const root = fileURLToPath(new URL('../', import.meta.url))

// Use the actual launcher in a disposable project. Never start or reset a user's demo.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root, 'section-test-'))
  t.after(() => {
    if (path.dirname(dir) === path.resolve(root) && path.basename(dir).startsWith('section-test-'))
      fs.rmSync(dir, { recursive:true, force:true, maxRetries:5 })
  })
  fs.cpSync(path.join(root,'server'), path.join(dir,'server'), {recursive:true})
  fs.mkdirSync(path.join(dir,'scripts'))
  fs.copyFileSync(path.join(root,'scripts/demo.mjs'), path.join(dir,'scripts/demo.mjs'))
  fs.mkdirSync(path.join(dir,'dist'))
  fs.writeFileSync(path.join(dir,'dist/index.html'), '<html></html>')
  fs.writeFileSync(path.join(dir,'run.mjs'), [
    "import { config } from './server/config.js'",
    "if (config.port !== (config.blankDemo ? 6769 : 6768)) throw Error('wrong port')",
    "config.port = 0",
    "await import('./scripts/demo.mjs')",
    "const { server } = await import('./server/index.js')",
    "const { db } = await import('./server/db.js')",
    "process.on('disconnect', () => { server.closeAllConnections(); server.close(() => db.close()) })",
    "process.send(server.address().port)"
  ].join('\n'))
  return dir
}

async function withDemo(dir, flags, callback) {
  const child = fork(path.join(dir,'run.mjs'), ['--demo', ...flags], {
    cwd:dir, silent:true, execArgv:[], windowsHide:true,
    env:{ ...process.env, ADMIN_PASSWORD:'ignored-env-password', DATA_DIR:path.join(dir,'data') }
  })
  let diagnostic = ''
  child.stderr.on('data', b => { diagnostic += b })
  child.stdout.resume()
  const exited = once(child,'exit')
  try {
    const [port] = await Promise.race([
      once(child,'message', { signal:AbortSignal.timeout(15000) }),
      exited.then(() => { throw new Error(diagnostic || 'demo exited before listening') })
    ])
    const origin = 'http://127.0.0.1:'+port
    async function request(cookie, route, body, status, method) {
      const binary = Buffer.isBuffer(body)
      const res = await fetch(origin+'/lab-api/'+route, {
        method:method || (body === undefined ? 'GET' : 'POST'),
        headers:{cookie,origin,'Content-Type':binary ? 'application/octet-stream' : 'application/json'},
        body:binary ? body : JSON.stringify(body), signal:AbortSignal.timeout(10000)
      })
      assert.ok(status ? res.status === status : res.ok, route+' returned '+res.status)
      if (res.ok && route === 'auth/login') {
        await res.arrayBuffer()
        const session = res.headers.get('set-cookie').split(';')[0]
        assert.ok(session.startsWith(flags.includes('--blank') ? 'ailab_blank_session=' : 'ailab_demo_session='))
        return (...args) => request(session,...args)
      }
      if (route === 'admin/users/batch') return JSON.parse((await res.text()).trim().split('\n').at(-1))
      return res.json()
    }
    const api = (...args) => request('',...args)
    await callback(api, (username,password) => api('auth/login',{username,password}), origin)
  } finally {
    if (child.connected) child.disconnect()
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => child.kill(), 3000)
      try { await exited } finally { clearTimeout(kill) }
    }
  }
}

function readDb(folder, callback) {
  const db = new DatabaseSync(path.join(folder,'platform.sqlite'), {readOnly:true})
  try { callback(db) } finally { db.close() }
}
function assertEmpty(folder) {
  readDb(folder, db => {
    assert.deepEqual(db.prepare('SELECT role FROM users').all().map(r=>r.role), ['admin'])
    for (const table of ['sections','enrollments','course_lessons','lesson_materials','assignment_submissions',
      'teams','team_assignments','demo_usage','audit_logs','feedback','feedback_replies']) {
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n, 0, table)
    }
  })
}

test('Blank demo starts with only admin, preserves manual classes and submissions, and resets separately', async t => {
  const dir = fixture(t)
  const blank = path.join(dir,'blank-demo-data')
  const initialPassword = () => fs.readFileSync(path.join(blank,'bootstrap-admin.txt'),'utf8').match(/密码: (\S+)/)[1]
  let first
  await withDemo(dir, ['--blank'], async (api,login) => {
    assert.deepEqual(await api('mode'), {demo:true,blankDemo:true,initialSetup:true})
    assertEmpty(blank)
    assert.ok(!fs.existsSync(path.join(dir,'demo-data')))
    first = initialPassword()
    await api('auth/login',{username:'admin',password:'Demo2027!'},401)
    const admin = await login('admin',first)
    await admin('sections',undefined,403)
    await admin('auth/change-password',{newPassword:first},400)
    await admin('auth/change-password',{newPassword:'changed-admin'})
    assert.equal((await api('mode')).initialSetup,false)
    assert.deepEqual((await admin('sections/accounts')).users,[])
    const teacher = await admin('sections/teachers',{username:'teacher1',displayName:'任课教师',password:'temp-teacher'})
    const {id} = await admin('sections',{name:'周二班',term:'2027春季',staff:[teacher.id]})
    const result = await admin('admin/users/batch',{sectionId:id,users:[{username:'student1',displayName:'同学',password:'temp-student'}]})
    assert.equal(result.type,'complete')
    const staff = await login('teacher1','temp-teacher')
    await staff('auth/change-password',{newPassword:'changed-teacher'})
    const {lesson} = await staff('admin/course/lessons?sectionId='+id,{title:'初次作业',published:true,assignmentInstructions:'提交文件'})
    const student = await login('student1','temp-student')
    await student('feedback',{content:'尚未完成首登'},403)
    await student('auth/change-password',{newPassword:'changed-student'})
    const feedback = await student('feedback',{content:'空白演示匿名反馈',anonymous:true},201)
    await admin('admin/feedback/'+feedback.id,{version:0,status:'processing',reply:'已记录'},200,'PATCH')
    assert.equal((await student('local/usage')).used,0)
    await student('local/files?sectionId='+id+'&lessonId='+lesson.id+'&name=report.txt',Buffer.from('student answer'))
    const {submission} = await student('course/lessons/'+lesson.id+'/submit',{})
    assert.equal(submission.version,1)
    await staff('admin/course/submissions/'+submission.id+'/note',{adminNote:'已阅'},200,'PATCH')
  })
  await withDemo(dir, [], async (api,login) => {
    assert.equal((await api('mode')).blankDemo,false)
    const admin = await login('admin','Demo2027!')
    assert.equal((await admin('admin/feedback')).total,0)
    assert.deepEqual((await admin('sections')).sections.map(s=>s.count),[30,30])
  })
  await withDemo(dir, ['--blank'], async (api,login) => {
    assert.equal((await api('mode')).initialSetup,false)
    const student = await login('student1','changed-student')
    const progress = (await student('feedback/mine')).items
    assert.equal(progress.length,1)
    assert.equal(progress[0].replies[0].content,'已记录')
    assert.equal(progress[0].status,'processing')
    assert.equal(progress[0].anonymous,true)
    const {sections} = await student('sections')
    assert.deepEqual(sections.map(s=>s.name),['周二班'])
    const {lessons} = await student('course?sectionId='+sections[0].id)
    assert.equal(lessons[0].submissions[0].adminNote,'已阅')
  })
  await withDemo(dir, ['--blank','--reset'], async (api,login) => {
    assertEmpty(blank)
    assert.ok(first !== initialPassword())
    assert.equal((await api('mode')).initialSetup,true)
    await login('admin',initialPassword())
    await api('auth/login',{username:'student1',password:'changed-student'},401)
  })
  const backups = path.join(dir,'blank-demo-backups')
  const folders = fs.readdirSync(backups)
  assert.equal(folders.length,1)
  const backup = path.join(backups,folders[0])
  readDb(backup, db => {
    assert.equal(db.prepare('SELECT admin_note FROM assignment_submissions').get().admin_note,'已阅')
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  })
  const report = fs.readdirSync(path.join(backup,'workspaces'),{recursive:true}).find(name=>name.endsWith('report.txt'))
  assert.equal(fs.readFileSync(path.join(backup,'workspaces',report),'utf8'),'student answer')
  readDb(path.join(dir,'demo-data'),db=>assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,65))
  assert.ok(!fs.existsSync(path.join(dir,'data')))
  assert.ok(!fs.existsSync(path.join(dir,'demo-backups')))
})

test('Both demo launchers protect administrator accounts and reset only their own admins', async t => {
  const dir = fixture(t)
  const pathAdmins = 'admin/administrators'
  const boot = () => fs.readFileSync(path.join(dir,'blank-demo-data','bootstrap-admin.txt'),'utf8').match(/密码: (\S+)/)[1]
  for (const blank of [false,true]) {
    await withDemo(dir, blank ? ['--blank'] : [], async (api, login) => {
      const root = await login('admin',blank ? boot() : 'Demo2027!')
      if (blank) {
        await root(pathAdmins,undefined,403)
        await root('auth/change-password',{newPassword:'owner-password'})
      }
      const [owner] = (await root(pathAdmins)).accounts
      assert.equal(owner.isSuperAdmin,true)
      const fields = {username:'Second',displayName:'副管理员',password:'temporary123',isSuperAdmin:true,role:'teacher'}
      const {id} = await root(pathAdmins,fields,201)
      await root(pathAdmins,{...fields,username:'SECOND'},409)
      await root(pathAdmins,{...fields,username:'admin'},409)
      await root(pathAdmins,{...fields,username:'another',password:'short'},400)
      const base = pathAdmins+'/'+id
      const second = await login('second',fields.password)
      await second('sections',undefined,403)
      await second('auth/change-password',{newPassword:fields.password},400)
      const {user} = await second('auth/change-password',{newPassword:'second-new-123'})
      assert.equal(user.isSuperAdmin,false)
      assert.equal(user.role,'admin')
      assert.equal((await second('sections')).sections.length,blank ? 0 : 2)
      const teacher = await second('sections/teachers',{username:'newteacher',displayName:'任课教师',password:'staff-pass'})
      await second('sections',{name:'验证班',term:'2027秋',staff:[teacher.id]})
      const staff = await login('newteacher','staff-pass')
      await staff('auth/change-password',{newPassword:'new-staff-pass'})
      await staff(pathAdmins,undefined,403)
      if (!blank) await (await login('student01','Demo2027!'))(pathAdmins,undefined,403)
      await second(pathAdmins,undefined,403)
      await second(pathAdmins,{...fields,username:'third'},403)
      await second('sections/teachers',{id:owner.id,displayName:'x',disabled:true},404)
      await second('admin/users/'+owner.id+'/reset-password',{password:'temp-weak'},404)
      for (const [suffix,body,method] of [['',{disabled:true},'PATCH'],['/reset-password',{password:'try-reset'},'POST'],['',{confirm:'admin'},'DELETE']]) {
        await second(base+suffix,body,403,method)
        await root(pathAdmins+'/'+owner.id+suffix,body,403,method)
        await root(pathAdmins+'/'+teacher.id+suffix,body,404,method)
      }
      assert.equal((await root(pathAdmins)).accounts.length,blank ? 2 : 3)
      await root(base,{disabled:true},200,'PATCH')
      await second('auth/me',undefined,401)
      await api('auth/login',{username:'second',password:'second-new-123'},401)
      await root(base,{disabled:false},200,'PATCH')
      const resumed = await login('second','second-new-123')
      await root(base+'/reset-password',{password:'reset-temp'})
      await resumed('auth/me',undefined,401)
      const reset = await login('second','reset-temp')
      await reset('sections',undefined,403)
      await root(base,{confirm:'wrong'},400,'DELETE')
      await root(base,{confirm:'second'},200,'DELETE')
      await reset('auth/me',undefined,401)
      await root(pathAdmins,{...fields,username:'retained'},201)
    })
  }
  await withDemo(dir,['--reset'],async (_,login) => {
    const root = await login('admin','Demo2027!')
    assert.equal((await root(pathAdmins)).accounts.length,2)
    const regular = await login('demo_admin','Demo2027!')
    assert.equal((await regular('auth/me')).user.isSuperAdmin,false)
  })
  await withDemo(dir,['--blank'],async (_,login) => {
    const root = await login('admin','owner-password')
    assert.equal((await root(pathAdmins)).accounts.length,2)
  })
  await withDemo(dir,['--blank','--reset'],async (_,login) => {
    const root = await login('admin',boot())
    await root('auth/change-password',{newPassword:'owner-reset'})
    assert.equal((await root(pathAdmins)).accounts.length,1)
  })
})

test('Sample admin can respond but cannot manage accounts. Old demos upgrade once without overwriting accounts', async t => {
  const dir = fixture(t)
  const password = 'Demo2027!'
  let instance, ticket
  await withDemo(dir, [], async (api, login, origin) => {
    const mode = await fetch(origin+'/lab-api/mode')
    instance = mode.headers.get('x-ailab-demo-instance')
    assert.ok(instance)
    assert.equal((await mode.json()).sampleAdmin,'demo_admin')
    assert.equal((await fetch(origin+'/')).headers.get('cache-control'),'no-store')
    const admin = await login('demo_admin',password)
    const me = (await admin('auth/me')).user
    assert.equal(me.role,'admin')
    assert.equal(me.isSuperAdmin,false)
    assert.equal(me.mustChangePassword,false)
    await admin('admin/administrators',undefined,403)
    const student = await login('student01',password)
    ticket = await student('feedback',{content:'请补充实验示例',anonymous:true},201)
    const item = (await admin('admin/feedback')).items[0]
    assert.equal(item.id,ticket.id)
    assert.equal(item.username,null)
    await admin('admin/feedback/'+ticket.id,{status:'resolved',version:0,reply:'已提供示例'},200,'PATCH')
  })
  // Simulate an existing installation whose preferred name was already in use.
  const db = new DatabaseSync(path.join(dir,'demo-data','platform.sqlite'))
  try {
    db.exec("DELETE FROM platform_settings WHERE key='SAMPLE_REGULAR_ADMIN_ID'; UPDATE users SET disabled=1 WHERE username='demo_admin'")
  } finally { db.close() }
  await withDemo(dir, [], async (api,login,origin) => {
    assert.equal((await fetch(origin+'/lab-api/mode')).headers.get('x-ailab-demo-instance'),instance)
    assert.equal((await api('mode')).sampleAdmin,'demo_admin2')
    await api('auth/login',{username:'demo_admin',password},401)
    const student = await login('student01',password)
    const progress = (await student('feedback/mine')).items[0]
    assert.equal(progress.id,ticket.id)
    assert.equal(progress.replies[0].content,'已提供示例')
    const admin = await login('demo_admin2',password)
    assert.deepEqual((await admin('sections')).sections.map(s=>s.count),[30,30])
    await admin('auth/change-password',{newPassword:'Changed-123!'})
  })
  await withDemo(dir, [], async (api,login) => {
    await api('auth/login',{username:'demo_admin2',password},401)
    const regular = await login('demo_admin2','Changed-123!')
    const owner = await login('admin',password)
    const {user} = await regular('auth/me')
    await owner('admin/administrators/'+user.id,{confirm:'demo_admin2'},200,'DELETE')
  })
  await withDemo(dir, [], async (api,login) => {
    assert.equal((await api('mode')).sampleAdmin,null)
    const owner = await login('admin',password)
    assert.equal((await owner('admin/administrators')).accounts.length,2)
  })
})

test('Blank reset refuses another mode’s data before moving files', async t => {
  const dir = fixture(t)
  const folder = path.join(dir,'blank-demo-data')
  fs.mkdirSync(folder)
  const db = new DatabaseSync(path.join(folder,'platform.sqlite'))
  db.exec("CREATE TABLE platform_settings(key,value); INSERT INTO platform_settings VALUES('SAMPLE_READY','1')")
  db.close()
  await assert.rejects(withDemo(dir,['--blank','--reset'],()=>assert.fail('should not start')), /不属于空白演示/)
  assert.ok(!fs.existsSync(path.join(dir,'blank-demo-backups')))
  readDb(folder, db=>assert.equal(db.prepare('SELECT key FROM platform_settings').get().key,'SAMPLE_READY'))
})
