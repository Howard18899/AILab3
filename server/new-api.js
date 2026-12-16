import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from './config.js'
import { randomPassword } from './security.js'
import { deleteRelayStudentWithDatabase, revokeRelayTeamTokenWithDatabase } from './new-api-maintenance.js'

const execFileAsync = promisify(execFile)

class NewApiRequestError extends Error {
  constructor(message, httpStatus, retryAfterMs = null, code = null) {
    super(message)
    this.name = 'NewApiRequestError'
    this.httpStatus = httpStatus
    this.retryAfterMs = retryAfterMs
    this.code = code
  }
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
let nextProvisionRequestAt = 0
let provisionQueue = Promise.resolve()

async function paceProvisionRequest() {
  const scheduled = provisionQueue.then(async () => {
    const delay = Math.max(0, nextProvisionRequestAt - Date.now())
    if (delay) await wait(delay)
    nextProvisionRequestAt = Date.now() + 550
  })
  provisionQueue = scheduled.catch(() => {})
  await scheduled
}

function assertConfigured() {
  if (!config.newApiAdminToken) throw new Error('尚未配置 NEW_API_ADMIN_TOKEN，请先运行 npm run setup:new-api')
  if (!config.newApiServiceUserId || !config.newApiServiceUsername) {
    throw new Error('尚未配置 New API 专用服务账号，请先运行 npm run setup:new-api')
  }
  if (Buffer.from(config.tokenEncryptionKey, 'base64').length !== 32) {
    throw new Error('尚未配置有效的 TOKEN_ENCRYPTION_KEY，请先运行 npm run setup:new-api')
  }
}

async function rawRequest(path, { method = 'GET', body, token = config.newApiAdminToken } = {}) {
  const url = new URL(path, `${config.newApiInternalUrl.replace(/\/$/, '')}/`)
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000)
    })
  } catch (error) {
    throw new Error(`无法连接模型中转站：${error.name === 'TimeoutError' ? '请求超时' : '连接失败'}`)
  }
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload.success === false) {
    const retryAfter = Number.parseFloat(response.headers.get('retry-after') || '')
    throw new NewApiRequestError(
      `模型中转站操作失败：${payload.message || `HTTP ${response.status}`}`,
      response.status,
      Number.isFinite(retryAfter) ? retryAfter * 1000 : null,
      payload.code
    )
  }
  return payload.data
}

let operatorVerification

async function verifyServiceOperator() {
  if (!operatorVerification) {
    operatorVerification = rawRequest('/api/user/self').then((user) => {
      if (Number(user?.id) !== config.newApiServiceUserId || Number(user?.role) !== 10 || user?.username !== config.newApiServiceUsername) {
        throw new Error(`New API 凭据不属于预期服务账号 @${config.newApiServiceUsername}`)
      }
      return user
    }).catch((error) => {
      // Share in-flight verification, but let the next request retry after an
      // outage instead of caching a rejected promise until the server restarts.
      operatorVerification = undefined
      throw error
    })
  }
  return operatorVerification
}

async function request(path, options = {}) {
  await verifyServiceOperator()
  return rawRequest(path, options)
}

async function provisionRequest(path, options = {}) {
  for (let attempt = 0; ; attempt++) {
    await paceProvisionRequest()
    try {
      return await rawRequest(path, options)
    } catch (error) {
      if (error?.httpStatus !== 429 || attempt >= 5) throw error
      await wait(error.retryAfterMs || Math.min(30_000, 2_000 * (2 ** attempt)))
    }
  }
}

function recordMissing(error) {
  return error?.httpStatus === 404 || /not\s*found|not\s*exist|record.*missing|不存在|未找到/i.test(error?.message || '')
}

function securityProofRequired(error) {
  return [401, 403].includes(error?.httpStatus) && (
    error.code === 'SECURITY_PROOF_INVALID' ||
    /SECURITY_PROOF_INVALID|security verification|安全验证/i.test(error?.message || '')
  )
}

async function postgres(sql, errorMessage) {
  try {
    const { stdout } = await execFileAsync('docker', [
      'exec', config.newApiPostgresContainer,
      'psql', '-U', config.newApiPostgresUser, '-d', config.newApiPostgresDb,
      '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql
    ], { timeout: 15_000, maxBuffer: 1024 * 1024 })
    return stdout.trim()
  } catch {
    throw new Error(errorMessage)
  }
}

