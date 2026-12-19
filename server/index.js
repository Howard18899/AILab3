import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import httpProxy from 'http-proxy'
import { WebSocketServer, WebSocket } from 'ws'
import { config } from './config.js'
import {
  audit, cleanupSessions, createSession, db, deleteSession, ensureAdmin,
  findUserById, findUserByUsername, getRelaySettings, getRuntimeSettings, getTemporaryKeySettings, now, publicUser,
  sessionUser, updateRelaySettings, updateRuntimeSettings, updateTemporaryKeySettings
} from './db.js'
import {
  destroyContainer, dockerReady, editorTarget, harnessTarget, initializeContainer, openTerminal,
  purgeWorkspace, recreateContainer, startContainer, startHarness, stateFor, statesFor, stopContainer,
  stopIdleContainers, touchActivity
} from './docker.js'
import {
  hashPassword, normalizeUsername, parseCookies, randomPassword, randomToken,
  decryptSecret, encryptSecret, tokenHash, validUsername, verifyPassword
} from './security.js'
import {
  addNewApiUserQuota, createNewApiTemporaryToken, deleteNewApiStudentResources, deleteNewApiUser, getNewApiStudentInfo,
  getNewApiModelRatios, getNewApiStudentQuota, getNewApiStudentsUsedQuota, getNewApiStudentUsage, getNewApiTokenStats,
  MAX_TOKEN_STATS_RANGE_MS, revokeNewApiToken,
  provisionNewApiStudents, setNewApiUserEnabled, setNewApiUserQuota, setNewApiUsersQuota
} from './new-api.js'
import { courseRouter, startCourseExportMaintenance, cancelSectionExports } from './course-routes.js'
import { publicResourceRouter } from './public-resources.js'
import { feedbackRouter } from './feedback.js'
import { dshRelayRouter } from './dsh-relay.js'
import { iaaaRouter } from './iaaa.js'
import { notifyStudentRequest } from './notifications.js'
import { announcementRouter } from './announcements.js'
import { teamRouter } from './team-routes.js'
import { teamAssignmentRouter } from './team-assignments.js'
import { removeMember, transaction, withTeamLock } from './teams.js'
import { teamKeys } from './team-keys.js'

import { sectionRouter } from './section-routes.js'
import { administratorRouter } from './administrator-routes.js'
import { courseScope, teachingOnly, enroll, sectionFor, teamScope } from './sections.js'
import { demoRouter, initializeDemo, demoGit, sampleAdminUsername } from './demo.js'

// Cookies on 127.0.0.1 are shared across ports, so each mode needs a distinct name.
const sessionCookie = config.blankDemo ? 'ailab_blank_session' : config.demo ? 'ailab_demo_session' : 'vibe_session'
await ensureAdmin()
if (config.demo) await initializeDemo()
cleanupSessions()

const app = express()
export const server = http.createServer(app)
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
const editorProxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true })
const distDir = path.resolve('dist')
const loginAttempts = new Map()
const loginWindowMs = 10_000
const loginWindowLimit = config.demo ? 20 : 2
const activeWorkspaceSockets = new Map()
const harnessProxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true })

app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
if (config.demo) app.use((req,res,next)=>{
  if (!['localhost','127.0.0.1'].includes(req.hostname)) return res.sendStatus(403)
  next()
})
if (!config.demo) app.use('/dsh-relay/v1', dshRelayRouter({
  upstreamBaseUrl: config.newApiOpenaiBaseUrl.replace(/\/$/u, ''),
  maxConcurrent: config.dshSearchConcurrency,
  maxQueued: config.dshSearchQueueLimit
}))
// Harness POST bodies must remain unread so the proxy can forward their original byte stream.
app.use('/lab-api', express.json({ limit: '256kb' }))
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  if (req.path.startsWith('/lab-api/')) res.setHeader('Cache-Control', 'no-store')
  next()
})

if (!config.demo) app.use('/auth/iaaa', iaaaRouter({ cookieOptions }))

function cookieOptions() {
  const secure = config.publicOrigin.startsWith('https://')
  return {
    httpOnly: true,
    sameSite: 'strict',
    secure,
    path: '/',
    maxAge: config.sessionDays * 24 * 60 * 60 * 1000
  }
}

function auth(req, res, next) {
  const token = parseCookies(req.headers.cookie)[sessionCookie]
  const user = sessionUser(token)
  if (!user || user.disabled) return res.status(401).json({ error: '请先登录' })
  req.user = user
  req.sessionToken = token
  next()
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' })
  if (req.user.must_change_password) return res.status(403).json({ error: '请先修改初始密码' })
  next()
}

function readyStudent(req, res, next) {
  if (req.user.role !== 'student') return res.status(403).json({ error: '此操作仅供学生使用' })
  if (req.user.must_change_password) return res.status(403).json({ error: '请先修改初始密码' })
  next()
}

function terminalDimension(value, fallback, minimum, maximum) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isInteger(number)) return fallback
  return Math.min(maximum, Math.max(minimum, number))
}

function relayQuota(value) {
  if (value === undefined || value === null || value === '') return null
  const quota = Number(value)
  return Number.isSafeInteger(quota) && quota >= 0 && quota <= 2_147_483_647 ? quota : null
}

function quotaRequestView(row) {
  if (!row) return null
  return {
    id: row.id,
    requestNumber: row.request_number,
    reason: row.reason,
    status: row.status,
    requestedAmount: row.requested_amount,
    grantedAmount: row.granted_amount,
    dueAt: row.due_at,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    username: row.username,
    displayName: row.display_name
  }
}

function studentQuotaRequestView(row) {
  return {
    id: row.id,
    reason: row.reason,
    editable: ['scheduled', 'pending'].includes(row.status),
    status: ['scheduled', 'processing'].includes(row.status) ? 'pending' : row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at
  }
}

function temporaryKeyView(row, includeSecret = false) {
  if (!row) return null
  const expired = row.status === 'active' && row.expires_at <= now()
  return {
    id: row.id,
    tokenId: row.new_api_token_id,
    status: expired ? 'expired' : row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    key: includeSecret && !expired && row.status === 'active' ? decryptSecret(row.key_encrypted) : null,
    maskedKey: includeSecret && !expired && row.status === 'active' ? null : 'sk-••••••••••••'
  }
}

function expireTemporaryKeys(userId = null) {
  const where = userId ? 'user_id = ? AND' : ''
  const args = userId ? [userId, now()] : [now()]
  db.prepare(`UPDATE temporary_keys SET status = 'expired' WHERE ${where} status = 'active' AND expires_at <= ?`)
    .run(...args)
}

async function processDueQuotaRequests() {
  const due = db.prepare(`SELECT q.*, u.new_api_user_id FROM quota_requests q
    JOIN users u ON u.id = q.user_id
    WHERE q.status = 'scheduled' AND q.due_at <= ? ORDER BY q.due_at LIMIT 20`).all(now())
  for (const request of due) {
    const claimed = db.prepare("UPDATE quota_requests SET status = 'processing' WHERE id = ? AND status = 'scheduled'").run(request.id)
    if (!claimed.changes) continue
    try {
      await addNewApiUserQuota(request.new_api_user_id, request.requested_amount)
      db.prepare("UPDATE quota_requests SET status = 'approved', granted_amount = ?, reviewed_at = ? WHERE id = ?")
        .run(request.requested_amount, now(), request.id)
      audit(null, 'quota.first_request_auto_approved', request.user_id, { amount: request.requested_amount })
    } catch (error) {
      db.prepare("UPDATE quota_requests SET status = 'scheduled' WHERE id = ?").run(request.id)
      console.error('[quota auto grant]', error.message)
    }
  }
}

function dockerMemoryBytes(value) {
  const match = String(value).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/)
  if (!match) return 0
  const powers = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }
  return Math.round(Number(match[1]) * powers[match[2]])
}

// Resource board readers. Everything here is best-effort: a missing /proc entry or an
// unreachable Docker socket must degrade the board, never fail the request.
function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function parseMeminfo() {
  const values = {}
  for (const line of readTextFile('/proc/meminfo').split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)/u)
    if (match) values[match[1]] = Number(match[2]) * 1024
  }
  return values
}

