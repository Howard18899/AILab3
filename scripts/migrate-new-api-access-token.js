import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import dotenv from 'dotenv'

const sqlLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`
const fingerprint = (token) => crypto.createHash('sha256').update(token).digest('hex')

// Explicit maintenance only: migrate an existing service account, never create
// an administrator or turn an arbitrary authentication failure into DB access.
export async function migrateAccessToken(values, { request, postgres, save }) {
  const oldToken = values.NEW_API_ADMIN_TOKEN
  const userId = Number(values.NEW_API_SERVICE_USER_ID)
  const username = values.NEW_API_SERVICE_USERNAME || 'lab-console'
  if (!oldToken || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('缺少现有服务账号配置')
  const matches = (user) => Number(user?.id) === userId && Number(user?.role) === 10 && user?.username === username
  const current = await request(oldToken, '/api/user/self')
  if (current.ok && current.payload.success !== false) {
    if (!matches(current.payload.data)) throw new Error('现有凭据不属于预期服务账号')
    return false
  }
  if (current.status !== 401 || current.payload.code !== 'ACCESS_TOKEN_LEGACY_RETIRED' || oldToken.startsWith('nap_')) {
    throw new Error('不是旧版服务令牌停用错误，拒绝迁移')
  }

  const token = `nap_${crypto.randomBytes(32).toString('base64url')}`
  const hash = fingerprint(token)
  // All platform HTTP operations use profile:read and user:read/write.
  // No channel, root, security-management, or wildcard scope is granted.
  const scopes = ['profile:read', 'user:read', 'user:write']
  const output = await postgres(`BEGIN;
    SELECT id FROM users WHERE id = ${userId} FOR UPDATE;
    INSERT INTO user_access_tokens
      (user_id, name, token_hash, token_hint, scopes, expires_at, last_used_at, last_used_ip, created_at)
    SELECT id, 'Vibe Lab Console', '${hash}', ${sqlLiteral(token.slice(-4))},
      ${sqlLiteral(JSON.stringify(scopes))}, 0, 0, '', ${Math.floor(Date.now() / 1000)}
    FROM users WHERE id = ${userId} AND username = ${sqlLiteral(username)}
      AND role = 10 AND status = 1 AND deleted_at IS NULL
      AND access_token = ${sqlLiteral(oldToken)}
      AND (SELECT count(*) FROM user_access_tokens WHERE user_id = ${userId}) < 20
    RETURNING token_hash;
    COMMIT;`)
  if (!output.split(/\s+/).includes(hash)) throw new Error('服务账号、旧凭据或令牌数量校验失败，未迁移')
  try {
    const verified = await request(token, '/api/user/self')
    if (!verified.ok || verified.payload.success === false || !matches(verified.payload.data)) {
      throw new Error('新版服务令牌身份验证失败')
    }
    const users = await request(token, `/api/user/search?keyword=${encodeURIComponent(username)}&p=1&page_size=1`)
    if (!users.ok || users.payload.success === false) throw new Error('新版服务令牌用户读取权限验证失败')
    await save(token)
  } catch (error) {
    await postgres(`DELETE FROM user_access_tokens WHERE user_id = ${userId} AND token_hash = '${hash}';`)
    throw error
  }
  return true
}

async function main() {
  const envPath = path.resolve('.env')
  const source = fs.readFileSync(envPath, 'utf8')
  const values = dotenv.parse(source)
  const internalUrl = values.NEW_API_INTERNAL_URL || 'http://127.0.0.1:7070'
  const changed = await migrateAccessToken(values, {
    async request(token, apiPath) {
      const response = await fetch(new URL(apiPath, internalUrl), {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000)
      })
      return { ok: response.ok, status: response.status, payload: await response.json() }
    },
    async postgres(sql) {
      // Pass secrets on stdin, never in process arguments or error output.
      const result = spawnSync('docker', [
        'exec', '-i', values.NEW_API_POSTGRES_CONTAINER || 'postgres',
        'psql', '-U', values.NEW_API_POSTGRES_USER || 'root', '-d', values.NEW_API_POSTGRES_DB || 'new-api',
        '-t', '-A', '-v', 'ON_ERROR_STOP=1'
      ], { input: sql, encoding: 'utf8', timeout: 15_000 })
      if (result.status !== 0) throw new Error('服务令牌数据库迁移失败')
      return result.stdout.trim()
    },
    async save(token) {
      if (fs.readFileSync(envPath, 'utf8') !== source) throw new Error('.env 已发生变化，取消迁移')
      // Parse and replace only this credential; retain the student encryption key.
      const expression = /^\s*(?:export\s+)?NEW_API_ADMIN_TOKEN\s*=.*$/gm
      if (![...source.matchAll(expression)].length) throw new Error('.env 缺少 NEW_API_ADMIN_TOKEN 配置行')
      const updated = source.replace(expression, () => `NEW_API_ADMIN_TOKEN=${token}`)
      const temporary = `${envPath}.${crypto.randomUUID()}.tmp`
      try {
        fs.writeFileSync(temporary, updated, { mode: 0o600, flag: 'wx' })
        fs.renameSync(temporary, envPath)
      } finally {
        fs.rmSync(temporary, { force: true })
      }
    }
  })
  console.log(changed ? '服务令牌已迁移并验证；请重启课程平台以加载新凭据' : '服务令牌验证通过，无需迁移')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    // Do not expose request objects, SQL, or credentials through stack traces.
    console.error('服务令牌迁移未完成，请检查服务身份、数据库配置及中转站状态')
    process.exitCode = 1
  })
}
