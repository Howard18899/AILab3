import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const project=fs.realpathSync(fileURLToPath(new URL('../',import.meta.url)))
process.chdir(project)
process.argv.push('--demo')
const {config}=await import('../server/config.js')
const url='http://127.0.0.1:'+config.port
const mode = config.blankDemo ? '空白演示' : '预设演示'
const prefix = config.blankDemo ? 'blank-demo' : 'demo'
const folder = path.join(project, prefix+'-data')
const reset = process.argv.includes('--reset')

function checkDirectory(dir) {
  const entry = fs.lstatSync(dir, {throwIfNoEntry:false})
  if (entry && (entry.isSymbolicLink() || !entry.isDirectory()))
    throw new Error('演示数据和备份必须使用本机独立目录。')
}

function prepareData() {
  if (!config.demo || config.dataDir !== folder) throw new Error('演示路径异常，启动已取消。')
  if (!fs.existsSync('dist/index.html')) throw new Error('请先运行 npm run build 构建网页。')
  checkDirectory(folder)
  if (!fs.existsSync(folder) || !fs.readdirSync(folder).length) return

  // Check the marker before loading any module that can initialize or modify the database.
  const file = path.join(folder, 'platform.sqlite')
  if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile())
    throw new Error('演示数据目录中没有可识别的数据库，操作已取消。')
  const db = new DatabaseSync(file, {readOnly:true})
  try {
    const markers = db.prepare("SELECT key FROM platform_settings WHERE key IN ('SAMPLE_READY','BLANK_DEMO_READY') AND value='1'").all()
    if (markers.length !== 1 || markers[0].key !== config.demoMarker)
      throw new Error('该目录不属于'+mode+'，操作已取消。')
  } finally { db.close() }
  if (!reset) return
  const backup = path.join(project, prefix+'-backups')
  checkDirectory(backup)
  fs.mkdirSync(backup, {recursive:true})
  const target = path.join(backup, prefix+'-'+Date.now())
  fs.renameSync(folder, target)
  console.log('上次'+mode+'数据已备份至 '+target)
}

function show() {
  if (process.argv.includes('--open') && process.platform==='win32') {
    const browser=spawn('explorer.exe',[url],{stdio:'ignore',windowsHide:true})
    browser.on('error',()=>console.log('请在浏览器中打开 '+url))
    browser.unref()
  }
}
const probe=net.createServer()
try {
  probe.listen(config.port,config.host)
  await once(probe,'listening')
} catch (e) {
  if(e.code==='EADDRINUSE' && !reset) {
    const running=await fetch(url+'/lab-api/mode',{signal:AbortSignal.timeout(2000)})
      .then(r=>r.headers.get('X-AILab-Demo-Instance')===config.demoInstance ? r.json() : null).catch(()=>null)
    if(running?.demo===true && Boolean(running.blankDemo)===config.blankDemo) {
      console.log(mode+'已在运行，地址为 '+url)
      show()
      process.exit(0)
    }
  }
  console.error('本机端口 '+config.port+' 已由其他目录或旧版演示占用，或无法使用。请先关闭原来的演示窗口，再从当前文件夹启动'+mode+'。无需重置数据。')
  process.exit(1)
}
try {
  prepareData()
} finally { await new Promise(done=>probe.close(done)) }
const {server}=await import('../server/index.js')
if (!server.listening) await once(server,'listening')
console.log('关闭此窗口或按 Ctrl+C 即可停止服务。演示数据会保留。')
show()