function parsePressure(category) {
  const pressure = { some10: 0, some60: 0, some300: 0, full10: 0, full60: 0, full300: 0 }
  for (const line of readTextFile(`/proc/pressure/${category}`).split('\n')) {
    const match = line.match(/^(some|full)\s+avg10=([\d.]+)\s+avg60=([\d.]+)\s+avg300=([\d.]+)/u)
    if (!match) continue
    pressure[`${match[1]}10`] = Number(match[2])
    pressure[`${match[1]}60`] = Number(match[3])
    pressure[`${match[1]}300`] = Number(match[4])
  }
  return pressure
}

// Host-wide, cumulative since boot. The container board adds the per-cgroup counters,
// which is how a memory-starved student container shows up as "killed" rather than "slow".
function hostOomKillCount() {
  const match = readTextFile('/proc/vmstat').match(/^oom_kill\s+(\d+)$/mu)
  return match ? Number(match[1]) : 0
}

function readCounters(file) {
  const counters = {}
  for (const line of readTextFile(file).split('\n')) {
    const [key, value] = line.trim().split(/\s+/u)
    if (key) counters[key] = Number(value) || 0
  }
  return counters
}

let previousCpuSample = null

function sampleCpu() {
  const cpus = os.cpus()
  const idle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0)
  const total = cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0)
  const previous = previousCpuSample
  previousCpuSample = { idle, total }
  const idleDelta = previous ? idle - previous.idle : 0
  const totalDelta = previous ? total - previous.total : 0
  const busy = totalDelta > 0 ? Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100))) : 0
  return { busy, model: String(cpus[0]?.model || 'unknown').trim() }
}

function dockerSocketJson(pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: '/var/run/docker.sock', path: pathname, method: 'GET' }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.setTimeout(4000, () => request.destroy(new Error('docker socket timeout')))
    request.end()
  })
}

// Live per-container memory and swap come straight from cgroup v2. It is cheap, and it is
// the only place the swap budget is visible at all - `docker stats` cannot report swap.
async function containerRuntimeSnapshot() {
  const empty = {
    available: false, reason: '', running: 0, memoryUsedBytes: 0, swapUsedBytes: 0,
    memoryCeilingBytes: 0, swapCeilingBytes: 0, oomKills: 0, unlimited: 0, containers: []
  }
  let list
  try {
    list = await dockerSocketJson('/containers/json')
    if (!Array.isArray(list)) throw new Error('unexpected docker response')
  } catch (error) {
    return { ...empty, reason: error.message || 'docker socket unavailable' }
  }
  const snapshot = { ...empty, available: true, running: list.length }
  for (const entry of list) {
    const scope = `/sys/fs/cgroup/system.slice/docker-${entry.Id}.scope`
    const memoryBytes = Number(readTextFile(`${scope}/memory.current`).trim()) || 0
    const memoryMaxBytes = Number(readTextFile(`${scope}/memory.max`).trim()) || 0
    const swapBytes = Number(readTextFile(`${scope}/memory.swap.current`).trim()) || 0
    const swapMaxBytes = Number(readTextFile(`${scope}/memory.swap.max`).trim()) || 0
    const oomKills = readCounters(`${scope}/memory.events`).oom_kill || 0
    // An unset limit reads back as the literal "max" -> 0, i.e. unlimited. Counting it in the
    // ceiling would invent a budget that does not exist, so track it separately.
    const unlimited = memoryMaxBytes <= 0
    snapshot.memoryUsedBytes += memoryBytes
    snapshot.swapUsedBytes += swapBytes
    snapshot.oomKills += oomKills
    if (unlimited) snapshot.unlimited += 1
    else {
      snapshot.memoryCeilingBytes += memoryMaxBytes
      snapshot.swapCeilingBytes += swapMaxBytes
    }
    snapshot.containers.push({
      name: String(entry.Names?.[0] || entry.Id.slice(0, 12)).replace(/^\//u, ''),
      image: entry.Image,
      memoryBytes,
      memoryMaxBytes,
      swapBytes,
      swapMaxBytes,
      oomKills,
      unlimited
    })
  }
  snapshot.containers.sort((left, right) => right.memoryBytes - left.memoryBytes)
  return snapshot
}

function proxyLocationWithPrefix(location, prefix) {
  if (!location) return location
  try {
    const parsed = new URL(location, config.publicOrigin || 'http://localhost')
    if (parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`)) return location
    if (!parsed.pathname.startsWith('/')) return location
    return `${prefix}${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return location
  }
}

function sameOrigin(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next()
  const origin = req.headers.origin
  if (!origin) return next()
  try {
    if (new URL(origin).host !== req.headers.host) throw new Error('origin mismatch')
  } catch {
    return res.status(403).json({ error: '请求来源校验失败' })
  }
  next()
}

app.use('/lab-api', sameOrigin)
app.use('/lab-api/admin/administrators', auth, adminOnly, administratorRouter())
app.use('/lab-api', publicResourceRouter({ auth, adminOnly, audit }))
app.use('/lab-api', feedbackRouter({ auth, adminOnly, audit }))
app.get('/lab-api/mode', (_req, res) => {
  res.set('X-AILab-Version','3')
  if (config.demo) res.set('X-AILab-Demo-Instance',config.demoInstance)
  res.json({
    demo: config.demo,
    blankDemo: config.blankDemo,
    initialSetup: config.blankDemo && Boolean(findUserByUsername(config.adminUsername)?.must_change_password),
    ...(config.demo && !config.blankDemo ? {sampleAdmin:sampleAdminUsername()} : {})
  })
})
app.use('/lab-api',sectionRouter({auth,adminOnly,cancelExports:cancelSectionExports}))
app.use('/lab-api',courseRouter({auth,adminOnly:[teachingOnly,courseScope],readyStudent:[readyStudent,courseScope],audit,scope:courseScope}))
const teamOptions={auth,adminOnly:teachingOnly,readyStudent,audit,scope:teamScope,...(config.demo ? {git:demoGit}: {})}
app.use('/lab-api', teamRouter(teamOptions))
app.use('/lab-api', teamAssignmentRouter(teamOptions))
app.use('/lab-api', announcementRouter({ auth, adminOnly, audit }))

app.get('/lab-api/health', async (_req, res) => {
  res.json({ ok: true, docker: !config.demo && await dockerReady(), idleMinutes: config.idleMinutes })
})

app.post('/lab-api/auth/login', async (req, res) => {
  const username = normalizeUsername(req.body?.username)
  const time = now()
  const attempts = (loginAttempts.get(username) || []).filter((attemptedAt) => attemptedAt > time - loginWindowMs)
  if (attempts.length >= loginWindowLimit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((attempts[0] + loginWindowMs - time) / 1000))
    res.setHeader('Retry-After', String(retryAfterSeconds))
    return res.status(429).json({ error: `该账号登录过于频繁，请 ${retryAfterSeconds} 秒后再试` })
  }
  attempts.push(time)
  loginAttempts.set(username, attempts)

  const password = String(req.body?.password ?? '')
  const user = findUserByUsername(username)
  const accepted = user && !user.disabled && await verifyPassword(password, user.password_hash)
  const current = accepted && findUserById(user.id)
  if (!current || current.disabled || current.password_hash !== user.password_hash) {
    return res.status(401).json({ error: '用户名或密码错误' })
  }

  const token = randomToken()
  createSession(user.id, token, now() + config.sessionDays * 24 * 60 * 60 * 1000)
  res.cookie(sessionCookie, token, cookieOptions())
  audit(user.id, 'auth.login', user.id)
  res.json({ user: publicUser(user) })
})

app.post('/lab-api/auth/logout', auth, (req, res) => {
  deleteSession(req.sessionToken)
  res.clearCookie(sessionCookie, cookieOptions())
  res.json({ ok: true })
})

app.get('/lab-api/auth/me', auth, (req, res) => {
  res.json({ user: publicUser(req.user) })
})

app.post('/lab-api/auth/change-password', auth, async (req, res) => {
  const newPassword = String(req.body?.newPassword ?? '')
  if (newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: '新密码需为 8–128 个字符' })
  }
  if ((config.blankDemo || req.user.role === 'admin') && req.user.must_change_password && await verifyPassword(newPassword, req.user.password_hash)) {
    return res.status(400).json({ error: '新密码不能与初始密码相同' })
  }
  const passwordHash = await hashPassword(newPassword)
  // A reset or suspension during the asynchronous hash must invalidate this change too.
  const current = sessionUser(req.sessionToken)
  if (!current || current.disabled || current.password_hash !== req.user.password_hash)
    return res.status(401).json({error:'登录已失效，请重新登录'})
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?')
    .run(passwordHash, req.user.id)
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?')
    .run(req.user.id, tokenHash(req.sessionToken))
  audit(req.user.id, 'auth.password_changed', req.user.id)
  res.json({ user: publicUser(findUserById(req.user.id)) })
})