export function externalUsername(username) {
  const normalized = String(username).trim().toLowerCase()
  const prefix = 'vc_'
  const available = 20 - prefix.length
  if (normalized.length <= available) return `${prefix}${normalized}`

  const suffix = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 6)
  const readableLength = available - suffix.length - 1
  return `${prefix}${normalized.slice(0, readableLength)}_${suffix}`
}

async function findUser(username) {
  const data = await request(`/api/user/search?keyword=${encodeURIComponent(username)}&p=1&page_size=20`)
  return data?.items?.find((user) => user.username === username) || null
}

async function insertToken(userId, { name = 'Vibe Coding', expiredAt = -1 } = {}) {
  // New API treats `-` as a token suffix separator after stripping `sk-`, so
  // keep the stored key to the same separator-free shape as its own generator.
  const key = crypto.randomBytes(24).toString('hex')
  const timestamp = Math.floor(Date.now() / 1000)
  const sql = `INSERT INTO tokens
    (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota,
     unlimited_quota, model_limits_enabled, model_limits, allow_ips, used_quota, "group",
     cross_group_retry, auto_groups)
    VALUES (${Number(userId)}, '${key}', 1, '${name}', ${timestamp}, ${timestamp}, ${Number(expiredAt)}, 0,
      true, false, '', '', 0, 'default', false, '') RETURNING id;`
  const output = await postgres(sql, '无法在模型中转站创建学生令牌')
  const id = Number.parseInt(output, 10)
  if (!Number.isInteger(id)) throw new Error('无法在模型中转站创建学生令牌')
  return { id, key: `sk-${key}` }
}

export async function createNewApiTemporaryToken(userId, expiresAt, name = 'Vibe 临时 Key') {
  await verifyServiceOperator()
  return insertToken(userId, { name, expiredAt: Math.floor(Number(expiresAt) / 1000) })
}

export async function createNewApiTeamToken(userId) {
  assertConfigured()
  await verifyServiceOperator()
  return insertToken(userId, { name: 'Group specific key' })
}

export async function revokeNewApiTeamToken(userId, tokenId, apiKey) {
  await verifyServiceOperator()
  return revokeRelayTeamTokenWithDatabase(userId, tokenId, apiKey, postgres, async () => {
    try {
      await rawRequest('/api/usage/token/', { token: apiKey })
    } catch (error) {
      // Disabled credentials still pass through the cache lookup before this
      // read-only endpoint rejects them. This permits retries after revocation.
      if (![401, 403].includes(error.httpStatus)) throw error
    }
  })
}

export function provisionNewApiTeam(teamId, quota) {
  return provisionNewApiStudent({
    username: `gk_${crypto.randomBytes(7).toString('hex')}`,
    displayName: `团队 ${teamId}`
  }, quota, { tokenName: 'Group specific key' })
}

export async function revokeNewApiToken(userId, tokenId) {
  await verifyServiceOperator()
  await postgres(
    `UPDATE tokens SET status = 0 WHERE id = ${Number(tokenId)} AND user_id = ${Number(userId)};`,
    '无法撤销模型中转站令牌'
  )
}

export async function deleteNewApiUser(userId) {
  if (!userId) return { deleted: false, alreadyMissing: true }
  const id = Number(userId)
  if (!Number.isSafeInteger(id) || id <= 0 || id === config.newApiServiceUserId) {
    throw new Error('无效的模型中转站学生账号编号')
  }
  // An operator authentication failure must never enter the database fallback.
  await verifyServiceOperator()
  try {
    await provisionRequest(`/api/user/${id}`, { method: 'DELETE' })
    return { deleted: true, alreadyMissing: false }
  } catch (error) {
    const missing = error.httpStatus === 404 || (error.httpStatus === 200 && recordMissing(error))
    if (!securityProofRequired(error) && !missing) throw error
    // rc44 binds deletion proofs to an interactive authentication flow. As
    // with enable/disable, use our local maintenance access only for that
    // specific rejection (or an already-missing user needing orphan cleanup).
    return deleteRelayStudentWithDatabase(id, postgres)
  }
}

export async function deleteNewApiStudentResources(userId) {
  // Both the upstream hard-delete and the compatibility path clean every
  // token, including temporary keys, rather than just the primary token ID.
  return deleteNewApiUser(userId)
}

async function getNewApiUser(userId) {
  if (!userId) return null
  try {
    return await request(`/api/user/${Number(userId)}`)
  } catch (error) {
    if (recordMissing(error)) return null
    throw error
  }
}

export async function getNewApiStudentQuota(userId) {
  const user = await getNewApiUser(userId)
  return user ? Number(user.quota || 0) : null
}

