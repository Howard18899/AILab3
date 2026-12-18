import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import dotenv from 'dotenv'

const envPath = path.resolve('.env')
if (fs.existsSync('.runtime/stack/relay.json')) throw new Error('这是自动部署的专用中转。请用 bash check.sh 检查，不要运行旧版初始化工具。')
if (!fs.existsSync(envPath)) throw new Error('找不到 .env，请先从 .env.example 创建')

const source = fs.readFileSync(envPath, 'utf8')
const values = dotenv.parse(source)
const encryptionKey = values.TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('base64')
const postgresContainer = values.NEW_API_POSTGRES_CONTAINER || 'postgres'
const postgresUser = values.NEW_API_POSTGRES_USER || 'root'
const postgresDb = values.NEW_API_POSTGRES_DB || 'new-api'
const internalUrl = (values.NEW_API_INTERNAL_URL || 'http://127.0.0.1:7070').replace(/\/$/, '')
const serviceUsername = values.NEW_API_SERVICE_USERNAME || 'lab-console'

if (Buffer.from(encryptionKey, 'base64').length !== 32) {
  throw new Error('现有 TOKEN_ENCRYPTION_KEY 不是有效的 32 字节 Base64 密钥')
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function postgres(sql, errorMessage) {
  const result = spawnSync('docker', [
    'exec', '-i', postgresContainer,
    'psql', '-U', postgresUser, '-d', postgresDb, '-t', '-A', '-v', 'ON_ERROR_STOP=1'
  ], { input: sql, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${errorMessage}：${String(result.stderr || '').trim() || '数据库操作失败'}`)
  return result.stdout.trim()
}

async function request(token, apiPath, { method = 'GET', body } = {}) {
  const response = await fetch(`${internalUrl}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000)
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload.success === false) {
    throw new Error(`New API 初始化操作失败：${payload.message || `HTTP ${response.status}`}`)
  }
  return payload.data
}

let bootstrapToken = values.NEW_API_ADMIN_TOKEN
if (!bootstrapToken) {
  bootstrapToken = crypto.randomBytes(16).toString('hex')
  const changed = postgres(
    `UPDATE users SET access_token = ${sqlLiteral(bootstrapToken)} WHERE id = 1 AND role = 100 AND deleted_at IS NULL RETURNING id;`,
    '无法创建一次性 Root 引导凭据'
  )
  if (!changed) throw new Error('无法创建一次性 Root 引导凭据：未找到 Root 用户')
}

const currentIdentity = await request(bootstrapToken, '/api/user/self')
let serviceUser
let serviceToken

if (currentIdentity.role === 10 && currentIdentity.username === serviceUsername) {
  serviceUser = currentIdentity
  serviceToken = bootstrapToken
} else {
  if (currentIdentity.role !== 100) {
    throw new Error(`当前 NEW_API_ADMIN_TOKEN 属于 @${currentIdentity.username}，不是 Root 或 @${serviceUsername}`)
  }

  const catalog = await request(bootstrapToken, '/api/authz/catalog')
  const deniedPermissions = Object.fromEntries((catalog?.resources || []).map((resource) => [
    resource.resource,
    Object.fromEntries((resource.actions || []).map((action) => [action.action, false]))
  ]))

  const search = async () => {
    const data = await request(bootstrapToken, `/api/user/search?keyword=${encodeURIComponent(serviceUsername)}&p=1&page_size=20`)
    return data?.items?.find((user) => user.username === serviceUsername) || null
  }

  serviceUser = await search()
  if (serviceUser?.deleted_at) throw new Error(`New API 中的 @${serviceUsername} 已被软删除，请先处理同名记录`)
  if (!serviceUser) {
    await request(bootstrapToken, '/api/user/', {
      method: 'POST',
      body: {
        username: serviceUsername,
        password: crypto.randomBytes(15).toString('base64url'),
        display_name: 'Vibe Lab Console',
        role: 10,
        admin_permissions: deniedPermissions
      }
    })
    serviceUser = await search()
  }
  if (!serviceUser?.id) throw new Error(`无法读取 New API 服务账号 @${serviceUsername}`)
  if (Number(serviceUser.role) === 1) {
    await request(bootstrapToken, '/api/user/manage', {
      method: 'POST', body: { id: Number(serviceUser.id), action: 'promote' }
    })
    serviceUser = await search()
  }
  if (Number(serviceUser.role) !== 10) throw new Error(`@${serviceUsername} 不是可用的 New API 管理员账号`)
  if (Number(serviceUser.status) !== 1) {
    await request(bootstrapToken, '/api/user/manage', {
      method: 'POST', body: { id: Number(serviceUser.id), action: 'enable' }
    })
  }

  await request(bootstrapToken, '/api/user/', {
    method: 'PUT',
    body: {
      id: Number(serviceUser.id),
      username: serviceUsername,
      display_name: 'Vibe Lab Console',
      role: 10,
      group: serviceUser.group || 'default',
      admin_permissions: deniedPermissions
    }
  })

  serviceToken = crypto.randomBytes(16).toString('hex')
  const changed = postgres(
    `UPDATE users SET access_token = ${sqlLiteral(serviceToken)} WHERE id = ${Number(serviceUser.id)} AND role = 10 AND deleted_at IS NULL RETURNING id;`,
    `无法设置 @${serviceUsername} 的服务凭据`
  )
  if (Number.parseInt(changed, 10) !== Number(serviceUser.id)) throw new Error(`无法设置 @${serviceUsername} 的服务凭据`)

  const verified = await request(serviceToken, '/api/user/self')
  if (verified.role !== 10 || verified.username !== serviceUsername) throw new Error('New API 服务账号凭据验证失败')
}

function setEnv(text, key, value) {
  const line = `${key}=${value}`
  const expression = new RegExp(`^${key}=.*$`, 'm')
  return expression.test(text) ? text.replace(expression, line) : `${text.trimEnd()}\n${line}\n`
}

let updated = source
updated = setEnv(updated, 'NEW_API_ADMIN_TOKEN', serviceToken)
updated = setEnv(updated, 'NEW_API_SERVICE_USERNAME', serviceUsername)
updated = setEnv(updated, 'NEW_API_SERVICE_USER_ID', String(serviceUser.id))
updated = setEnv(updated, 'TOKEN_ENCRYPTION_KEY', encryptionKey)
fs.writeFileSync(envPath, updated, { mode: 0o600 })
fs.chmodSync(envPath, 0o600)

if (currentIdentity.role === 100) {
  postgres(
    `UPDATE users SET access_token = NULL WHERE id = ${Number(currentIdentity.id)} AND role = 100 AND access_token = ${sqlLiteral(bootstrapToken)};`,
    '服务账号已建立，但无法撤销平台原有的 Root 引导凭据'
  )
}

console.log(`New API 服务账号 @${serviceUsername}（User #${serviceUser.id}）已配置；平台不再持有 Root 凭据`)