if (config.demo) {
  app.use('/lab-api',demoRouter({auth,readyStudent,adminOnly}))
  // Only account actions that have a local implementation can reach the live router.
  app.use((req,res,next)=>{
    if (!/^\/(lab-api|harness|editor)(\/|$)/i.test(req.path)) return next()
    if (req.method==='POST' && /^\/lab-api\/admin\/users\/(batch|\d+\/reset-password)$/.test(req.path)) return next()
    return res.status(409).json({error:'本地演示未连接云端服务'})
  })
}
app.get('/lab-api/container', auth, readyStudent, async (req, res) => {
  res.json({ container: await stateFor(req.user.id) })
})

app.post('/lab-api/container/initialize', auth, readyStudent, async (req, res) => {
  const container = await initializeContainer(req.user.id)
  audit(req.user.id, 'container.initialize', req.user.id)
  res.json({ container })
})

app.post('/lab-api/container/start', auth, readyStudent, async (req, res) => {
  const container = await startContainer(req.user.id)
  audit(req.user.id, 'container.start', req.user.id)
  res.json({ container })
})

app.get('/lab-api/quota-request', auth, readyStudent, async (req, res) => {
  const requests = db.prepare('SELECT * FROM quota_requests WHERE user_id = ? ORDER BY request_number').all(req.user.id)
  const { weeklyQuota } = getRelaySettings()
  const remaining = await getNewApiStudentQuota(req.user.new_api_user_id).catch(() => null)
  // New API user quota, usage-log quota, and the platform weekly quota all use
  // the same raw unit. quota_per_unit is presentation-only and cancels out in a percentage.
  const percentage = Number.isFinite(remaining) && weeklyQuota > 0
    ? Math.min(100, Math.max(0, Math.round(remaining / weeklyQuota * 100)))
    : null
  res.json({
    policy: { weeklyQuota },
    quota: Number.isFinite(remaining) ? { remaining, percentage } : null,
    requests: requests.map(studentQuotaRequestView)
  })
})

app.get('/lab-api/model-usage', auth, readyStudent, async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
  const pageSize = Math.min(50, Math.max(10, Number.parseInt(req.query.pageSize, 10) || 20))
  const runtime = getRuntimeSettings()
  const modelRoles = new Map()
  const addModel = (name, role) => {
    const normalized = String(name || '').trim()
    if (!normalized) return
    if (!modelRoles.has(normalized)) modelRoles.set(normalized, [])
    if (!modelRoles.get(normalized).includes(role)) modelRoles.get(normalized).push(role)
  }
  addModel(runtime.ANTHROPIC_MODEL, 'Claude Code 默认')
  for (const model of runtime.DSH_MODELS.split(',')) addModel(model, model.trim() === runtime.DSH_MODEL ? 'Harness 默认' : 'Harness 可选')
  const modelNames = [...modelRoles.keys()]
  const { weeklyQuota } = getRelaySettings()
  const [remaining, usage, ratios] = await Promise.all([
    getNewApiStudentQuota(req.user.new_api_user_id),
    getNewApiStudentUsage(req.user.new_api_user_id, { page, pageSize }),
    getNewApiModelRatios(modelNames)
  ])
  const temporaryKeys = db.prepare('SELECT id, new_api_token_id, status, expires_at FROM temporary_keys WHERE user_id = ? ORDER BY id').all(req.user.id)
  const temporaryByToken = new Map(temporaryKeys.map((key) => [Number(key.new_api_token_id), key]))
  // Keep numerator and denominator in their shared raw unit. Applying New API's
  // display conversion to only one side would produce an incorrect percentage.
  const remainingPercentage = Number.isFinite(remaining) && weeklyQuota > 0
    ? Math.min(100, Math.max(0, remaining / weeklyQuota * 100))
    : null
  res.json({
    models: modelNames.map((name) => ({ name, roles: modelRoles.get(name), modelRatio: ratios[name] })),
    quota: { remainingPercentage },
    usage: {
      ...usage,
      page,
      pageSize,
      items: usage.items.map(({ quota, ...item }) => ({
        ...item,
        keyType: temporaryByToken.has(item.tokenId) ? 'temporary' : item.tokenId === req.user.new_api_token_id ? 'container' : 'unknown',
        keyId: temporaryByToken.get(item.tokenId)?.id || null,
        keyLabel: temporaryByToken.has(item.tokenId)
          ? `临时 Key #${temporaryByToken.get(item.tokenId).id}`
          : item.tokenId === req.user.new_api_token_id ? '工作区长期 Key' : '未知 Key',
        weeklyQuotaPercentage: weeklyQuota > 0 ? quota / weeklyQuota * 100 : null
      }))
    }
  })
})

app.get('/lab-api/temporary-key', auth, readyStudent, (req, res) => {
  expireTemporaryKeys(req.user.id)
  const row = db.prepare('SELECT * FROM temporary_keys WHERE user_id = ? AND status = \'active\' ORDER BY id DESC LIMIT 1').get(req.user.id)
  if (row) audit(req.user.id, 'temporary_key.viewed', req.user.id, { keyId: row.id, tokenId: row.new_api_token_id })
  res.json({ key: temporaryKeyView(row, true), settings: getTemporaryKeySettings() })
})

app.post('/lab-api/temporary-key', auth, readyStudent, async (req, res) => {
  expireTemporaryKeys(req.user.id)
  const settings = getTemporaryKeySettings()
  const durationHours = Number(req.body?.durationHours)
  if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > settings.maxHours) {
    return res.status(400).json({ error: `有效期需为 1–${settings.maxHours} 小时` })
  }
  const existing = db.prepare("SELECT * FROM temporary_keys WHERE user_id = ? AND status = 'active' LIMIT 1").get(req.user.id)
  if (existing) return res.status(409).json({ error: '已有有效的临时 Key，请先撤销或等待其过期' })
  if (!req.user.new_api_user_id) return res.status(409).json({ error: '你的模型中转站账号尚未准备好' })
  const expiresAt = now() + durationHours * 60 * 60 * 1000
  let relayToken
  try {
    relayToken = await createNewApiTemporaryToken(req.user.new_api_user_id, expiresAt)
    const result = db.prepare(`INSERT INTO temporary_keys
      (user_id, new_api_token_id, key_encrypted, status, created_at, expires_at)
      VALUES (?, ?, ?, 'active', ?, ?)`).run(
      req.user.id, relayToken.id, encryptSecret(relayToken.key), now(), expiresAt
    )
    const row = db.prepare('SELECT * FROM temporary_keys WHERE id = ?').get(Number(result.lastInsertRowid))
    audit(req.user.id, 'temporary_key.created', req.user.id, { keyId: row.id, tokenId: row.new_api_token_id, durationHours })
    res.status(201).json({ key: temporaryKeyView(row, true), settings })
  } catch (error) {
    if (relayToken) {
      try { await revokeNewApiToken(req.user.new_api_user_id, relayToken.id) } catch {}
    }
    throw error
  }
})

