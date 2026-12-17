import fs from 'node:fs'
import { localCopy, localList, localInspect } from './local-workspace.js'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from './config.js'
import { workspaceVolume } from './docker.js'

const execFileAsync = promisify(execFile)
export const courseDataDir = path.join(config.dataDir, 'course')
export const materialDir = path.join(courseDataDir, 'materials')
export const submissionDir = path.join(courseDataDir, 'submissions')
export const exportDir = path.join(courseDataDir, 'exports')
for (const directory of [courseDataDir, materialDir, submissionDir, exportDir]) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
}

function courseError(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

export function safeName(value, fallback = 'file') {
  const name = path.basename(String(value || '')).replace(/[\0\r\n]/g, '').trim()
  return name && name !== '.' && name !== '..' ? name.slice(0, 180) : fallback
}

export function workspacePath(value) {
  let relative = String(value || '').trim().replaceAll('\\', '/')
  if (relative === '/workspace') relative = ''
  else if (relative.startsWith('/workspace/')) relative = relative.slice(11)
  relative = relative.replace(/^\/+/, '').replace(/\/+$/, '')
  const parts = relative.split('/').filter(Boolean)
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || /[\0-\x1f\x7f]/.test(part))) {
    throw courseError('请选择 /workspace 内的有效文件或目录')
  }
  return parts.join('/')
}

async function docker(args, options = {}) {
  const { stdout } = await execFileAsync('docker', args, { maxBuffer: 16 * 1024 * 1024, timeout: 120_000, killSignal: 'SIGKILL', ...options })
  return stdout.trim()
}

async function withVolume(userId, task) {
  const volume = workspaceVolume(userId)
  try {
    await docker(['volume', 'inspect', volume])
  } catch {
    throw courseError('工作区尚未初始化', 409)
  }
  const name = `vibe-course-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  try {
    await docker(['create', '--name', name, '--entrypoint', '/bin/sh', '--volume', `${volume}:/workspace`, config.dockerImage, '-c', 'sleep 300'])
    return await task(name)
  } finally {
    await docker(['rm', '--force', name], { timeout: 15_000 }).catch(() => {})
  }
}

export async function listWorkspace(userId, requested = '') {
  const relative = requested ? workspacePath(requested) : ''
  if (config.demo) return localList(userId,relative)
  try { await docker(['volume', 'inspect', workspaceVolume(userId)]) } catch { throw courseError('工作区尚未初始化', 409) }
  const script = `root=/workspace; target="$root"; [ -n "$1" ] && target="$root/$1"; [ -d "$target" ] || exit 44
find -P "$target" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%f\\n' | sort -k1,1 -k3,3`
  try {
    const { stdout } = await execFileAsync('docker', ['run', '--rm', '--entrypoint', '/bin/sh', '--volume', `${workspaceVolume(userId)}:/workspace:ro`, config.dockerImage, '-c', script, 'vibe-list', relative], { maxBuffer: 16 * 1024 * 1024 })
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [type, size, ...names] = line.split('\t')
      const name = names.join('\t')
      return { name, path: [relative, name].filter(Boolean).join('/'), type: type === 'd' ? 'directory' : type === 'f' ? 'file' : 'unsupported', size: Number(size) }
    }).filter((item) => item.type !== 'unsupported')
  } catch (error) {
    if (error.code === 44) throw courseError('目录不存在', 404)
    throw error
  }
}

