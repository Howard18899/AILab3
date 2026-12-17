import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { check } from './sections.js'

// The demo never mounts a Docker volume. Only per-student regular files are served.
export function localPath(id,relative='') {
  check(config.demo && Number.isSafeInteger(id))
  let target=path.join(config.dataDir,'workspaces',String(id))
  for (const part of relative.split('/').filter(Boolean)) {
    check(!/[\\:<>|"?*\x00-\x1f]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),'文件名不合法',400)
    target=path.join(target,part)
    check(!fs.lstatSync(target,{throwIfNoEntry:false})?.isSymbolicLink(),'演示工作区不支持链接',400)
  }
  return target
}
export function localList(id,relative) {
  const folder=localPath(id,relative)
  if (!relative) fs.mkdirSync(folder,{recursive:true})
  check(fs.statSync(folder,{throwIfNoEntry:false})?.isDirectory(),'目录不存在',404)
  return fs.readdirSync(folder,{withFileTypes:true}).filter(e=>e.isFile() || e.isDirectory()).map(e=>({
    name:e.name,path:[relative,e.name].filter(Boolean).join('/'),type:e.isDirectory()?'directory':'file',
    size:e.isFile()?fs.statSync(path.join(folder,e.name)).size:0
  }))
}
export function localInspect(id,relative,ignored,output,limits) {
  const file=localPath(id,relative)
  const stats={size:0,fileCount:0,zeroByteCount:0,originalName:path.basename(file)}
  function visit(target) {
    const stat=fs.lstatSync(target,{throwIfNoEntry:false})
    check(stat,'工作区中还没有这个文件或目录',404)
    check(!stat.isSymbolicLink(),'工作区不支持链接',400)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) if (!ignored.includes(name)) visit(path.join(target,name))
    } else if (stat.isFile()) {
      stats.size+=stat.size
      stats.fileCount++
      if (!stat.size) stats.zeroByteCount++
    }
  }
  visit(file)
  if (output) {
    check(stats.size<=limits.maxBytes && stats.fileCount<=limits.maxFiles,'作业超过文件限制',413)
    fs.cpSync(file,output,{recursive:true,filter:entry=>entry===file || !ignored.includes(path.basename(entry))})
  }
  return stats
}
export function localCopy(id,relative,sources) {
  fs.mkdirSync(localPath(id,relative),{recursive:true})
  for (const item of sources) fs.copyFileSync(item.path,localPath(id,relative+'/'+item.filename))
}