app.delete('/lab-api/temporary-key', auth, readyStudent, async (req, res) => {
  expireTemporaryKeys(req.user.id)
  const row = db.prepare("SELECT * FROM temporary_keys WHERE user_id = ? AND status = 'active' LIMIT 1").get(req.user.id)
  if (!row) return res.status(404).json({ error: '没有有效的临时 Key' })
  await revokeNewApiToken(req.user.new_api_user_id, row.new_api_token_id)
  db.prepare("UPDATE temporary_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'").run(now(), row.id)
  audit(req.user.id, 'temporary_key.revoked', req.user.id, { keyId: row.id, tokenId: row.new_api_token_id })
  res.json({ ok: true })
})

app.post('/lab-api/quota-request', auth, readyStudent, (req, res) => {
  const reason = String(req.body?.reason || '').trim()
  if (reason.length < 10 || reason.length > 500) {
    return res.status(400).json({ error: '申请理由需为 10–500 个字符' })
  }
  const existing = db.prepare('SELECT * FROM quota_requests WHERE user_id = ? ORDER BY request_number').all(req.user.id)
  if (existing.some((request) => ['scheduled', 'pending', 'processing'].includes(request.status))) {
    return res.status(409).json({ error: '已有申请正在处理中，请等待审核结果' })
  }
  const requestNumber = (existing.at(-1)?.request_number || 0) + 1
  const firstRequest = !existing.some((request) => request.status !== 'withdrawn')
  const policy = getRelaySettings()
  const requestedAmount = firstRequest
    ? Math.max(1, Math.round(policy.weeklyQuota * policy.firstBonusPercent / 100))
    : null
  const dueAt = firstRequest ? now() + policy.firstBonusDelayMinutes * 60_000 : null
  const status = firstRequest ? 'scheduled' : 'pending'
  try {
    const result = db.prepare(`INSERT INTO quota_requests
      (user_id, request_number, reason, status, requested_amount, due_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(req.user.id, requestNumber, reason, status, requestedAmount, dueAt, now())
    const request = db.prepare('SELECT * FROM quota_requests WHERE id = ?').get(Number(result.lastInsertRowid))
    audit(req.user.id, 'quota.requested', req.user.id, { requestNumber, reason, requestedAmount, dueAt })
    void notifyStudentRequest('quota', { user: req.user, request })
    res.status(201).json({ request: studentQuotaRequestView(request), policy: { weeklyQuota: policy.weeklyQuota } })
  } catch (error) {
    if (/UNIQUE constraint/.test(error.message)) return res.status(409).json({ error: '该次加额申请已提交' })
    throw error
  }
})

app.patch('/lab-api/quota-request/:id', auth, readyStudent, (req, res) => {
  const request = db.prepare('SELECT * FROM quota_requests WHERE id=? AND user_id=?').get(Number(req.params.id), req.user.id)
  if (!request) return res.status(404).json({ error: '额度申请不存在' })
  if (!['scheduled', 'pending'].includes(request.status)) return res.status(409).json({ error: '申请已开始处理或已结束，不能修改' })
  const reason = String(req.body?.reason || '').trim()
  if (reason.length < 10 || reason.length > 500) return res.status(400).json({ error: '申请理由需为 10–500 个字符' })
  db.prepare("UPDATE quota_requests SET reason=? WHERE id=? AND status IN ('scheduled','pending')").run(reason, request.id)
  audit(req.user.id, 'quota.request_updated', req.user.id, { requestId: request.id })
  res.json({ request: studentQuotaRequestView(db.prepare('SELECT * FROM quota_requests WHERE id=?').get(request.id)) })
})

app.delete('/lab-api/quota-request/:id', auth, readyStudent, (req, res) => {
  const request = db.prepare('SELECT * FROM quota_requests WHERE id=? AND user_id=?').get(Number(req.params.id), req.user.id)
  if (!request) return res.status(404).json({ error: '额度申请不存在' })
  const result = db.prepare("UPDATE quota_requests SET status='withdrawn' WHERE id=? AND status IN ('scheduled','pending')").run(request.id)
  if (!result.changes) return res.status(409).json({ error: '申请已开始处理或已结束，不能撤回' })
  audit(req.user.id, 'quota.request_withdrawn', req.user.id, { requestId: request.id })
  res.json({ ok: true })
})

app.post('/lab-api/container/stop', auth, readyStudent, async (req, res) => {
  const container = await stopContainer(req.user.id)
  audit(req.user.id, 'container.stop', req.user.id)
  res.json({ container })
})

app.post('/lab-api/container/harness/start', auth, readyStudent, async (req, res) => {
  try {
    const harness = await startHarness(req.user.id)
    audit(req.user.id, 'container.harness_start', req.user.id)
    res.json({ harness })
  } catch (error) {
    if (error.code === 'CONTAINER_NOT_RUNNING') return res.status(409).json({ error: error.message })
    if (error.code === 'HARNESS_START_TIMEOUT') return res.status(503).json({ error: error.message })
    throw error
  }
})

app.delete('/lab-api/container', auth, readyStudent, async (req, res) => {
  const container = await destroyContainer(req.user.id)
  audit(req.user.id, 'container.destroy', req.user.id, { workspacePreserved: true })
  res.json({ container })
})

app.use('/harness', auth, readyStudent, async (req, res) => {
  const target = await harnessTarget(req.user.id)
  req.harnessTarget = target
  req.url = req.originalUrl.slice('/harness'.length) || '/'
  touchActivity(req.user.id)
  harnessProxy.web(req, res, { target })
})

app.use('/editor', auth, readyStudent, async (req, res) => {
  const target = await editorTarget(req.user.id)
  req.editorTarget = target
  req.url = req.originalUrl.slice('/editor'.length) || '/'
  touchActivity(req.user.id)
  editorProxy.web(req, res, { target })
})

app.get('/lab-api/admin/users', auth, adminOnly, async (_req, res) => {
  const rows = db.prepare("SELECT * FROM users WHERE role = 'student' ORDER BY created_at DESC").all()
  let usageError = null
  const [containerStates, usedQuotas] = await Promise.all([
    statesFor(rows.map((row) => row.id)),
    getNewApiStudentsUsedQuota(rows.map((row) => row.new_api_user_id)).catch(() => {
      usageError = '累计已用额度暂时无法读取，请稍后刷新'
      return new Map()
    })
  ])
  const users = rows.map((row) => ({
    ...publicUser(row),
    relay: {
      userId: row.new_api_user_id,
      username: row.new_api_username,
      tokenId: row.new_api_token_id,
      usedQuota: usedQuotas.get(row.new_api_user_id) ?? null,
      provisionedAt: row.model_provisioned_at
    },
    container: containerStates.get(row.id)
  }))
  res.json({ users, usageError, imageVersions: config.imageVersions, defaultImageVersion: config.defaultStudentImageVersion })
})

app.get('/lab-api/admin/resources', auth, adminOnly, async (_req, res) => {
  const meminfo = parseMeminfo()
  const cpu = sampleCpu()
  const cpuCount = os.cpus().length
  const load = os.loadavg()
  // MemAvailable, not MemFree: Linux deliberately parks page cache in "free" memory, so
  // os.freemem() reports the host as almost full while it still has tens of GB to hand out.
  const memoryTotal = meminfo.MemTotal || os.totalmem()
  const memoryAvailable = meminfo.MemAvailable ?? os.freemem()
  const swapTotal = meminfo.SwapTotal || 0
  const swapFree = meminfo.SwapFree || 0

  let diskTotal = 0
  let diskFree = 0
  let inodeTotal = 0
  let inodeFree = 0
  try {
    const disk = fs.statfsSync(config.dataDir)
    diskTotal = disk.blocks * disk.bsize
    diskFree = disk.bavail * disk.bsize
    inodeTotal = disk.files
    inodeFree = disk.ffree
  } catch { /* unreadable mount: report zeroes rather than failing the board */ }

  const containers = db.prepare(`SELECT
    count(*) managed,
    sum(CASE WHEN status = 'running' THEN 1 ELSE 0 END) running,
    sum(CASE WHEN status = 'stopped' THEN 1 ELSE 0 END) stopped
    FROM containers WHERE status != 'missing'`).get()
  const missing = db.prepare("SELECT count(*) count FROM containers WHERE status = 'missing'").get()
  const perContainerMemory = dockerMemoryBytes(config.containerMemory)
  const runtime = await containerRuntimeSnapshot()
  // A student container keeps whatever --memory it was created with; changing .env only
  // affects containers created afterwards. Surface that drift instead of hiding it.
  const driftedLimits = perContainerMemory > 0
    ? runtime.containers.filter((item) => item.name.startsWith('vibe-student-') && item.memoryMaxBytes !== perContainerMemory).length
    : 0

  res.json({
    generatedAt: Date.now(),
    host: {
      hostname: os.hostname(),
      uptimeSeconds: os.uptime(),
      cpuCount,
      cpuModel: cpu.model,
      cpuBusy: cpu.busy,
      load,
      memory: {
        total: memoryTotal,
        used: Math.max(0, memoryTotal - memoryAvailable),
        available: memoryAvailable,
        free: meminfo.MemFree ?? os.freemem(),
        cached: (meminfo.Cached || 0) + (meminfo.SReclaimable || 0),
        buffers: meminfo.Buffers || 0
      },
      swap: {
        total: swapTotal,
        used: Math.max(0, swapTotal - swapFree),
        free: swapFree
      },
      pressure: parsePressure('memory'),
      oomKills: hostOomKillCount(),
      disk: {
        total: diskTotal,
        used: Math.max(0, diskTotal - diskFree),
        free: diskFree,
        inodeTotal,
        inodeUsed: Math.max(0, inodeTotal - inodeFree),
        inodeFree
      }
    },
    containers: {
      managed: containers.managed || 0,
      running: containers.running || 0,
      stopped: containers.stopped || 0,
      missing: missing.count || 0,
      cpuLimit: config.containerCpu,
      memoryLimit: config.containerMemory,
      memoryLimitBytes: perContainerMemory,
      runningMemoryLimitBytes: (containers.running || 0) * perContainerMemory,
      driftedLimits,
      runtime
    }
  })
})

app.get('/lab-api/admin/token-stats', auth, adminOnly, async (req, res) => {
  const startMs = Number(req.query.start)
  const endMs = Number(req.query.end)
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs || endMs - startMs > MAX_TOKEN_STATS_RANGE_MS) {
    return res.status(400).json({ error: '请提供有效的时间范围（最长 366 天）' })
  }
  try {
    const stats = await getNewApiTokenStats(startMs, endMs)
    // Map New API user ids back to platform usernames for a readable breakdown.
    const rows = db.prepare(
      'SELECT username, display_name, new_api_user_id FROM users WHERE new_api_user_id IS NOT NULL'
    ).all()
    const accounts = new Map(rows.map((row) => [row.new_api_user_id, { username: row.username, displayName: row.display_name }]))
    stats.byUser = stats.byUser
      .map((item) => {
        const account = accounts.get(item.userId) || null
        return { ...item, username: account?.username || null, displayName: account?.displayName || null }
      })
      .sort((left, right) => right.totalTokens - left.totalTokens)
    stats.byModel = stats.byModel.sort((left, right) => right.totalTokens - left.totalTokens)
    res.json(stats)
  } catch (error) {
    res.status(500).json({ error: error.message || '无法读取 Token 用量统计' })
  }
})

app.get('/lab-api/admin/runtime-settings', auth, adminOnly, (_req, res) => {
  const managedContainers = db.prepare("SELECT count(*) count FROM containers WHERE status != 'missing'").get().count
  res.json({ settings: getRuntimeSettings(), managedContainers })
})

app.put('/lab-api/admin/runtime-settings', auth, adminOnly, (req, res) => {
  const attribution = String(req.body?.CLAUDE_CODE_ATTRIBUTION_HEADER ?? '')
  const disableBetas = String(req.body?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ?? '')
  const model = String(req.body?.ANTHROPIC_MODEL ?? '').trim()
  const dshModel = String(req.body?.DSH_MODEL ?? '').trim()
  const dshModels = String(req.body?.DSH_MODELS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  const dshDisabledModels = String(req.body?.DSH_DISABLED_MODELS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  const containerHttpProxy = String(req.body?.CONTAINER_HTTP_PROXY ?? '').trim()
  const containerNoProxy = String(req.body?.CONTAINER_NO_PROXY ?? '').trim()
  if (!['0', '1'].includes(attribution)) return res.status(400).json({ error: '归因 Header 配置只能为 0 或 1' })
  if (!['0', '1'].includes(disableBetas)) return res.status(400).json({ error: '实验性 Beta 配置只能为 0 或 1' })
  if (!/^[A-Za-z0-9._:/-]{1,100}$/.test(model)) return res.status(400).json({ error: 'Anthropic 模型名称格式无效' })
  if (!/^[A-Za-z0-9._:/-]{1,100}$/.test(dshModel)) return res.status(400).json({ error: 'DeepSeek Harness 模型名称格式无效' })
  if (!dshModels.length || dshModels.some((value) => !/^[A-Za-z0-9._:/-]{1,100}$/.test(value))) {
    return res.status(400).json({ error: 'DeepSeek Harness 可选模型必须是最多 20 个以逗号分隔的有效名称' })
  }
  if (dshDisabledModels.length > 20 || dshDisabledModels.some((value) => !/^[A-Za-z0-9._:/-]{1,100}$/.test(value))) {
    return res.status(400).json({ error: 'DeepSeek Harness 禁用模型必须是最多 20 个以逗号分隔的有效名称' })
  }
  try {
    const proxy = containerHttpProxy && new URL(containerHttpProxy)
    if (proxy && (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password)) throw new Error()
  } catch {
    return res.status(400).json({ error: '容器代理必须是无凭据的 http:// 或 https:// 地址' })
  }
  if (!containerNoProxy || containerNoProxy.length > 1000 || !/^[A-Za-z0-9.*_:,\-[\]]+$/.test(containerNoProxy)) {
    return res.status(400).json({ error: '代理绕过列表格式无效' })
  }
  if (!dshModels.includes(dshModel)) dshModels.unshift(dshModel)
  const uniqueDshModels = [...new Set(dshModels)]
  if (uniqueDshModels.length > 20) return res.status(400).json({ error: 'DeepSeek Harness 可选模型不能超过 20 个' })
  const settings = updateRuntimeSettings({
    CLAUDE_CODE_ATTRIBUTION_HEADER: attribution,
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: disableBetas,
    ANTHROPIC_MODEL: model,
    DSH_MODEL: dshModel,
    DSH_MODELS: uniqueDshModels.join(','),
    DSH_DISABLED_MODELS: [...new Set(dshDisabledModels)].join(','),
    CONTAINER_HTTP_PROXY: containerHttpProxy,
    CONTAINER_NO_PROXY: containerNoProxy
  })
  audit(req.user.id, 'admin.runtime_settings_updated', null, settings)
  res.json({ settings })
})

app.get('/lab-api/admin/relay-settings', auth, adminOnly, (_req, res) => {
  res.json({ settings: getRelaySettings() })
})

app.put('/lab-api/admin/relay-settings', auth, adminOnly, (req, res) => {
  const weeklyQuota = relayQuota(req.body?.weeklyQuota)
  const firstBonusPercent = Number(req.body?.firstBonusPercent)
  const firstBonusDelayMinutes = Number(req.body?.firstBonusDelayMinutes)
  if (weeklyQuota === null || !Number.isInteger(firstBonusPercent) || firstBonusPercent < 1 || firstBonusPercent > 100 ||
      !Number.isInteger(firstBonusDelayMinutes) || firstBonusDelayMinutes < 1 || firstBonusDelayMinutes > 1440) {
    return res.status(400).json({ error: '额度策略参数无效' })
  }
  const settings = updateRelaySettings({ weeklyQuota, firstBonusPercent, firstBonusDelayMinutes })
  audit(req.user.id, 'admin.relay_settings_updated', null, settings)
  res.json({ settings })
})

app.get('/lab-api/admin/temporary-key-settings', auth, adminOnly, (_req, res) => {
  res.json({ settings: getTemporaryKeySettings() })
})

app.put('/lab-api/admin/temporary-key-settings', auth, adminOnly, (req, res) => {
  try {
    const settings = updateTemporaryKeySettings({ maxHours: req.body?.maxHours })
    audit(req.user.id, 'admin.temporary_key_settings_updated', null, settings)
    res.json({ settings })
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
})

app.get('/lab-api/admin/temporary-keys', auth, adminOnly, (_req, res) => {
  expireTemporaryKeys()
  const rows = db.prepare(`SELECT k.*, u.username, u.display_name
    FROM temporary_keys k JOIN users u ON u.id = k.user_id
    ORDER BY k.created_at DESC LIMIT 500`).all()
  res.json({ keys: rows.map((row) => ({
    ...temporaryKeyView(row), username: row.username, displayName: row.display_name
  })) })
})

app.post('/lab-api/admin/temporary-keys/:id/revoke', auth, adminOnly, async (req, res) => {
  const row = db.prepare('SELECT k.*, u.new_api_user_id FROM temporary_keys k JOIN users u ON u.id = k.user_id WHERE k.id = ?').get(Number(req.params.id))
  if (!row) return res.status(404).json({ error: '临时 Key 不存在' })
  if (row.status === 'active') {
    await revokeNewApiToken(row.new_api_user_id, row.new_api_token_id)
    db.prepare("UPDATE temporary_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'").run(now(), row.id)
    audit(req.user.id, 'admin.temporary_key_revoked', row.user_id, { keyId: row.id, tokenId: row.new_api_token_id })
  }
  res.json({ key: temporaryKeyView(db.prepare('SELECT * FROM temporary_keys WHERE id = ?').get(row.id)) })
})

app.get('/lab-api/admin/quota-requests', auth, adminOnly, (_req, res) => {
  const rows = db.prepare(`SELECT q.*, u.username, u.display_name FROM quota_requests q
    JOIN users u ON u.id = q.user_id ORDER BY
    CASE q.status WHEN 'pending' THEN 0 WHEN 'scheduled' THEN 1 ELSE 2 END, q.created_at DESC`).all()
  res.json({ requests: rows.map(quotaRequestView) })
})

app.post('/lab-api/admin/quota-requests/:id/review', auth, adminOnly, async (req, res) => {
  const request = db.prepare(`SELECT q.*, u.new_api_user_id FROM quota_requests q
    JOIN users u ON u.id = q.user_id WHERE q.id = ?`).get(Number(req.params.id))
  if (!request) return res.status(404).json({ error: '额度申请不存在' })
  if (request.due_at !== null || request.status !== 'pending') {
    return res.status(409).json({ error: '只有待人工审核的申请可以审批' })
  }
  const decision = String(req.body?.decision || '')
  if (decision === 'reject') {
    db.prepare("UPDATE quota_requests SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE id = ?")
      .run(req.user.id, now(), request.id)
    audit(req.user.id, 'quota.request_rejected', request.user_id, { requestId: request.id })
  } else if (decision === 'approve') {
    const amount = relayQuota(req.body?.amount)
    if (amount === null || amount === 0) return res.status(400).json({ error: '批准额度需为正整数' })
    const claimed = db.prepare("UPDATE quota_requests SET status='processing' WHERE id=? AND status='pending'").run(request.id)
    if (!claimed.changes) return res.status(409).json({ error: '申请已开始处理或已结束' })
    try {
      await addNewApiUserQuota(request.new_api_user_id, amount)
    } catch (error) {
      db.prepare("UPDATE quota_requests SET status='pending' WHERE id=? AND status='processing'").run(request.id)
      throw error
    }
    db.prepare(`UPDATE quota_requests SET status = 'approved', requested_amount = ?, granted_amount = ?,
      reviewed_by = ?, reviewed_at = ? WHERE id = ?`).run(amount, amount, req.user.id, now(), request.id)
    audit(req.user.id, 'quota.request_approved', request.user_id, { requestId: request.id, amount })
  } else {
    return res.status(400).json({ error: '审批决定无效' })
  }
  res.json({ request: quotaRequestView(db.prepare('SELECT * FROM quota_requests WHERE id = ?').get(request.id)) })
})

app.post('/lab-api/admin/relay/quota/batch', auth, adminOnly, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : [])
    .map(Number).filter(Number.isInteger))]
  const quota = relayQuota(req.body?.quota)
  if (!ids.length || ids.length > 200 || quota === null) {
    return res.status(400).json({ error: '批量额度参数无效；每次可选择 1–200 名学生' })
  }
  const targets = ids.map(findUserById).filter((user) => user?.role === 'student')
  const existingIds = new Set(targets.map((target) => target.id))
  const results = await setNewApiUsersQuota(targets.map((target) => ({
    id: target.id,
    userId: target.new_api_user_id
  })), quota)
  for (const id of ids) {
    if (!existingIds.has(id)) results.push({ id, ok: false, error: '学生不存在' })
  }
  audit(req.user.id, 'admin.batch_relay_quota_updated', null, {
    userIds: ids,
    quota,
    success: results.filter((item) => item.ok).length
  })
  res.json({ quota, results })
})

app.get('/lab-api/admin/users/:id/details', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  const relay = await getNewApiStudentInfo(target.new_api_user_id, target.new_api_token_id)
  res.json({
    user: publicUser(target),
    relay: {
      local: {
        userId: target.new_api_user_id,
        username: target.new_api_username,
        tokenId: target.new_api_token_id,
        provisionedAt: target.model_provisioned_at,
        encryptedKeyStored: Boolean(target.api_key_encrypted)
      },
      operator: {
        userId: config.newApiServiceUserId,
        username: config.newApiServiceUsername
      },
      live: relay
    }
  })
})

app.patch('/lab-api/admin/users/:id', auth, adminOnly, (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  const displayName = String(req.body?.displayName || '').trim()
  if (!displayName || displayName.length > 50) return res.status(400).json({ error: '姓名需为 1–50 个字符' })
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, target.id)
  audit(req.user.id, 'admin.student_updated', target.id, { displayName })
  res.json({ user: publicUser(findUserById(target.id)) })
})

app.post('/lab-api/admin/users/:id/relay/quota', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  const quota = relayQuota(req.body?.quota)
  if (quota === null) {
    return res.status(400).json({ error: '中转站额度需为 0–2147483647 的整数' })
  }
  await setNewApiUserQuota(target.new_api_user_id, quota)
  audit(req.user.id, 'admin.relay_quota_updated', target.id, { quota })
  res.json({ relay: await getNewApiStudentInfo(target.new_api_user_id, target.new_api_token_id) })
})

app.post('/lab-api/admin/users/:id/relay/status', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: '中转站状态参数无效' })
  await setNewApiUserEnabled(target.new_api_user_id, req.body.enabled)
  audit(req.user.id, 'admin.relay_status_updated', target.id, { enabled: req.body.enabled })
  res.json({ relay: await getNewApiStudentInfo(target.new_api_user_id, target.new_api_token_id) })
})

app.post('/lab-api/admin/users/batch', auth, adminOnly, async (req, res) => {
  const targetSection = sectionFor(req.user,req.body?.sectionId,true)
  const input = Array.isArray(req.body?.users) ? req.body.users : []
  if (!input.length || input.length > 200) {
    return res.status(400).json({ error: '每次请输入 1–200 个账号' })
  }
  const seen = new Set()
  const prepared = []
  for (const entry of input) {
    const username = normalizeUsername(entry.username)
    const displayName = String(entry.displayName || username).trim().slice(0, 50)
    const password = String(entry.password || randomPassword())
    if (!validUsername(username)) {
      return res.status(400).json({ error: `账号 ${username || '(空)'} 格式无效，只支持 3–32 位字母、数字、点、横线和下划线` })
    }
    if (seen.has(username) || findUserByUsername(username)) {
      return res.status(409).json({ error: `账号 ${username} 已存在或重复` })
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: `账号 ${username} 的密码需为 8–128 个字符` })
    }
    seen.add(username)
    prepared.push({ username, displayName, password, passwordHash: await hashPassword(password) })
  }

  const { weeklyQuota } = getRelaySettings()
  res.status(200)
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()
  const send = (event) => res.write(`${JSON.stringify(event)}\n`)
  let completed = 0
  send({ type: 'progress', completed, total: prepared.length })
  try {
    const relayAccounts = config.demo ? prepared.map(()=>({})) : await provisionNewApiStudents(prepared, {
      initialQuota: weeklyQuota,
      onProgress: () => {
        completed++
        send({ type: 'progress', completed, total: prepared.length })
      }
    })
    const created = []
    db.exec('BEGIN IMMEDIATE')
    try {
      const statement = db.prepare(`INSERT INTO users
        (username, display_name, password_hash, role, disabled, must_change_password, created_at,
         new_api_user_id, new_api_username, new_api_token_id, api_key_encrypted, model_provisioned_at,
         image_channel, image_version)
        VALUES (?, ?, ?, 'student', 0, 1, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (let index = 0; index < prepared.length; index++) {
        const entry = prepared[index]
        const relay = relayAccounts[index]
        const time = now()
        const result = statement.run(
          entry.username, entry.displayName, entry.passwordHash, time,
          relay.newApiUserId ?? null, relay.newApiUsername ?? null, relay.newApiTokenId ?? null,
          config.demo ? null : encryptSecret(relay.apiKey), config.demo ? null : time,
          config.defaultStudentImageVersion === 'stable' ? 'stable' : 'canary', config.defaultStudentImageVersion
        )
        enroll(targetSection.id,Number(result.lastInsertRowid))
        if (config.demo) db.prepare('UPDATE users SET teamwork_enabled=1 WHERE id=?').run(result.lastInsertRowid)
        created.push({
          id: Number(result.lastInsertRowid), username: entry.username,
          displayName: entry.displayName, password: entry.password, modelProvisioned: !config.demo
        })
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      let cleanupFailures = 0
      for (const relay of config.demo ? [] : relayAccounts) {
        try {
          await deleteNewApiUser(relay.newApiUserId)
        } catch {
          cleanupFailures++
        }
      }
      if (cleanupFailures) {
        throw new Error(`${error.message}；补偿清理又失败 ${cleanupFailures} 个账号，请联系管理员检查中转站`)
      }
      throw error
    }
    audit(req.user.id, 'admin.users_created', null, {
      sectionId: targetSection.id, count: created.length,
      userIds: created.map((item) => item.id),
      initialQuota: weeklyQuota,
      imageVersion: config.defaultStudentImageVersion
    })
    send({ type: 'complete', users: created })
  } catch (error) {
    console.error(error)
    send({ type: 'error', error: error.message || '批量创建失败' })
  } finally {
    res.end()
  }
})

app.post('/lab-api/admin/users/:id/reset-password', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  const password = String(req.body?.password || randomPassword())
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: '密码需为 8–128 个字符' })
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?')
    .run(await hashPassword(password), target.id)
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id)
  audit(req.user.id, 'admin.password_reset', target.id)
  res.json({ username: target.username, password })
})

