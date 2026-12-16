#!/usr/bin/env node

import fs from 'node:fs'
import path from 'node:path'

const runtimeDir = '/run/vibe'
const runtimeEnvPath = path.join(runtimeDir, 'bootstrap.env')
const maxResponseBytes = 64 * 1024
const maxSecretLength = 16 * 1024
const maxRegularLength = 1024

const secretNames = new Set([
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'PASSWORD',
  'HASHED_PASSWORD'
])

const urlNames = new Set([
  'OPENAI_BASE_URL',
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_SEARCH_BASE_URL',
  'ANTHROPIC_BASE_URL'
])

const modelNames = new Set([
  'OPENAI_MODEL',
  'DSH_MODEL',
  'DSH_SEARCH_MODEL',
  'ANTHROPIC_MODEL'
])

const modelListNames = new Set(['DSH_MODELS'])

const allowedEnvironmentNames = new Set([
  ...secretNames,
  ...urlNames,
  ...modelNames,
  ...modelListNames,
  'OPENAI_WIRE_API',
  'OPENAI_PROVIDER_NAME',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'
])

function fail(message) {
  throw new Error(`bootstrap: ${message}`)
}

function readToken() {
  const tokenFile = process.env.VIBE_BOOTSTRAP_TOKEN_FILE
  if (tokenFile) {
    let token
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim()
    } catch {
      fail(`无法读取票据文件 ${tokenFile}`)
    }
    if (!token) fail('票据文件为空')
    if (token.length > maxSecretLength) fail('票据文件内容过长')
    return token
  }

  const token = String(process.env.VIBE_BOOTSTRAP_TOKEN || '').trim()
  if (token.length > maxSecretLength) fail('Bootstrap 票据过长')
  return token
}

function validateUrl(name, value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail(`${name} 不是有效 URL`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) fail(`${name} 只支持 HTTP(S)`)
  if (parsed.username || parsed.password) fail(`${name} 不得在 URL 中包含凭据`)
}

function validateEnvironment(name, rawValue) {
  if (!allowedEnvironmentNames.has(name)) fail(`environment 中包含不受支持的字段 ${name}`)
  if (typeof rawValue !== 'string') fail(`${name} 必须是字符串`)
  const limit = secretNames.has(name) ? maxSecretLength : maxRegularLength
  if (!rawValue || rawValue.length > limit) fail(`${name} 为空或过长`)
  if (/\0|[\r\n]/.test(rawValue)) fail(`${name} 不得包含换行或 NUL`)

  if (urlNames.has(name)) validateUrl(name, rawValue)
  if (modelNames.has(name) && !/^[A-Za-z0-9._:/-]{1,200}$/.test(rawValue)) {
    fail(`${name} 格式无效`)
  }
  if (modelListNames.has(name)) {
    const models = rawValue.split(',').map((model) => model.trim())
    if (models.length > 20 || models.some((model) => !/^[A-Za-z0-9._:/-]{1,200}$/.test(model))) {
      fail(`${name} 必须是最多 20 个以逗号分隔的有效模型名称`)
    }
  }
  if (name === 'OPENAI_WIRE_API' && !['responses', 'chat'].includes(rawValue)) {
    fail('OPENAI_WIRE_API 只支持 responses 或 chat')
  }
  if (name === 'OPENAI_PROVIDER_NAME' && !/^[A-Za-z0-9._-]{1,50}$/.test(rawValue)) {
    fail('OPENAI_PROVIDER_NAME 格式无效')
  }
  if (['CLAUDE_CODE_ATTRIBUTION_HEADER', 'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'].includes(name)
    && !['0', '1'].includes(rawValue)) {
    fail(`${name} 只支持 0 或 1`)
  }
  return rawValue
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function atomicWrite(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temporary = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(temporary, content, { mode })
  fs.renameSync(temporary, filePath)
  fs.chmodSync(filePath, mode)
}

function tomlString(value) {
  return JSON.stringify(String(value))
}

function configureCodex(environment) {
  const codexHome = process.env.CODEX_HOME || path.join(process.env.HOME || '/root', '.codex')
  const provider = environment.OPENAI_PROVIDER_NAME || 'vibe'
  const model = environment.OPENAI_MODEL || environment.DSH_MODEL || 'gpt-5.6-sol'
  const baseUrl = environment.OPENAI_BASE_URL || 'https://api.openai.com/v1'
  const wireApi = environment.OPENAI_WIRE_API || 'responses'
  validateUrl('OPENAI_BASE_URL', baseUrl)
  validateEnvironment('OPENAI_MODEL', model)
  validateEnvironment('OPENAI_WIRE_API', wireApi)
  validateEnvironment('OPENAI_PROVIDER_NAME', provider)

  const config = `model_provider = ${tomlString(provider)}
model = ${tomlString(model)}
forced_login_method = "api"
preferred_auth_method = "apikey"
check_for_update_on_startup = false

[model_providers.${tomlString(provider)}]
name = ${tomlString(provider)}
base_url = ${tomlString(baseUrl)}
env_key = "OPENAI_API_KEY"
wire_api = ${tomlString(wireApi)}

[features.multi_agent_v2]
tool_namespace = "agents"
`
  atomicWrite(path.join(codexHome, 'config.toml'), config, 0o600)
}

function normalizedPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('响应必须是 JSON 对象')
  if (payload.schemaVersion !== 1) fail('只支持 schemaVersion 1')
  if (!payload.environment || typeof payload.environment !== 'object' || Array.isArray(payload.environment)) {
    fail('响应缺少 environment 对象')
  }
  if (payload.expiresAt) {
    const expiresAt = Date.parse(payload.expiresAt)
    if (!Number.isFinite(expiresAt)) fail('expiresAt 格式无效')
    if (expiresAt <= Date.now()) fail('远程配置已过期')
  }

  const environment = {}
  for (const [name, value] of Object.entries(payload.environment)) {
    environment[name] = validateEnvironment(name, value)
  }
  const configVersion = typeof payload.configVersion === 'string' ? payload.configVersion.slice(0, 100) : ''
  if (/\0|[\r\n]/.test(configVersion)) fail('configVersion 不得包含换行或 NUL')
  return {
    configVersion,
    environment
  }
}