export async function getNewApiStudentsUsedQuota(userIds) {
  const ids = [...new Set(userIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return new Map()
  // Read account totals in one query, including usage from temporary tokens.
  const output = await postgres(`SELECT COALESCE(json_agg(row_to_json(entry)), '[]'::json)
    FROM (
      SELECT id, used_quota AS "usedQuota" FROM users
      WHERE id IN (${ids.join(',')}) AND deleted_at IS NULL
    ) entry;`, '无法读取学生累计已用额度')
  return new Map(JSON.parse(output).map((row) => [Number(row.id),
    row.usedQuota !== null && Number.isFinite(Number(row.usedQuota)) ? Number(row.usedQuota) : null
  ]))
}

export async function getNewApiModelRatios(modelNames) {
  const output = await postgres(`SELECT value FROM options WHERE key = 'ModelRatio' LIMIT 1;`,
    '无法读取模型计费倍率')
  let ratios = {}
  try { ratios = JSON.parse(output || '{}') } catch {}
  return Object.fromEntries(modelNames.map((name) => [name,
    Number.isFinite(Number(ratios[name])) ? Number(ratios[name]) : null
  ]))
}

export async function getNewApiStudentUsage(userId, { page = 1, pageSize = 20 } = {}) {
  if (!userId) return { total: 0, promptTokens: 0, completionTokens: 0, items: [] }
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1)
  const safePageSize = Math.min(50, Math.max(1, Number.parseInt(pageSize, 10) || 20))
  const offset = (safePage - 1) * safePageSize
  const id = Number(userId)
  const output = await postgres(`SELECT json_build_object(
      'total', count(*),
      'promptTokens', COALESCE(sum(prompt_tokens), 0),
      'completionTokens', COALESCE(sum(completion_tokens), 0),
      'items', COALESCE((SELECT json_agg(row_to_json(entry)) FROM (
        SELECT id, created_at AS "createdAt", model_name AS model,
          prompt_tokens AS "promptTokens", completion_tokens AS "completionTokens",
          token_id AS "tokenId",
          quota, use_time AS "useTime", is_stream AS "isStream", other
        FROM logs WHERE user_id = ${id} AND type = 2
        ORDER BY id DESC LIMIT ${safePageSize} OFFSET ${offset}
      ) entry), '[]'::json)
    ) FROM logs WHERE user_id = ${id} AND type = 2;`, '无法读取学生模型使用日志')
  const result = JSON.parse(output || '{}')
  return {
    total: Number(result.total || 0),
    promptTokens: Number(result.promptTokens || 0),
    completionTokens: Number(result.completionTokens || 0),
    items: (result.items || []).map((item) => {
      let details = {}
      try { details = JSON.parse(item.other || '{}') } catch {}
      const numberOrNull = (value) => Number.isFinite(Number(value)) ? Number(value) : null
      return {
        id: Number(item.id),
        createdAt: Number(item.createdAt || 0) * 1000,
        model: item.model || '未知模型',
        promptTokens: Number(item.promptTokens || 0),
        completionTokens: Number(item.completionTokens || 0),
        cachedTokens: Number(details.cache_tokens || 0),
        modelRatio: numberOrNull(details.model_ratio),
        completionRatio: numberOrNull(details.completion_ratio),
        cacheRatio: numberOrNull(details.cache_ratio),
        groupRatio: numberOrNull(details.group_ratio),
        quota: Number(item.quota || 0),
        tokenId: item.tokenId ? Number(item.tokenId) : null,
        useTime: Number(item.useTime || 0),
        firstTokenTime: numberOrNull(details.frt),
        isStream: Boolean(item.isStream),
        status: details.stream_status?.status || 'ok'
      }
    })
  }
}

export const MAX_TOKEN_STATS_RANGE_MS = 366 * 24 * 60 * 60 * 1000

export async function getNewApiTokenStats(startMs, endMs) {
  const start = Number(startMs)
  const end = Number(endMs)
  const startSec = Math.floor(start / 1000)
  const endSec = Math.floor(end / 1000)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > MAX_TOKEN_STATS_RANGE_MS || endSec <= startSec) {
    return { promptTokens: 0, completionTokens: 0, requests: 0, byModel: [], byUser: [] }
  }
  // New API `logs.type` semantics: 1 = recharge, 2 = consume, 3 = admin action.
  // Materialize the time-filtered rows once so the three breakdowns do not each
  // scan the complete logs table.
  const sql = `WITH filtered AS MATERIALIZED (
      SELECT user_id, model_name, prompt_tokens, completion_tokens
      FROM logs
      WHERE type = 2 AND created_at >= ${startSec} AND created_at < ${endSec}
    )
    SELECT json_build_object(
      'promptTokens', COALESCE((SELECT sum(prompt_tokens) FROM filtered), 0),
      'completionTokens', COALESCE((SELECT sum(completion_tokens) FROM filtered), 0),
      'requests', (SELECT count(*) FROM filtered),
      'byModel', COALESCE((SELECT json_agg(row_to_json(m)) FROM (
        SELECT model_name AS model,
          COALESCE(sum(prompt_tokens), 0) AS "promptTokens",
          COALESCE(sum(completion_tokens), 0) AS "completionTokens",
          count(*) AS requests
        FROM filtered
        GROUP BY model_name
      ) m), '[]'::json),
      'byUser', COALESCE((SELECT json_agg(row_to_json(u)) FROM (
        SELECT user_id AS "userId",
          COALESCE(sum(prompt_tokens), 0) AS "promptTokens",
          COALESCE(sum(completion_tokens), 0) AS "completionTokens",
          count(*) AS requests
        FROM filtered
        GROUP BY user_id
      ) u), '[]'::json)
    );`
  const output = await postgres(sql, '无法读取模型 Token 用量统计')
  const result = JSON.parse(output || '{}')
  const toItem = (item) => ({
    ...item,
    promptTokens: Number(item.promptTokens || 0),
    completionTokens: Number(item.completionTokens || 0),
    requests: Number(item.requests || 0),
    totalTokens: Number(item.promptTokens || 0) + Number(item.completionTokens || 0)
  })
  return {
    promptTokens: Number(result.promptTokens || 0),
    completionTokens: Number(result.completionTokens || 0),
    requests: Number(result.requests || 0),
    byModel: (result.byModel || []).map(toItem),
    byUser: (result.byUser || []).map(toItem)
  }
}