async function deleteStudentFully(target, actorId) {
  return withTeamLock(() => deleteStudentFullyLocked(target, actorId))
}

async function deleteStudentFullyLocked(target, actorId) {
  await teamKeys.disableForUser(target.id)
  // Lock the student out before beginning multi-system cleanup. If Docker or
  // New API cleanup fails, the visible account remains disabled so an admin
  // can safely retry instead of leaving a partially active account behind.
  db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(target.id)
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id)
  await purgeWorkspace(target.id)
  const relayCleanup = await deleteNewApiStudentResources(target.new_api_user_id, target.new_api_token_id)
  audit(actorId, 'admin.user_deleted', target.id, {
    username: target.username,
    workspacePurged: true,
    relayAccountDeleted: relayCleanup.deleted,
    relayAccountAlreadyMissing: relayCleanup.alreadyMissing
  })
  transaction(() => {
    removeMember(target.id, true)
    db.prepare("DELETE FROM users WHERE id = ? AND role = 'student'").run(target.id)
  })
}

app.post('/lab-api/admin/users/batch-action', auth, adminOnly, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).map(Number).filter(Number.isInteger))]
  const action = String(req.body?.action || '')
  const allowed = new Set(['start', 'stop', 'destroy', 'recreate', 'set_image_version', 'purge_workspace', 'enable', 'disable', 'delete_account'])
  if (!ids.length || ids.length > 200 || !allowed.has(action)) return res.status(400).json({ error: '批量操作参数无效' })
  if (action === 'purge_workspace' && req.body?.confirm !== 'PURGE') {
    return res.status(400).json({ error: '清空工作区需要输入 PURGE 确认' })
  }
  if (action === 'delete_account' && req.body?.confirm !== 'DELETE') {
    return res.status(400).json({ error: '彻底删除账号需要输入 DELETE 确认' })
  }
  const imageVersion = String(req.body?.imageVersion || '')
  if (action === 'set_image_version' && !config.imageVersions.some((entry) => entry.id === imageVersion)) {
    return res.status(400).json({ error: '目标镜像版本不在服务器配置目录中' })
  }
  const targets = ids.map(findUserById).filter((user) => user?.role === 'student')
  const results = []
  for (const target of targets) {
    try {
      if (action === 'start') await startContainer(target.id)
      if (action === 'stop') await stopContainer(target.id)
      if (action === 'destroy') await destroyContainer(target.id)
      if (action === 'recreate') await recreateContainer(target.id)
      if (action === 'set_image_version') db.prepare('UPDATE users SET image_version = ? WHERE id = ?').run(imageVersion, target.id)
      if (action === 'purge_workspace') await purgeWorkspace(target.id)
      if (action === 'enable') {
        await setNewApiUserEnabled(target.new_api_user_id, true)
        db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(target.id)
      }
      if (action === 'disable') {
        await withTeamLock(async () => {
          await teamKeys.disableForUser(target.id)
          await setNewApiUserEnabled(target.new_api_user_id, false)
          db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(target.id)
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id)
        })
        await stopContainer(target.id)
      }
      if (action === 'delete_account') await deleteStudentFully(target, req.user.id)
      results.push({ id: target.id, ok: true })
    } catch (error) {
      results.push({ id: target.id, ok: false, error: error.message })
    }
  }
  audit(req.user.id, `admin.batch_${action}`, null, { userIds: ids, imageVersion: action === 'set_image_version' ? imageVersion : undefined, success: results.filter((item) => item.ok).length })
  res.json({ results })
})

