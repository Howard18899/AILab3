import dotenv from 'dotenv'
const demo = process.argv.includes('--demo')
const blankDemo = demo && process.argv.includes('--blank')
if (!demo) dotenv.config({ quiet: true, path:process.env.DOTENV_CONFIG_PATH || '.env' })
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'

// Local copies often share a port. Identify the actual folder and compiled UI
// without exposing the Windows path in the demo response.
const demoInstance = demo ? createHash('sha256')
  .update(fs.realpathSync(process.cwd()))
  .update(fs.existsSync('dist/index.html') ? fs.readFileSync('dist/index.html') : '')
  .digest('hex') : null

const integer = (value, fallback) => {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

const dockerImage = process.env.DOCKER_IMAGE || 'vibe-student:demo'
const dockerCanaryImage = process.env.DOCKER_CANARY_IMAGE || 'vibe-base:dsh-canary-20260913'
const dockerCliUpdateImage = process.env.DOCKER_CLI_UPDATE_IMAGE || 'vibe-base:dsh-canary-20261024'

function imageVersions() {
  const fallback = [
    { id: 'stable', label: '稳定版', image: dockerImage },
    { id: 'dsh-0.1.5-rc.1', label: 'dsh 0.1.5-rc.1 灰度', image: dockerCanaryImage },
    { id: 'dsh-0.1.5-rc.1-cli-20261024', label: 'Codex / Claude 更新版（2026-10-24）', image: dockerCliUpdateImage }
  ]
  if (!process.env.DOCKER_IMAGE_CATALOG) return fallback
  try {
    const parsed = JSON.parse(process.env.DOCKER_IMAGE_CATALOG)
    if (!Array.isArray(parsed) || !parsed.length) return fallback
    const catalog = parsed.map(({ id, label, image }) => ({ id: String(id), label: String(label), image: String(image) }))
    if (catalog.some((entry) => !/^[A-Za-z0-9._-]{1,80}$/.test(entry.id) || !entry.label || !entry.image)) return fallback
    return catalog
  } catch {
    return fallback
  }
}

const imageVersionCatalog = imageVersions()
const defaultStudentImageVersion = process.env.DEFAULT_STUDENT_IMAGE_VERSION || 'dsh-0.1.5-rc.1'
if (!imageVersionCatalog.some((entry) => entry.id === defaultStudentImageVersion)) {
  throw new Error(`DEFAULT_STUDENT_IMAGE_VERSION ${defaultStudentImageVersion} 不在 DOCKER_IMAGE_CATALOG 中`)
}

export const config = {
  demo,
  blankDemo,
  demoInstance,
  demoMarker: blankDemo ? 'BLANK_DEMO_READY' : 'SAMPLE_READY',
  host: demo ? '127.0.0.1' : process.env.HOST || '127.0.0.1',
  port: demo ? (blankDemo ? 6769 : 6768) : integer(process.env.PORT, 6767),
  publicOrigin: demo ? '' : process.env.PUBLIC_ORIGIN || '',
  wecomWebhookUrl: demo ? '' : process.env.WECOM_WEBHOOK_URL?.trim() || '',
  iaaaAppId: process.env.IAAA_APP_ID || '',
  iaaaAppKey: process.env.IAAA_APP_KEY || '',
  iaaaCallbackUrl: process.env.IAAA_CALLBACK_URL || '',
  // Only trust a local reverse proxy, which must overwrite forwarded client headers.
  trustProxy: process.env.TRUST_PROXY || 'loopback',
  dataDir: path.resolve(demo ? (blankDemo ? 'blank-demo-data' : 'demo-data') : process.env.DATA_DIR || './data'),
  adminUsername: demo ? 'admin' : process.env.ADMIN_USERNAME || 'admin',
  adminPassword: demo ? (blankDemo ? '' : 'Demo2027!') : process.env.ADMIN_PASSWORD || '',
  teamworkGitImage: process.env.TEAMWORK_GIT_IMAGE || 'vibe-teamwork-git:2',
  dockerImage,
  dockerCanaryImage,
  dockerCliUpdateImage,
  imageVersions: imageVersionCatalog,
  defaultStudentImageVersion,
  containerCpu: process.env.CONTAINER_CPU || '1',
  containerMemory: process.env.CONTAINER_MEMORY || '300m',
  containerPids: integer(process.env.CONTAINER_PIDS, 512),
  idleMinutes: Math.max(1, integer(process.env.IDLE_MINUTES, 30)),
  claudeCodeAttributionHeader: process.env.CLAUDE_CODE_ATTRIBUTION_HEADER || '0',
  claudeCodeDisableExperimentalBetas: process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS || '1',
  anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-opus-4-7',
  dshModel: process.env.DSH_MODEL || 'gpt-5.6-sol',
  dshModels: process.env.DSH_MODELS || 'gpt-5.6-sol,gpt-6-astra,claude-opus-4-7,deepseek-v4-flash,deepseek-v4-pro',
  dshDisabledModels: process.env.DSH_DISABLED_MODELS || 'deepseek-flash,deepseek-v4-flash-vision-exp',
  containerHttpProxy: process.env.CONTAINER_HTTP_PROXY || '',
  containerNoProxy: process.env.CONTAINER_NO_PROXY || '127.0.0.1,localhost,host.docker.internal',
  dshSearchRelayBaseUrl: process.env.DSH_SEARCH_RELAY_BASE_URL || `http://host.docker.internal:${integer(process.env.PORT, 6767)}/dsh-relay/v1`,
  dshSearchConcurrency: Math.max(1, integer(process.env.DSH_SEARCH_CONCURRENCY, 3)),
  dshSearchQueueLimit: Math.max(1, integer(process.env.DSH_SEARCH_QUEUE_LIMIT, 24)),
  newApiInternalUrl: process.env.NEW_API_INTERNAL_URL || 'http://127.0.0.1:7070',
  newApiOpenaiBaseUrl: process.env.NEW_API_OPENAI_BASE_URL || 'http://host.docker.internal:7070/v1',
  newApiAnthropicBaseUrl: process.env.NEW_API_ANTHROPIC_BASE_URL || 'http://host.docker.internal:7070/',
  newApiAdminToken: process.env.NEW_API_ADMIN_TOKEN || '',
  newApiServiceUsername: process.env.NEW_API_SERVICE_USERNAME || 'lab-console',
  newApiServiceUserId: integer(process.env.NEW_API_SERVICE_USER_ID, 0),
  newApiInitialQuota: Math.max(0, integer(process.env.NEW_API_INITIAL_QUOTA, 500)),
  newApiPostgresContainer: process.env.NEW_API_POSTGRES_CONTAINER || 'postgres',
  newApiContainer: process.env.NEW_API_CONTAINER || 'new-api',
  newApiAuditDir: process.env.NEW_API_AUDIT_DIR || '/data/course-audit',
  newApiPostgresUser: process.env.NEW_API_POSTGRES_USER || 'root',
  newApiPostgresDb: process.env.NEW_API_POSTGRES_DB || 'new-api',
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY || '',
  sessionDays: 7
}
if (!demo) {
  const reserved = ['demo-data', 'demo-backups', 'blank-demo-data', 'blank-demo-backups']
  const firstDir = path.relative(process.cwd(), config.dataDir).split(path.sep)[0].toLowerCase()
  if (reserved.includes(firstDir)) throw new Error('演示数据与备份只用于本机演示，请设置独立的正式数据目录')
}
