import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'

const root=fileURLToPath(new URL('../',import.meta.url))
process.chdir(root)
process.umask(0o077)
const mode=process.argv[2]
const cloud=mode==='--cloud'
const test=mode==='--test'
assert(test || cloud && process.platform==='linux' || mode==='--local' && process.platform==='win32','请选择 --local、--cloud 或 --test')
const archive='初始预设备份/demo-data-original.tar.gz'
const bytes=fs.readFileSync(archive)
assert.equal(createHash('sha256').update(bytes).digest('hex'),'6c51382babfdd6718389ea7dda4efa36687f2725a59846b7abb60a52dd8b451a','初始预设包校验失败')
const unit='ailab4-sample.service'
function ctl(action){execFileSync('sudo',['-n','systemctl',action,unit],{stdio:'inherit'})}
function dir(p){
  const st=fs.lstatSync(p)
  assert(st.isDirectory()&&!st.isSymbolicLink(), '目录异常 '+p)
}
function verify(folder,original=false){
  dir(folder)
  const file=path.join(folder,'platform.sqlite')
  assert(fs.lstatSync(file).isFile())
  const db=new DatabaseSync(file,{readOnly:true})
  try{
    const markers=db.prepare("SELECT key FROM platform_settings WHERE key IN ('SAMPLE_READY','BLANK_DEMO_READY') AND value='1'").all()
    assert.equal(markers.length,1)
    assert.equal(markers[0].key,'SAMPLE_READY','非预设演示，停止恢复')
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    if(original){
      for (const [table,n] of Object.entries({users:65,sections:2,teams:6,course_lessons:10,assignment_submissions:199}))
        assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,n)
      assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
    }
  } finally {db.close()}
}
async function ready(){
  for(let i=0;i<40;i++){
    try{
      const r=await fetch('http://127.0.0.1:6768/lab-api/mode',{signal:AbortSignal.timeout(1200)})
      const m=await r.json()
      if(r.ok && m.demo===true && m.blankDemo===false && m.sampleAdmin==='demo_admin') return
    }catch{}
    await delay(400)
  }
  throw Error('预设演示未正常启动')
}
async function restore(base,staged,fail=false){
  const live=path.join(base,'demo-data'), backups=path.join(base,'demo-backups')
  const old=path.join(backups,'before-restore-'+Date.now())
  fs.mkdirSync(backups,{recursive:true})
  dir(backups)
  let stopped=false,moved=false,installed=false
  let probe
  try{
    if(cloud){
      const wd=execFileSync('systemctl',['show','-p','WorkingDirectory','--value',unit],{encoding:'utf8'}).trim()
      assert.equal(fs.realpathSync(wd),fs.realpathSync(root))
      ctl('stop')
      stopped=true
    }
    if(!test){
      probe=net.createServer()
      probe.listen(6768,'127.0.0.1')
      try {await once(probe,'listening')} catch {throw Error('请先关闭正在运行的本地预设演示窗口（6768），再重试。')}
    }
    if(fs.existsSync(live)){
      verify(live)
      fs.renameSync(live,old)
      moved=true
      console.log('已备份原预设：'+path.resolve(old))
    }
    fs.renameSync(staged,live)
    installed=true
    verify(live,true)
    if(fail) throw Error('rollback-test')
    if(cloud){
      await new Promise(done=>probe.close(done))
      ctl('start')
      await ready()
      stopped=false
    }
  } catch(e){
    if(installed){
      if(cloud) ctl('stop')
      fs.renameSync(live,staged)
    }
    if(moved) fs.renameSync(old,live)
    throw e
  } finally {
    probe?.close()
    if(stopped) ctl('start')
  }
}
const tmp=fs.mkdtempSync(path.join(root,'.sample-stage-'))
const staged=path.join(tmp,'demo-data')
try{
  execFileSync('tar',['-xzf','-','-C',tmp],{input:bytes})
  verify(staged,true)
  if(test){
    const sandbox=path.join(tmp,'sandbox')
    const live=path.join(sandbox,'demo-data')
    fs.cpSync(staged,live,{recursive:true})
    fs.writeFileSync(path.join(live,'changed.txt'),'changed')
    await assert.rejects(restore(sandbox,staged,true),/rollback-test/)
    assert(fs.existsSync(path.join(live,'changed.txt')))
    await restore(sandbox,staged)
    assert(!fs.existsSync(path.join(live,'changed.txt')))
    console.log('TEST OK')
  }else{
    await restore(root,staged)
    console.log('已恢复初始预设，请重新登录。')
  }
} finally {
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3})
}