app.delete('/lab-api/admin/users/:id/workspace', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  if (String(req.body?.confirm) !== target.username) return res.status(400).json({ error: '确认账号不匹配' })
  await purgeWorkspace(target.id)
  audit(req.user.id, 'admin.workspace_purged', target.id)
  res.json({ ok: true })
})

app.delete('/lab-api/admin/users/:id', auth, adminOnly, async (req, res) => {
  const target = findUserById(Number(req.params.id))
  if (!target || target.role !== 'student') return res.status(404).json({ error: '学生不存在' })
  if (String(req.body?.confirm) !== target.username) return res.status(400).json({ error: '请输入学生账号以确认彻底删除' })
  await deleteStudentFully(target, req.user.id)
  res.json({ ok: true })
})

app.get('/lab-api/admin/logs', auth, adminOnly, (_req, res) => {
  const logs = db.prepare(`
    SELECT l.*, a.username actor_username, t.username target_username
    FROM audit_logs l
    LEFT JOIN users a ON a.id = l.actor_id
    LEFT JOIN users t ON t.id = l.target_id
    ORDER BY l.created_at DESC LIMIT 100
  `).all().map((row) => ({
    id: row.id,
    action: row.action,
    actor: row.actor_username,
    target: row.target_username,
    details: row.details ? JSON.parse(row.details) : null,
    createdAt: row.created_at
  }))
  res.json({ logs })
})