async function getNewApiToken(userId, tokenId) {
  if (!userId || !tokenId) return null
  const output = await postgres(`SELECT json_build_object(
      'id', id, 'name', name, 'status', status, 'createdTime', created_time,
      'accessedTime', accessed_time, 'usedQuota', used_quota,
      'unlimitedQuota', unlimited_quota, 'group', "group")
    FROM tokens
    WHERE id = ${Number(tokenId)} AND user_id = ${Number(userId)} AND deleted_at IS NULL
    LIMIT 1;`, '无法读取模型中转站令牌信息')
  return output ? JSON.parse(output) : null
}

export async function getNewApiStudentInfo(userId, tokenId) {
  const [user, token] = await Promise.all([
    getNewApiUser(userId),
    getNewApiToken(userId, tokenId)
  ])
  return {
    exists: Boolean(user),
    user: user ? {
      id: Number(user.id),
      username: user.username,
      displayName: user.display_name,
      enabled: Number(user.status) === 1,
      status: Number(user.status),
      quota: Number(user.quota || 0),
      usedQuota: Number(user.used_quota || 0),
      requestCount: Number(user.request_count || 0),
      group: user.group || 'default',
      createdAt: Number(user.created_at || 0) * 1000 || null,
      lastLoginAt: Number(user.last_login_at || 0) * 1000 || null
    } : null,
    token: token ? {
      ...token,
      id: Number(token.id),
      enabled: Number(token.status) === 1,
      createdAt: Number(token.createdTime || 0) * 1000 || null,
      accessedAt: Number(token.accessedTime || 0) * 1000 || null
    } : null
  }
}

export async function setNewApiUserQuota(userId, quota) {
  if (!userId) throw new Error('该学生没有可管理的模型中转站账户')
  await request('/api/user/manage', {
    method: 'POST',
    body: { id: Number(userId), action: 'add_quota', mode: 'override', value: Number(quota) }
  })
}

export async function addNewApiUserQuota(userId, quota) {
  if (!userId) throw new Error('该学生没有可管理的模型中转站账户')
  await request('/api/user/manage', {
    method: 'POST',
    body: { id: Number(userId), action: 'add_quota', mode: 'add', value: Number(quota) }
  })
}

async function concurrentResults(items, concurrency, operation) {
  const results = new Array(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      try {
        results[index] = { ok: true, value: await operation(items[index]) }
      } catch (error) {
        results[index] = { ok: false, error }
      }
    }
  })
  await Promise.all(workers)
  return results
}

