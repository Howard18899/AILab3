import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { gzipSync, gunzipSync } from 'node:zlib'
import { setImmediate as yieldThread } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { config } from './config.js'
import { compactMessages, parseResponse, mergeReplyParts, dialogueDeduplicator } from './audit-dialogue.js'

const maxScanDays = 370
const maxBodyParseBytes = 16 * 1024 * 1024

function integer(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

function archiveDate(timestamp) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(timestamp))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}

function datesBetween(startAt, endAt) {
  const first = archiveDate(startAt)
  const last = archiveDate(endAt)
  const start = new Date(`${first}T00:00:00+08:00`)
  const end = new Date(`${last}T00:00:00+08:00`)
  const days = Math.floor((end - start) / 86_400_000) + 1
  if (days < 1 || days > maxScanDays) throw new Error(`中转站审计时间范围过大（最多扫描 ${maxScanDays} 天）`)
  return Array.from({ length: days }, (_, index) => archiveDate(start.getTime() + index * 86_400_000))
}

function withinWindow(manifest, window) {
  const startedAt = Date.parse(manifest.started_at || '')
  const finishedAt = Date.parse(manifest.finished_at || '')
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt)) return false
  return finishedAt >= window.startAt && startedAt <= window.endAt
}

function payloadPath(manifestPath, payload) {
  const filename = String(payload?.filename || '')
  if (!filename || filename.includes('\\') || filename.split('/').some((part) => !part || part === '.' || part === '..')) return null
  const base = path.posix.dirname(manifestPath)
  const result = path.posix.join(base, filename)
  return result.startsWith(`${base}/`) ? result : null
}

function bodyWithinLimit(payload) {
  const size = Number(payload?.captured_bytes ?? payload?.total_bytes ?? 0)
  return !Number.isFinite(size) || size <= maxBodyParseBytes
}

function collectPaths(record) {
  return [...new Set([
    record.manifestPath,
    bodyWithinLimit(record.manifest.request) ? payloadPath(record.manifestPath, record.manifest.request) : null,
    bodyWithinLimit(record.manifest.response) ? payloadPath(record.manifestPath, record.manifest.response) : null
  ].filter(Boolean))]
}

function readLimited(filename) {
  if (!filename) return { text: '', truncated: false }
  if (!fs.existsSync(filename)) throw new Error('审计正文缺失，未生成不完整的对话记录')
  const size = fs.statSync(filename).size
  const length = Math.min(size, maxBodyParseBytes)
  const file = fs.openSync(filename, 'r')
  const buffer = Buffer.alloc(length)
  try { fs.readSync(file, buffer, 0, length, 0) } finally { fs.closeSync(file) }
  metrics.readBytes += length
  return { text: buffer.toString('utf8'), truncated: size > length }
}

function compactAuditRecord(record, extractionRoot) {
  const manifest = record.manifest
  const startedAt = Date.parse(manifest.started_at)
  const requestPath = payloadPath(record.manifestPath, manifest.request)
  const responsePath = payloadPath(record.manifestPath, manifest.response)
  const request = readLimited(requestPath && bodyWithinLimit(manifest.request) ? sourceFilename(requestPath, extractionRoot) : '')
  const response = readLimited(responsePath && bodyWithinLimit(manifest.response) ? sourceFilename(responsePath, extractionRoot) : '')
  let requestBody = {}
  try { requestBody = JSON.parse(request.text) } catch {}
  const responseBody = parseResponse(response.text)
  const requestRemoteTruncated = Number(manifest.request?.captured_bytes ?? manifest.request?.total_bytes ?? 0) > maxBodyParseBytes
  const responseRemoteTruncated = Number(manifest.response?.captured_bytes ?? manifest.response?.total_bytes ?? 0) > maxBodyParseBytes
  return {
    captureVersion: 3,
    requestId: manifest.request_id || null,
    userId: manifest.user_id || null,
    startedAt: manifest.started_at || null,
    finishedAt: manifest.finished_at || null,
    durationMs: Number.isFinite(startedAt) && Number.isFinite(Date.parse(manifest.finished_at)) ? Date.parse(manifest.finished_at) - startedAt : null,
    model: manifest.model || requestBody.model || null,
    path: manifest.path || manifest.endpoint || null,
    statusCode: manifest.response?.status_code || manifest.status_code || null,
    stream: Boolean(manifest.stream || requestBody.stream),
    conversationId: manifest.conversation_id || manifest.conversation_key || manifest.turn_id || null,
    messages: compactMessages(requestBody),
    prompt: requestBody.messages ? null : (typeof requestBody.prompt === 'string' ? requestBody.prompt : null),
    replyFormat: responseBody.format,
    reply: responseBody.parts,
    error: responseBody.error,
    requestTruncated: request.truncated || requestRemoteTruncated,
    responseTruncated: response.truncated || responseRemoteTruncated
  }
}