app.use('/lab-api', (_req, res) => res.status(404).json({ error: '接口不存在' }))

if (fs.existsSync(distDir)) {
  if (config.demo) app.get(['/', '/index.html'], (_req,res) => {
    res.set('Cache-Control','no-store').sendFile(path.join(distDir,'index.html'))
  })
  app.use(express.static(distDir, { index: false, maxAge: '1h' }))
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next()
    res.sendFile(path.join(distDir, 'index.html'))
  })
}

app.use((error, _req, res, _next) => {
  const status = Number(error.status) || 500
  if (status>=500) console.error(error)
  res.status(status).json({ error: status < 500 ? error.message : '服务器操作失败，请稍后重试' })
})

editorProxy.on('proxyReq', (proxyRequest, request) => {
  if (request.editorTarget && request.headers.origin) proxyRequest.setHeader('origin', request.editorTarget)
})

editorProxy.on('proxyReqWs', (proxyRequest, request) => {
  if (request.editorTarget && request.headers.origin) proxyRequest.setHeader('origin', request.editorTarget)
})

editorProxy.on('proxyRes', (proxyResponse) => {
  // VS Code renders image/PDF previews in a same-origin webview iframe.
  // The platform-wide DENY header would block that nested editor document.
  delete proxyResponse.headers['x-frame-options']
  proxyResponse.headers['x-frame-options'] = 'SAMEORIGIN'
  proxyResponse.headers.location = proxyLocationWithPrefix(proxyResponse.headers.location, '/editor')
})