export async function setNewApiUsersQuota(accounts, quota, concurrency = 4) {
  const results = await concurrentResults(accounts, concurrency, async (account) => {
    await setNewApiUserQuota(account.userId, quota)
    return { id: account.id }
  })
  return results.map((result, index) => ({
    id: accounts[index].id,
    ok: result.ok,
    ...(result.ok ? {} : { error: result.error.message })
  }))
}

export async function setNewApiUserEnabled(userId, enabled) {
  if (!userId) return
  const id = Number(userId)
  await verifyServiceOperator()
  try {
    await rawRequest('/api/user/manage', {
      method: 'POST',
      body: { id, action: enabled ? 'enable' : 'disable' }
    })
  } catch (error) {
    // New API rc44 requires a browser-bound security proof for admin
    // enable/disable actions. The platform has no interactive 2FA session;
    // apply the equivalent, narrowly scoped state transition in its database
    // and bump auth_version so existing relay sessions are invalidated.
    if (!securityProofRequired(error)) throw error
    const status = enabled ? 1 : 2
    const changed = await postgres(
      `UPDATE users
       SET status = ${status}, auth_version = COALESCE(auth_version, 1) + 1
       WHERE id = ${id} AND role = 1 AND deleted_at IS NULL
       RETURNING id;`,
      '无法通过兼容路径更新模型中转站账号状态'
    )
    if (Number.parseInt(changed, 10) !== id) throw new Error('模型中转站账号不存在或不是学生账号')
  }
}

export async function provisionNewApiStudent(student, initialQuota = config.newApiInitialQuota, { tokenName = 'Vibe Coding' } = {}) {
  assertConfigured()
  const username = externalUsername(student.username)
  const fullDisplayName = `（${student.username} ${student.displayName}）`
  const displayName = fullDisplayName.length <= 20 ? fullDisplayName : `${fullDisplayName.slice(0, 19)}）`
  const password = randomPassword(20)
  let user = null
  let createdRemotely = false
  try {
    await verifyServiceOperator()
    await provisionRequest('/api/user/', {
      method: 'POST',
      body: {
        username,
        password,
        display_name: displayName,
        role: 1
      }
    })
    createdRemotely = true
    user = (await provisionRequest(`/api/user/search?keyword=${encodeURIComponent(username)}&p=1&page_size=20`))
      ?.items?.find((item) => item.username === username) || null
    if (!user?.id) throw new Error('模型中转站已创建账户，但无法读取账户编号')
    await provisionRequest('/api/user/manage', {
      method: 'POST',
      body: { id: user.id, action: 'add_quota', mode: 'override', value: Number(initialQuota) }
    })
    const relayToken = await insertToken(user.id, { name: tokenName })
    return {
      newApiUserId: Number(user.id),
      newApiUsername: username,
      newApiTokenId: relayToken.id,
      apiKey: relayToken.key
    }
  } catch (error) {
    if (createdRemotely && !user) {
      user = (await provisionRequest(`/api/user/search?keyword=${encodeURIComponent(username)}&p=1&page_size=20`)
        .catch(() => null))?.items?.find((item) => item.username === username) || null
    }
    if (createdRemotely && !user) {
      throw new Error(`${error.message}；无法确认远程账号 ${username} 的清理状态，请联系管理员检查中转站`)
    }
    if (user?.id) {
      try {
        await deleteNewApiUser(user.id)
      } catch {
        throw new Error(`${error.message}；补偿清理账号 ${user.id} 失败，请联系管理员检查中转站`)
      }
    }
    throw error
  }
}

export async function provisionNewApiStudents(students, {
  concurrency = 1,
  initialQuota = config.newApiInitialQuota,
  onProgress = () => {}
} = {}) {
  assertConfigured()
  const results = await concurrentResults(
    students,
    concurrency,
    async (student) => {
      const result = await provisionNewApiStudent(student, initialQuota)
      onProgress()
      return result
    }
  )
  const failed = results.find((result) => !result.ok)
  if (failed) {
    const cleanup = await concurrentResults(
      results.filter((result) => result.ok).map((result) => result.value),
      1,
      (result) => deleteNewApiUser(result.newApiUserId)
    )
    const cleanupFailures = cleanup.filter((result) => !result.ok)
    if (cleanupFailures.length) {
      throw new Error(`${failed.error.message}；补偿清理又失败 ${cleanupFailures.length} 个账号，请联系管理员检查中转站`)
    }
    throw failed.error
  }
  return results.map((result) => result.value)
}