const digest = (value) => createHash('sha256').update(value).digest('hex')
const source = digest(`${config.newApiContainer}\n${config.newApiAuditDir}\nparser-v2`)
const cacheRoot = path.join(config.dataDir, 'course', 'audit-cache', source)
const commandTimeout = workerData.background ? 30_000 : 120_000
let backgroundYield = false
let localRoot = null
let lastReportAt = 0
const metrics = { stage: 'connecting', scanned: 0, checked: 0, total: 0, cached: 0, processed: 0, readBytes: 0, transferredBytes: 0, writtenBytes: 0 }
parentPort.on('message', (message) => { if (message === 'yield') backgroundYield = true })

function report(update = {}, force = false) {
  const changedStage = update.stage && update.stage !== metrics.stage
  Object.assign(metrics, update)
  if (force || changedStage || Date.now() - lastReportAt >= 400) {
    parentPort.postMessage({ progress: { ...metrics, completed: metrics.checked } })
    lastReportAt = Date.now()
  }
}

async function resolveLocalRoot() {
  const mounts = await new Promise((resolve) => {
    execFile('docker', ['inspect', '--format', '{{json .Mounts}}', config.newApiContainer], { timeout: 5000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      try { resolve(error ? [] : JSON.parse(stdout)) } catch { resolve([]) }
    })
  })
  const remoteRoot = path.posix.normalize(config.newApiAuditDir)
  const mount = mounts.filter((item) => item.Type === 'bind' && (remoteRoot === item.Destination || remoteRoot.startsWith(`${item.Destination}/`)))
    .sort((left, right) => right.Destination.length - left.Destination.length)[0]
  if (!mount) return null
  try {
    const root = fs.realpathSync(path.join(mount.Source, path.posix.relative(mount.Destination, remoteRoot)))
    fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK)
    return root
  } catch { return null }
}