editorProxy.on('error', (error, _req, resOrSocket) => {
  console.error('[editor proxy]', error.message)
  if (typeof resOrSocket?.writeHead === 'function') {
    if (!resOrSocket.headersSent) resOrSocket.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    resOrSocket.end('编辑器正在启动，请几秒后刷新页面。')
  } else {
    resOrSocket?.destroy()
  }
})

harnessProxy.on('proxyReq', (proxyRequest, request) => {
  if (request.harnessTarget && request.headers.origin) proxyRequest.setHeader('origin', request.harnessTarget)
})

harnessProxy.on('proxyReqWs', (proxyRequest, request) => {
  if (request.harnessTarget && request.headers.origin) proxyRequest.setHeader('origin', request.harnessTarget)
})

harnessProxy.on('proxyRes', (proxyResponse) => {
  proxyResponse.headers.location = proxyLocationWithPrefix(proxyResponse.headers.location, '/harness')
})

harnessProxy.on('error', (error, _req, resOrSocket) => {
  console.error('[harness proxy]', error.message)
  if (typeof resOrSocket?.writeHead === 'function') {
    if (!resOrSocket.headersSent) resOrSocket.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    resOrSocket.end('Harness Web 正在启动，请几秒后刷新页面。')
  } else {
    resOrSocket?.destroy()
  }
})

server.on('upgrade', async (request, socket, head) => {
  if (config.demo) return socket.destroy()
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
    if (url.pathname === '/harness' || url.pathname.startsWith('/harness/')) {
      const token = parseCookies(request.headers.cookie)[sessionCookie]
      const user = sessionUser(token)
      if (!user || user.disabled || user.role !== 'student' || user.must_change_password) return socket.destroy()
      const target = await harnessTarget(user.id)
      request.harnessTarget = target
      request.url = `${url.pathname.slice('/harness'.length) || '/'}${url.search}`
      touchActivity(user.id)
      activeWorkspaceSockets.set(user.id, (activeWorkspaceSockets.get(user.id) || 0) + 1)
      socket.once('close', () => {
        const remaining = (activeWorkspaceSockets.get(user.id) || 1) - 1
        if (remaining > 0) activeWorkspaceSockets.set(user.id, remaining)
        else activeWorkspaceSockets.delete(user.id)
      })
      return harnessProxy.ws(request, socket, head, { target })
    }
    if (url.pathname === '/editor' || url.pathname.startsWith('/editor/')) {
      const token = parseCookies(request.headers.cookie)[sessionCookie]
      const user = sessionUser(token)
      if (!user || user.disabled || user.role !== 'student' || user.must_change_password) return socket.destroy()
      const target = await editorTarget(user.id)
      request.editorTarget = target
      request.url = `${url.pathname.slice('/editor'.length) || '/'}${url.search}`
      touchActivity(user.id)
      activeWorkspaceSockets.set(user.id, (activeWorkspaceSockets.get(user.id) || 0) + 1)
      socket.once('close', () => {
        const remaining = (activeWorkspaceSockets.get(user.id) || 1) - 1
        if (remaining > 0) activeWorkspaceSockets.set(user.id, remaining)
        else activeWorkspaceSockets.delete(user.id)
      })
      return editorProxy.ws(request, socket, head, { target })
    }
    if (url.pathname !== '/ws/terminal') return socket.destroy()
    const token = parseCookies(request.headers.cookie)[sessionCookie]
    const user = sessionUser(token)
    if (!user || user.disabled || user.role !== 'student' || user.must_change_password) return socket.destroy()
    const container = await stateFor(user.id)
    if (container.status !== 'running') return socket.destroy()
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.user = user
      ws.terminalSize = {
        cols: terminalDimension(url.searchParams.get('cols'), 80, 2, 500),
        rows: terminalDimension(url.searchParams.get('rows'), 24, 1, 200)
      }
      wss.emit('connection', ws, request)
    })
  } catch {
    socket.destroy()
  }
})

wss.on('connection', (ws) => {
  const userId = ws.user.id
  let terminal
  let lastTouch = 0
  const touch = () => {
    if (now() - lastTouch > 10_000) {
      touchActivity(userId)
      lastTouch = now()
    }
  }
  touch()

  const send = (type, data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data }))
  }
  try {
    terminal = openTerminal(userId, ws.terminalSize.cols, ws.terminalSize.rows)
  } catch (error) {
    send('error', error.message)
    return ws.close(1011)
  }
  terminal.onData((data) => { touch(); send('output', data) })
  terminal.onExit(() => {
    send('exit', '终端会话已结束')
    if (ws.readyState === WebSocket.OPEN) ws.close(1000)
  })
  ws.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString())
      if (message.type === 'input' && typeof message.data === 'string' && message.data.length <= 16_384) {
        touch()
        terminal.write(message.data)
      } else if (message.type === 'resize') {
        const cols = terminalDimension(message.cols, 0, 2, 500)
        const rows = terminalDimension(message.rows, 0, 1, 200)
        if (cols && rows && (terminal.cols !== cols || terminal.rows !== rows)) {
          terminal.resize(cols, rows)
          touch()
        }
      }
    } catch {}
  })
  const closeTerminal = () => {
    try { terminal.kill() } catch {}
  }
  ws.once('close', closeTerminal)
  ws.once('error', closeTerminal)
})

setInterval(() => cleanupSessions(), 60 * 60_000).unref()
setInterval(() => {
  const cutoff = now() - loginWindowMs
  for (const [username, attempts] of loginAttempts) {
    const recent = attempts.filter((attemptedAt) => attemptedAt > cutoff)
    if (recent.length) loginAttempts.set(username, recent)
    else loginAttempts.delete(username)
  }
}, loginWindowMs).unref()
if (!config.demo) setInterval(() => stopIdleContainers((userId) => {
  audit(null, 'container.idle_stop', userId, { idleMinutes: config.idleMinutes })
}), 60_000).unref()
setInterval(() => {
  for (const userId of activeWorkspaceSockets.keys()) touchActivity(userId)
}, 60_000).unref()
if (!config.demo) setInterval(() => processDueQuotaRequests(), 30_000).unref()
// Only resume automatic grants here. An interrupted manual grant needs review
// before retrying because the relay may already have applied it.
db.prepare("UPDATE quota_requests SET status = 'scheduled' WHERE status = 'processing' AND due_at IS NOT NULL").run()
if (!config.demo) processDueQuotaRequests()

server.listen(config.port, config.host, async () => {
  if (config.demo) {
    const mode = config.blankDemo ? '空白演示' : '本地演示'
    console.log('[demo] '+mode+'已就绪 http://127.0.0.1:'+server.address().port)
    if (config.blankDemo && findUserByUsername(config.adminUsername)?.must_change_password)
      console.log('首次登录请使用 admin，初始密码见 '+path.join(config.dataDir, 'bootstrap-admin.txt'))
    return
  }
  startCourseExportMaintenance()
  const dockerOk = await dockerReady()
  console.log(`[server] Vibe Coding Lab 已监听 http://${config.host}:${server.address().port}`)
  console.log(`[server] Docker: ${dockerOk ? '就绪' : `不可用或镜像 ${config.dockerImage} 不存在`}`)
})
