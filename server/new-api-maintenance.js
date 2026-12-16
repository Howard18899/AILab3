import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { config } from './config.js'

// New API rc44's HardDelete removes authentication data, but keeps accounting
// and audit history. Keep this list aligned when upgrading the relay schema.
const authenticationTables = [
  'user_access_tokens', 'external_identity_claims', 'two_fa_backup_codes',
  'two_fas', 'user_sessions', 'auth_flows', 'passkey_credentials',
  'tokens', 'user_oauth_bindings'
]

function docker(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', args, { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      // inspect and Redis input may contain credentials. Never propagate the
      // child-process error (including its arguments/stdout/stderr) to logs.
      if (error) reject(new Error('无法访问模型中转站认证缓存，未能完成账号清理'))
      else resolve(stdout.trim())
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function redisProtocol(commands) {
  return commands.map((args) => `*${args.length}\r\n${args.map((value) => {
    const text = String(value)
    return `$${Buffer.byteLength(text)}\r\n${text}\r\n`
  }).join('')}`).join('')
}

// Resolve the Redis sidecar from the relay's actual Docker network aliases;
// there can be multiple independent New API deployments on the same host.
async function relayRedis() {
  try {
    const [relay] = JSON.parse(await docker(['inspect', config.newApiContainer]))
    const env = Object.fromEntries(relay.Config.Env.map((entry) => {
      const separator = entry.indexOf('=')
      return [entry.slice(0, separator), entry.slice(separator + 1)]
    }))
    if (!env.REDIS_CONN_STRING) return async () => {}
    const url = new URL(env.REDIS_CONN_STRING)
    const database = url.pathname.slice(1) || '0'
    if (url.protocol !== 'redis:' || url.search || !/^\d+$/.test(database)) throw new Error('Unsupported Redis connection')
    const candidates = new Set()
    for (const network of Object.keys(relay.NetworkSettings.Networks)) {
      const [details] = JSON.parse(await docker(['network', 'inspect', network]))
      const endpoints = Object.keys(details.Containers || {})
      if (!endpoints.length) continue
      // Only request network metadata, not other containers' credentials.
      const output = await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', ...endpoints])
      const networks = output.split('\n').map((line) => JSON.parse(line))
      networks.forEach((entry, index) => {
        const endpoint = entry[network]
        const name = details.Containers[endpoints[index]].Name
        if (name === url.hostname || endpoint?.IPAddress === url.hostname || endpoint?.Aliases?.includes(url.hostname)) {
          candidates.add(endpoints[index])
        }
      })
    }
    if (candidates.size !== 1) throw new Error('Cannot identify Redis sidecar')
    const [container] = candidates
    const auth = url.password
      ? [url.username
        ? ['AUTH', decodeURIComponent(url.username), decodeURIComponent(url.password)]
        : ['AUTH', decodeURIComponent(url.password)]]
      : []
    const execute = async (commands) => {
      const input = redisProtocol([...auth, ['SELECT', database], ...commands])
      const output = await docker([
        'exec', '-i', container, 'redis-cli', '-p', url.port || '6379', '--pipe'
      ], input)
      if (!/errors: 0, replies:/.test(output)) throw new Error('Redis operation failed')
    }
    await execute([['PING']])
    return execute
  } catch {
    throw new Error('无法连接模型中转站认证缓存，请检查 NEW_API_CONTAINER 及其 Redis 配置后重试')
  }
}

async function prepareTokenCache(userId, tokenId) {
  const execute = await relayRedis()
  return async () => {
    try {
      // The caller warms this token through the relay's read-only usage API.
      // Discover its HMAC namespace by IDs, without needing the relay's secret.
      // Retain discovered hashes for retries while the mutation fence is active.
      await execute([['EVAL', `
        local cursor = '0'
        repeat
          local batch = redis.call('SCAN', cursor, 'MATCH', 'token:*', 'COUNT', 200)
          cursor = batch[1]
          for _,key in ipairs(batch[2]) do
            if redis.call('TYPE', key).ok == 'hash'
              and redis.call('HGET', key, 'UserId') == ARGV[1]
              and redis.call('HGET', key, 'Id') == ARGV[2] then
              redis.call('SADD', KEYS[1], key)
            end
          end
        until cursor == '0'
        local keys = redis.call('SMEMBERS', KEYS[1])
        if #keys == 0 then return redis.error_reply('Team token cache is not ready') end
        for _,key in ipairs(keys) do
          redis.call('SET', 'token:fence:' .. string.sub(key, 7), '1', 'EX', 600)
          redis.call('DEL', key)
        end
        redis.call('EXPIRE', KEYS[1], 600)
        return 1`, 1, `lab:team-key-cache:${userId}:${tokenId}`, userId, tokenId]])
    } catch {
      throw new Error('团队 Key 认证缓存撤销失败，请重试关闭')
    }
  }
}

// Match rc44's token mutation fence, including cold-cache in-flight readers.
// Never expose token keys in errors, command arguments, or child-process logs.
export async function revokeRelayTeamTokenWithDatabase(userId, tokenId, apiKey, postgres, warmCache, cacheFactory = prepareTokenCache) {
  const id = Number(userId)
  const token = Number(tokenId)
  if (!Number.isSafeInteger(id) || id <= 0 || id === config.newApiServiceUserId ||
      !Number.isSafeInteger(token) || token <= 0 || !/^sk-[a-f0-9]{48}$/.test(apiKey)) {
    throw new Error('无效的团队 Key 撤销参数')
  }
  const key = apiKey.slice(3)
  const keyDigest = crypto.createHash('md5').update(key).digest('hex')
  // Read only IDs; never pass the key in database command arguments.
  const owner = await postgres(`SELECT t.id FROM tokens t JOIN users u ON u.id=t.user_id
    WHERE t.id=${token} AND t.user_id=${id} AND md5(t.key)='${keyDigest}'
      AND u.role=1 AND left(u.username,6)='vc_gk_';`, '无法核对团队 Key 所属账户')
  if (Number(owner) !== token) throw new Error('团队 Key 不属于可管理的团队账户')
  await warmCache()
  const cache = await cacheFactory(id, token)
  await cache()
  await postgres(`UPDATE tokens SET status=0 WHERE id=${token} AND user_id=${id};`, '无法撤销团队 Key')
  await cache()
}

// Mirror rc44's monotonic auth-version fence. The pending fence protects the
// transaction; the committed version prevents even delayed cache fills from
// making a deleted account usable again. A missing user can be retried safely.
const fenceScript = `
local version = tonumber(ARGV[1])
local pending = tonumber(redis.call('GET', KEYS[1]) or '0')
local committed = tonumber(redis.call('GET', KEYS[2]) or '0')
local cached = tonumber(redis.call('HGET', KEYS[3], 'AuthVersion') or '0')
version = math.max(version, pending, committed, cached + 1)
redis.call('SET', KEYS[1], version, 'EX', 600)
redis.call('DEL', KEYS[3])
return 1`

const commitScript = `
local version = math.max(tonumber(ARGV[1]),
  tonumber(redis.call('GET', KEYS[1]) or '0'),
  tonumber(redis.call('GET', KEYS[2]) or '0'),
  tonumber(redis.call('HGET', KEYS[3], 'AuthVersion') or '0') + 1)
redis.call('SET', KEYS[2], version)
redis.call('DEL', KEYS[1], KEYS[3])
return 1`

// Cache keys use a relay-private HMAC secret. Match the owner inside cached
// hashes instead of extracting that secret or sending token keys to stdout.
const clearCredentialsScript = `
for _,pattern in ipairs({'token:*', 'auth:session:*'}) do
  local cursor = '0'
  repeat
    local batch = redis.call('SCAN', cursor, 'MATCH', pattern, 'COUNT', 200)
    cursor = batch[1]
    for _,key in ipairs(batch[2]) do
      if redis.call('TYPE', key).ok == 'hash' then
        local owner = redis.call('HGET', key, 'UserId') or redis.call('HGET', key, 'UserID')
        if owner == ARGV[1] then
          if string.sub(key, 1, 6) == 'token:' then
            redis.call('SET', 'token:fence:' .. string.sub(key, 7), '1', 'EX', 600)
          end
          redis.call('DEL', key)
        end
      end
    end
  until cursor == '0'
end
return 1`

async function prepareCache() {
  const execute = await relayRedis()
  return async (phase, id, version) => {
    try {
      await execute([
        ['EVAL', phase === 'before' ? fenceScript : commitScript, 3,
          `auth:user:fence:${id}`, `auth:user:version:${id}`, `user:${id}`, version],
        ['EVAL', clearCredentialsScript, 0, id]
      ])
    } catch {
      throw new Error('模型中转站认证缓存清理失败，请重试删除以完成清理')
    }
  }
}

export async function deleteRelayStudentWithDatabase(userId, postgres, cacheFactory = prepareCache) {
  const id = Number(userId)
  if (!Number.isSafeInteger(id) || id <= 0 || id === config.newApiServiceUserId) {
    throw new Error('无效的模型中转站学生账号编号')
  }
  const row = await postgres(`SELECT json_build_object(
    'role', role, 'username', username, 'authVersion', auth_version
  ) FROM users WHERE id = ${id};`, '无法读取待删除的模型中转站账号')
  const user = row ? JSON.parse(row) : null
  if (user && (user.role !== 1 || !/^(vc_.+|vc[0-9a-f]{16})$/.test(user.username))) {
    throw new Error('仅允许通过兼容路径删除平台创建的学生中转账号')
  }
  const previousVersion = Number(user?.authVersion ?? 0)
  if (!Number.isSafeInteger(previousVersion) || previousVersion < 0) throw new Error('中转账号认证版本无效')
  const version = Math.max(previousVersion, 1) + 1
  const cache = await cacheFactory()
  await cache('before', id, version)
  // All authentication rows and the user disappear in one transaction. Lock
  // and recheck the role/version so a concurrent promotion or edit aborts it.
  await postgres(`DO $$
    DECLARE target users%ROWTYPE;
    BEGIN
      SELECT * INTO target FROM users WHERE id = ${id} FOR UPDATE;
      IF FOUND THEN
        IF ${user ? 'FALSE' : 'TRUE'} OR target.role <> 1
          OR NOT (left(target.username, 3) = 'vc_' OR target.username ~ '^vc[0-9a-f]{16}$')
          OR COALESCE(target.auth_version, 0) <> ${previousVersion} THEN
          RAISE EXCEPTION 'Student relay account changed; retry deletion';
        END IF;
      END IF;
      ${authenticationTables.map((table) => `DELETE FROM ${table} WHERE user_id = ${id};`).join('\n      ')}
      DELETE FROM users WHERE id = ${id};
    END
  $$;`, '无法通过兼容路径删除模型中转站账号，请重试')
  await cache('after', id, version)
  return { deleted: Boolean(user), alreadyMissing: !user }
}