function sourceFilename(filename, extractionRoot) {
  if (!validArchivePath(filename)) throw new Error('审计正文路径无效')
  if (!localRoot) return path.join(extractionRoot, filename.replace(/^\//, ''))
  const relative = path.posix.relative(path.posix.normalize(config.newApiAuditDir), filename)
  const resolved = fs.realpathSync(path.join(localRoot, relative))
  if (!resolved.startsWith(`${localRoot}${path.sep}`)) throw new Error('审计文件越过只读源目录边界')
  return resolved
}

// Reuse old metadata only when it matches native precision exactly. A legacy
// stat that lost subsecond precision must be rechecked, not assumed unchanged.
function legacyFingerprintMatches(previous, current) {
  const old = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\.(\d+) ([+-]\d{4})\|(\d+)$/.exec(previous)
  const next = /^ns:(\d+)\|(\d+)$/.exec(current)
  if (!old || !next || old[5] !== next[2]) return false
  const milliseconds = Date.parse(`${old[1]}T${old[2]}${old[4].slice(0, 3)}:${old[4].slice(3)}`)
  if (!Number.isFinite(milliseconds)) return false
  const base = BigInt(milliseconds) * 1_000_000n
  const ns = BigInt(next[1])
  return ns === base + BigInt(old[3].padEnd(9, '0'))
}

function requireDiskSpace(bytes) {
  const disk = fs.statfsSync(cacheRoot)
  if (disk.bavail * disk.bsize < bytes + 128 * 1024 ** 2) throw new Error('对话缓存磁盘空间不足，请清理导出缓存后重试')
}

function dockerOutput(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', config.newApiContainer, ...args], {
      timeout: commandTimeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024
    }, (error, stdout) => {
      if (error) reject(new Error(error.killed ? '读取中转站审计记录超时，请重试' : '读取中转站审计记录失败，请检查中转站及审计目录'))
      else resolve(stdout)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function validArchivePath(filename) {
  const root = path.posix.normalize(config.newApiAuditDir).replace(/\/$/, '')
  return path.posix.isAbsolute(root) && filename.startsWith(`${root}/`) &&
    path.posix.normalize(filename) === filename && !/[\r\n\t\0]/.test(filename)
}

async function inventory(windows) {
  const directories = new Set()
  for (const window of windows) {
    for (const date of datesBetween(window.startAt, window.endAt)) {
      directories.add(`${config.newApiAuditDir.replace(/\/$/, '')}/${date}/user-${window.userId}`)
    }
  }
  if ([...directories].some((directory) => !validArchivePath(directory))) throw new Error('审计目录配置无效')
  report({ stage: 'inventory', source: localRoot ? 'local' : 'container', directories: 0, directoryTotal: directories.size }, true)
  if (localRoot) {
    const result = new Map()
    const walk = async (directory, remote) => {
      let entries
      try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch (error) {
        if (error.code === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        if (workerData.background && backgroundYield) return
        const filename = path.join(directory, entry.name)
        const remotePath = path.posix.join(remote, entry.name)
        if (entry.isDirectory()) await walk(filename, remotePath)
        else if (entry.isFile() && entry.name === 'manifest.json') {
          const stat = fs.statSync(filename, { bigint: true })
          result.set(remotePath, `ns:${stat.mtimeNs}|${stat.size}`)
          metrics.scanned += 1
          report()
          if (metrics.scanned % 256 === 0) await yieldThread()
        }
      }
    }
    try {
      for (const remote of directories) {
        if (workerData.background && backgroundYield) break
        const directory = path.join(localRoot, path.posix.relative(path.posix.normalize(config.newApiAuditDir), remote))
        // Don't follow a date/user directory symlink out of the audit mount.
        if (fs.existsSync(directory)) {
          const resolved = fs.realpathSync(directory)
          if (!resolved.startsWith(`${localRoot}${path.sep}`)) throw new Error('审计目录越过只读源目录边界')
          await walk(resolved, remote)
        }
        report({ directories: metrics.directories + 1 })
      }
      report({ scanned: result.size }, true)
      return result
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes(error.code)) throw error
      localRoot = null
      report({ source: 'container', scanned: 0, directories: 0 }, true)
    }
  }
  // Enumerate metadata only. Completed, unchanged bodies never cross Docker again.
  // Nanosecond mtime + size also invalidate records rewritten at the same path.
  const script = `set -e
[ -d "$1" ] || exit 1
while IFS= read -r directory; do
  if [ -d "$directory" ]; then
    find "$directory" -type f -name manifest.json -exec stat -c '%y|%s|%n' {} +
  fi
done`
  const output = await dockerOutput(['sh', '-c', script, 'audit-inventory', config.newApiAuditDir], `${[...directories].join('\n')}\n`)
  const result = new Map()
  for (const line of output.split('\n').filter(Boolean)) {
    const first = line.indexOf('|')
    const second = line.indexOf('|', first + 1)
    const filename = line.slice(second + 1)
    if (first < 0 || second < 0 || !validArchivePath(filename) || !filename.endsWith('/manifest.json')) throw new Error('审计文件索引格式无效')
    result.set(filename, line.slice(0, second))
  }
  report({ scanned: result.size, directories: directories.size }, true)
  return result
}

async function readManifests(paths) {
  if (localRoot) return paths.map((filename) => ({ manifestPath: filename, manifest: JSON.parse(fs.readFileSync(sourceFilename(filename), 'utf8')) }))
  const output = await dockerOutput(['sh', '-c', `set -e
while IFS= read -r file; do
  printf '%s\\t' "$file"
  cat "$file"
  printf '\\n'
done`], `${paths.join('\n')}\n`)
  const result = []
  for (const line of output.split('\n').filter(Boolean)) {
    const separator = line.indexOf('\t')
    if (separator < 0) throw new Error('审计清单格式无效')
    try {
      result.push({ manifestPath: line.slice(0, separator), manifest: JSON.parse(line.slice(separator + 1)) })
    } catch { throw new Error('审计清单尚未写入完整，请稍后重试') }
  }
  if (result.length !== paths.length || result.some((record, i) => record.manifestPath !== paths[i])) throw new Error('审计清单读取不完整')
  return result
}

async function copyAuditFiles(records, extractionRoot) {
  const paths = [...new Set(records.flatMap(collectPaths))]
  if (paths.some((filename) => !validArchivePath(filename))) throw new Error('审计正文路径无效')
  const child = spawn('docker', ['exec', '-i', config.newApiContainer, 'tar', '-cf', '-', '-T', '-'], { stdio: ['pipe', 'pipe', 'pipe'] })
  // Read to EOF: Docker can close stdout slightly after tar's end-of-archive
  // blocks; otherwise pipeline sees the extractor's early exit as a failure.
  const extractor = spawn('tar', ['-xf', '-', '--ignore-zeros', '--no-same-owner', '--no-same-permissions', '-C', extractionRoot], { stdio: ['pipe', 'ignore', 'pipe'] })
  let stderr = ''
  for (const process of [child, extractor]) process.stderr.on('data', (chunk) => { stderr += chunk.toString().slice(0, Math.max(0, 2000 - stderr.length)) })
  let timedOut = false
  const kill = () => { child.kill('SIGKILL'); extractor.kill('SIGKILL') }
  const timer = setTimeout(() => { timedOut = true; kill() }, commandTimeout)
  const done = (process) => new Promise((resolve, reject) => {
    process.once('error', reject)
    process.once('close', (code) => code === 0 ? resolve() : reject(new Error('审计正文复制失败（文件缺失或中转站不可用）')))
  })
  const transfer = new Transform({ transform(chunk, encoding, callback) {
    metrics.transferredBytes += chunk.length
    report()
    callback(null, chunk)
  } })
  const work = [done(child), done(extractor), pipeline(child.stdout, transfer, extractor.stdin),
    pipeline(async function* () { for (const filename of paths) yield `${filename}\n` }, child.stdin)]
  try {
    await Promise.all(work)
  } catch (error) {
    kill()
    await Promise.allSettled(work)
    throw new Error(timedOut ? '复制审计正文超时，请重试；已整理记录会保留' : `审计正文复制失败：${stderr.trim() || error.message}`)
  } finally { clearTimeout(timer) }
}

async function writeSegment(window, revision, select) {
  report({ stage: 'writing', currentUserId: window.userId }, true)
  const cachedPath = path.join(cacheRoot, `${revision}.jsonl`)
  if (!fs.existsSync(cachedPath)) {
    const temporary = `${cachedPath}.${randomUUID()}.tmp`
    const file = await fs.promises.open(temporary, 'wx', 0o600)
    try {
      const compact = dialogueDeduplicator()
      for (const row of select.iterate(window.userId, window.startAt, window.endAt)) {
        const original = row.body_gzip ? gunzipSync(row.body_gzip).toString('utf8') : row.body
        const body = JSON.stringify(compact(JSON.parse(original)))
        requireDiskSpace(Buffer.byteLength(body) + 1)
        await file.writeFile(`${body}\n`)
        metrics.writtenBytes += Buffer.byteLength(body) + 1
        report()
      }
      await file.close()
      fs.renameSync(temporary, cachedPath)
    } catch (error) {
      await file.close().catch(() => {})
      fs.rmSync(temporary, { force: true })
      throw error
    }
  }
  fs.utimesSync(cachedPath, new Date(), new Date())
  fs.mkdirSync(window.outputDir, { recursive: true, mode: 0o700 })
  const output = path.join(window.outputDir, '对话记录.jsonl')
  fs.rmSync(output, { force: true })
  await fs.promises.link(cachedPath, output)
}

async function processArchives() {
  const windows = workerData.windows.map((window) => ({ ...window, userId: integer(window.userId), startAt: integer(window.startAt), endAt: integer(window.endAt) }))
    .filter((window) => window.userId > 0 && window.startAt !== null && window.endAt !== null && window.startAt <= window.endAt)
  if (!windows.length) return { counts: [], revision: digest('empty'), processed: 0 }
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 })
  for (const name of fs.readdirSync(cacheRoot)) {
    if (!/^\.extract-|^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const filename = path.join(cacheRoot, name)
    if (fs.statSync(filename).mtimeMs < Date.now() - 30 * 60_000) fs.rmSync(filename, { recursive: true, force: true })
  }
  const database = new DatabaseSync(path.join(cacheRoot, 'index.sqlite'))
  fs.chmodSync(path.join(cacheRoot, 'index.sqlite'), 0o600)
  database.exec(`PRAGMA auto_vacuum=INCREMENTAL;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS records (
      path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, user_id INTEGER NOT NULL,
      started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS records_user_time ON records(user_id, started_at, finished_at);
    CREATE TEMP TABLE inventory (path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);`)
  if (!database.prepare('PRAGMA table_info(records)').all().some((column) => column.name === 'body_gzip')) {
    database.exec('ALTER TABLE records ADD COLUMN body_gzip BLOB')
  }
  const extractionRoot = fs.mkdtempSync(path.join(cacheRoot, '.extract-'))
  let processed = 0
  const beganAt = Date.now()
  try {
    report({}, true)
    localRoot = await resolveLocalRoot()
    const files = await inventory(windows)
    if (workerData.background && backgroundYield) return { counts: [], revision: digest('yielded'), processed: 0 }
    const insertInventory = database.prepare('INSERT INTO inventory VALUES (?, ?)')
    database.exec('BEGIN')
    try {
      for (const [filename, fingerprint] of files) insertInventory.run(filename, fingerprint)
      database.exec('COMMIT')
    } catch (error) { database.exec('ROLLBACK'); throw error }
    const upgrade = database.prepare('UPDATE records SET fingerprint=? WHERE path=?')
    database.exec('BEGIN')
    try {
      for (const row of database.prepare('SELECT r.path,r.fingerprint previous,i.fingerprint current FROM records r JOIN inventory i ON r.path=i.path WHERE r.fingerprint!=i.fingerprint').all()) {
        if (legacyFingerprintMatches(row.previous, row.current)) upgrade.run(row.current, row.path)
      }
      database.exec('COMMIT')
    } catch (error) { database.exec('ROLLBACK'); throw error }
    const pending = database.prepare(`SELECT i.path FROM inventory i LEFT JOIN records r ON i.path=r.path AND i.fingerprint=r.fingerprint WHERE r.path IS NULL ORDER BY i.path`).all().map((row) => row.path)
    const limit = workerData.background ? Math.min(pending.length, 512) : pending.length
    const upsert = database.prepare(`INSERT OR REPLACE INTO records (path,fingerprint,user_id,started_at,finished_at,body,body_gzip) VALUES (?, ?, ?, ?, ?, '', ?)`)
    const cached = files.size - pending.length
    report({ stage: 'manifests', checked: cached, cached, total: cached + limit }, true)
    // Repack existing parsed rows in bounded transactions. This avoids reading
    // old raw requests again just to discard their delta object overhead.
    const legacyRows = database.prepare(`SELECT r.path,r.body FROM records r JOIN inventory i ON r.path=i.path AND r.fingerprint=i.fingerprint WHERE r.body_gzip IS NULL LIMIT 32`)
    const compressRow = database.prepare("UPDATE records SET body='',body_gzip=? WHERE path=?")
    let repacked = 0
    while (true) {
      if (workerData.background && (backgroundYield || repacked >= 512 || Date.now() - beganAt > 20_000)) break
      const rows = legacyRows.all()
      if (!rows.length) break
      report({ stage: 'compacting', repacked })
      requireDiskSpace(1024 * 1024)
      database.exec('BEGIN')
      try {
        for (const row of rows) {
          const record = JSON.parse(row.body)
          record.reply = mergeReplyParts(record.reply)
          compressRow.run(gzipSync(JSON.stringify(record), { level: 1 }), row.path)
          repacked += 1
        }
        database.exec('COMMIT')
      } catch (error) { database.exec('ROLLBACK'); throw error }
      await yieldThread()
    }
    for (let offset = 0; offset < limit; offset += 64) {
      if (workerData.background && (backgroundYield || (offset > 0 && Date.now() - beganAt > 20_000))) break
      report({ stage: 'manifests' })
      const records = await readManifests(pending.slice(offset, Math.min(offset + 64, limit)))
      const ready = records.filter(({ manifest }) => windows.some((window) => integer(manifest.user_id) === window.userId && withinWindow(manifest, window)))
      // Small requests share a transfer; large requests are split into bounded
      // batches rather than staging an entire class's raw payloads on disk.
      const batches = []
      let batch = []
      let batchBytes = 0
      for (const record of ready) {
        const bytes = ['request', 'response'].reduce((total, key) => {
          const size = Number(record.manifest[key]?.captured_bytes ?? record.manifest[key]?.total_bytes ?? maxBodyParseBytes)
          return total + (size > maxBodyParseBytes ? 0 : Math.max(0, size || 0))
        }, 0)
        if (batch.length && batchBytes + bytes > 64 * 1024 ** 2) {
          batches.push({ records: batch, bytes: batchBytes })
          batch = []
          batchBytes = 0
        }
        batch.push(record)
        batchBytes += bytes
      }
      if (batch.length) batches.push({ records: batch, bytes: batchBytes })
      for (const batch of batches) {
        if (workerData.background && backgroundYield) break
        requireDiskSpace(localRoot ? 1024 * 1024 : batch.bytes * 3)
        if (!localRoot) {
          report({ stage: 'copying' })
          await copyAuditFiles(batch.records, extractionRoot)
        }
        report({ stage: 'reading' })
        database.exec('BEGIN')
        try {
          for (const record of batch.records) {
            report({ currentUserId: integer(record.manifest.user_id) })
            const compact = compactAuditRecord(record, extractionRoot)
            const copiedManifest = JSON.parse(fs.readFileSync(sourceFilename(record.manifestPath, extractionRoot), 'utf8'))
            if (digest(JSON.stringify(copiedManifest)) !== digest(JSON.stringify(record.manifest))) throw new Error('审计记录仍在更新，请重试；已整理记录会保留')
            const userId = integer(record.manifest.user_id)
            if (!userId) throw new Error('审计记录缺少学生账号')
            const compressed = gzipSync(JSON.stringify(compact), { level: 1 })
            upsert.run(record.manifestPath, files.get(record.manifestPath), userId, Date.parse(record.manifest.started_at), Date.parse(record.manifest.finished_at), compressed)
            processed += 1
            metrics.processed = processed
            report()
            await yieldThread()
          }
          database.exec('COMMIT')
        } catch (error) { database.exec('ROLLBACK'); throw error }
        fs.rmSync(extractionRoot, { recursive: true, force: true })
        fs.mkdirSync(extractionRoot, { mode: 0o700 })
      }
      report({ checked: cached + Math.min(offset + 64, limit) }, true)
      await yieldThread()
    }
    const query = `FROM records r JOIN inventory i ON r.path=i.path AND r.fingerprint=i.fingerprint
      WHERE r.user_id=? AND r.finished_at>=? AND r.started_at<=? ORDER BY r.started_at,r.path`
    const select = database.prepare(`SELECT r.body,r.body_gzip ${query}`)
    const metadata = database.prepare(`SELECT r.path,r.fingerprint ${query}`)
    const counts = []
    const revisions = []
    const studentRevisions = []
    for (const window of windows) {
      const hash = createHash('sha256').update(`${source}:dialogue-v3:${window.userId}:${window.startAt}:${window.endAt}`)
      let count = 0
      for (const record of metadata.iterate(window.userId, window.startAt, window.endAt)) {
        hash.update(JSON.stringify(record))
        count += 1
      }
      const revision = hash.digest('hex')
      counts.push([window.userId, count])
      revisions.push(revision)
      studentRevisions.push([window.userId, revision])
      if (!workerData.background && window.outputDir) {
        if (count) await writeSegment(window, revision, select)
        else fs.rmSync(path.join(window.outputDir, '对话记录.jsonl'), { force: true })
      }
    }
    // These are derived caches, not the relay's source audit or student files.
    database.prepare('DELETE FROM records WHERE finished_at < ?').run(Date.now() - maxScanDays * 86_400_000)
    database.exec('PRAGMA incremental_vacuum(1024)')
    for (const name of fs.readdirSync(cacheRoot)) {
      if (!/^[a-f0-9]{64}\.jsonl$/.test(name)) continue
      const filename = path.join(cacheRoot, name)
      if (fs.statSync(filename).mtimeMs < Date.now() - 7 * 86_400_000) fs.rmSync(filename, { force: true })
    }
    report({ stage: 'done', studentsCompleted: windows.length }, true)
    return { counts, revision: digest(revisions.join(':')), studentRevisions, processed }
  } finally {
    database.close()
    fs.rmSync(extractionRoot, { recursive: true, force: true })
  }
}

try {
  parentPort.postMessage({ result: await processArchives() })
} catch (error) {
  parentPort.postMessage({ error: error.message || '对话索引整理失败' })
} finally {
  parentPort.close()
}