export async function inspectWorkspace(userId, requested, ignored = []) {
  const relative = workspacePath(requested)
  if (config.demo) return localInspect(userId,relative,ignored)
  try { await docker(['volume', 'inspect', workspaceVolume(userId)]) } catch { throw courseError('工作区尚未初始化', 409) }
  const script = `target="/workspace/$1"; [ -e "$target" ] || exit 44
find -P "$target" -type f -printf '%s\\t%p\\0'`
  try {
    const { stdout } = await execFileAsync('docker', ['run', '--rm', '--entrypoint', '/bin/sh', '--volume', `${workspaceVolume(userId)}:/workspace:ro`, config.dockerImage, '-c', script, 'vibe-inspect', relative], { maxBuffer: 16 * 1024 * 1024 })
    const ignoredSet = new Set(ignored.map((name) => safeName(name)))
    const sizes = stdout.split('\0').filter(Boolean).map((line) => line.split('\t')).filter((entry) => {
      const pieces = entry.slice(1).join('\t').split('/')
      return !pieces.some((piece) => ignoredSet.has(piece))
    }).map(([size]) => Number(size))
    return {
      fileCount: sizes.length,
      size: sizes.reduce((sum, size) => sum + size, 0),
      zeroByteCount: sizes.filter((size) => size === 0).length
    }
  } catch (error) {
    if (error.code === 44) throw courseError('文件或目录不存在', 404)
    throw error
  }
}

export async function copyFromWorkspace(userId, requested, destination, limits, ignored = []) {
  const relative = workspacePath(requested)
  if (config.demo) return localInspect(userId,relative,ignored,destination,limits)
  return withVolume(userId, async (helper) => {
    const findArgs = ['run', '--rm', '--entrypoint', '/usr/bin/find', '--volume', `${workspaceVolume(userId)}:/workspace:ro`, config.dockerImage, '-P', `/workspace/${relative}`, '-printf', '%y\t%s\t%p\\0']
    const listing = await docker(findArgs)
    const ignoredSet = new Set(ignored.map((name) => safeName(name)))
    const entries = listing.split('\0').filter(Boolean).map((line) => line.split('\t')).filter((entry) => {
      const pieces = entry.slice(2).join('\t').split('/')
      return !pieces.some((piece) => ignoredSet.has(piece))
    })
    if (!entries.length) throw courseError('约定的作业路径不存在或为空', 404)
    if (entries.some(([type]) => type === 'l')) throw courseError('提交内容包含软链接，无法安全收取')
    const files = entries.filter(([type]) => type === 'f')
    const size = files.reduce((sum, entry) => sum + Number(entry[1] || 0), 0)
    if (files.length > limits.maxFiles) throw courseError(`文件数量超过限制（${files.length}/${limits.maxFiles}）`, 413)
    if (size > limits.maxBytes) throw courseError(`内容大小超过限制（${Math.ceil(size / 1024 / 1024)} MB）`, 413)
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    await docker(['cp', `${helper}:/workspace/${relative}`, destination])
    for (const ignoredName of ignoredSet) {
      if (!fs.statSync(destination).isDirectory()) break
      const root = destination
      for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (entry.name === ignoredName) fs.rmSync(path.join(entry.parentPath, entry.name), { recursive: true, force: true })
      }
    }
    return { size, fileCount: files.length, originalName: path.basename(relative) }
  })
}

export async function copyToWorkspace(userId, sources, targetDirectory) {
  const relative = workspacePath(targetDirectory)
  if (config.demo) return localCopy(userId,relative,sources)
  return withVolume(userId, async (helper) => {
    await docker(['start', helper])
    await docker(['exec', helper, 'mkdir', '-p', `/workspace/${relative}`])
    for (const sourceValue of sources) {
      const source = typeof sourceValue === 'string' ? sourceValue : sourceValue.path
      const filename = typeof sourceValue === 'string' ? path.basename(sourceValue) : safeName(sourceValue.filename)
      await docker(['cp', source, `${helper}:/workspace/${relative}/${filename}`])
    }
    return relative
  })
}

export function streamUpload(req, destination, maxBytes) {
  return new Promise((resolve, reject) => {
    const expected = Number(req.headers['content-length'] || 0)
    if (expected > maxBytes) return reject(Object.assign(new Error('上传文件超过课次大小限制'), { status: 413 }))
    const output = fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 })
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      output.destroy()
      fs.rm(destination, { force: true }, () => {})
      reject(error)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) fail(Object.assign(new Error('上传文件超过课次大小限制'), { status: 413 }))
    })
    req.on('aborted', () => fail(new Error('上传已中断')))
    req.on('error', fail)
    output.on('error', fail)
    output.on('finish', () => {
      if (settled) return
      settled = true
      resolve(size)
    })
    req.pipe(output)
  })
}
