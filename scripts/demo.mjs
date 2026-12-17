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
const folder=path.join(project,'demo-data')
if (!config.demo || config.dataDir!==folder || fs.lstatSync(folder,{throwIfNoEntry:false})?.isSymbolicLink())
  throw new Error('演示路径异常，启动已取消。')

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
  if(e.code==='EADDRINUSE' && !process.argv.includes('--reset')) {
    const running=await fetch(url+'/lab-api/mode',{signal:AbortSignal.timeout(2000)}).then(r=>r.json()).catch(()=>null)
    if(running?.demo===true) {
      console.log('演示服务已在运行，地址为 '+url)
      show()
      process.exit(0)
    }
  }
  console.error('本机端口 6768 已被占用或无法使用。请先关闭已启动的演示服务。')
  process.exit(1)
}
try {
  if (process.argv.includes('--reset') && fs.existsSync(folder)) {
    const db=new DatabaseSync(path.join(folder,'platform.sqlite'),{readOnly:true})
    const marker=db.prepare("SELECT value FROM platform_settings WHERE key='SAMPLE_READY'").get()
    db.close()
    if(marker?.value!=='1') throw new Error('该目录不是已初始化的演示数据，已停止。')
    const backup=path.join(project,'demo-backups')
    if (fs.lstatSync(backup,{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error('备份目录不允许链接')
    fs.mkdirSync(backup,{recursive:true})
    const target=path.join(backup,'demo-'+Date.now())
    fs.renameSync(folder,target)
    console.log('上次演示数据已备份至 '+target)
  }
  if(!fs.existsSync('dist/index.html')) throw new Error('请先运行 npm run build 构建网页。')
} finally { await new Promise(done=>probe.close(done)) }
const {server}=await import('../server/index.js')
if (!server.listening) await once(server,'listening')
console.log('关闭此窗口或按 Ctrl+C 即可停止服务。演示数据会保留。')
show()