async function fetchPayload(endpoint) {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    fail('VIBE_BOOTSTRAP_URL 不是有效 URL')
  }
  if (url.username || url.password) fail('VIBE_BOOTSTRAP_URL 不得包含凭据')
  if (url.protocol !== 'https:' && process.env.VIBE_BOOTSTRAP_ALLOW_HTTP !== '1') {
    fail('Bootstrap 默认只允许 HTTPS；本地测试可显式设置 VIBE_BOOTSTRAP_ALLOW_HTTP=1')
  }
  if (!['http:', 'https:'].includes(url.protocol)) fail('VIBE_BOOTSTRAP_URL 只支持 HTTP(S)')

  const method = String(process.env.VIBE_BOOTSTRAP_METHOD || 'GET').toUpperCase()
  if (!['GET', 'POST'].includes(method)) fail('VIBE_BOOTSTRAP_METHOD 只支持 GET 或 POST')
  const token = readToken()
  const headers = {
    Accept: 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  }
  const body = method === 'POST'
    ? JSON.stringify({
      instanceId: process.env.VIBE_INSTANCE_ID || '',
      imageVersion: process.env.VIBE_IMAGE_VERSION || ''
    })
    : undefined
  if (body) headers['Content-Type'] = 'application/json'

  let response
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000)
    })
  } catch (error) {
    fail(`无法获取远程配置：${error.name === 'TimeoutError' ? '请求超时' : '连接失败'}`)
  }
  if (!response.ok) fail(`远程配置返回 HTTP ${response.status}`)
  const declaredLength = Number(response.headers.get('content-length') || 0)
  if (declaredLength > maxResponseBytes) fail('远程配置响应过大')

  const raw = Buffer.from(await response.arrayBuffer())
  if (raw.length > maxResponseBytes) fail('远程配置响应过大')
  let payload
  try {
    payload = JSON.parse(raw.toString('utf8'))
  } catch {
    fail('远程配置不是有效 JSON')
  }
  return normalizedPayload(payload)
}

async function main() {
  fs.rmSync(runtimeEnvPath, { force: true })
  const endpoint = String(process.env.VIBE_BOOTSTRAP_URL || '').trim()
  const remote = endpoint ? await fetchPayload(endpoint) : { configVersion: '', environment: {} }
  const environment = { ...process.env, ...remote.environment }

  if (!environment.DEEPSEEK_API_KEY && environment.OPENAI_API_KEY) {
    environment.DEEPSEEK_API_KEY = environment.OPENAI_API_KEY
    remote.environment.DEEPSEEK_API_KEY = environment.OPENAI_API_KEY
  }
  if (!environment.DEEPSEEK_BASE_URL && environment.OPENAI_BASE_URL) {
    environment.DEEPSEEK_BASE_URL = environment.OPENAI_BASE_URL
    remote.environment.DEEPSEEK_BASE_URL = environment.OPENAI_BASE_URL
  }
  if (!environment.DEEPSEEK_SEARCH_BASE_URL && environment.DEEPSEEK_BASE_URL) {
    environment.DEEPSEEK_SEARCH_BASE_URL = environment.DEEPSEEK_BASE_URL
    remote.environment.DEEPSEEK_SEARCH_BASE_URL = environment.DEEPSEEK_BASE_URL
  }
  if (!environment.DSH_SEARCH_MODEL && environment.DSH_MODEL) {
    environment.DSH_SEARCH_MODEL = environment.DSH_MODEL
    remote.environment.DSH_SEARCH_MODEL = environment.DSH_MODEL
  }

  configureCodex(environment)
  if (Object.keys(remote.environment).length) {
    const content = Object.entries(remote.environment)
      .map(([name, value]) => `export ${name}=${shellQuote(value)}`)
      .join('\n')
    atomicWrite(runtimeEnvPath, `${content}\n`, 0o600)
  }
  if (endpoint) {
    const version = remote.configVersion ? ` ${remote.configVersion}` : ''
    console.log(`bootstrap: 已加载远程配置${version}`)
  } else {
    console.log('bootstrap: 使用容器运行时环境配置')
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
