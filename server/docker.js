import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as pty from 'node-pty'
import { config } from './config.js'
import { db, getRuntimeSettings, now } from './db.js'
import { decryptSecret } from './security.js'

const execFileAsync = promisify(execFile)
const locks = new Map()
const harnessUrl = '/harness/'
const dshReliabilityInstructions = `# 课堂环境稳定性约定

- 使用 workflow 的 agent schema 时，只使用明确带 type 的 object、array、string、number、integer 和 boolean 节点。枚举优先写成 { type: 'string', enum: [...] }；不要生成只有 const 的 oneOf 分支。
- 单次 workflow 最多并行启动 3 个 agent。任务更多时分批执行，并在每批结束后保留已有结果，避免因个别请求失败丢失整批成果。
- 网页检索失败时最多重试一次；重试应顺序执行。仍失败时保留已获取的来源，并清楚说明缺失项，不要从头重复整个任务。
- 长任务应先写入或更新本地文件，再进行下一批，确保中断后可以继续。
`

async function docker(args, options = {}) {
  try {
    const { stdout } = await execFileAsync('docker', args, { maxBuffer: 4 * 1024 * 1024, ...options })
    return stdout.trim()
  } catch (error) {
    const detail = String(error.stderr || error.message || '').trim()
    const wrapped = new Error(detail || 'Docker 操作失败')
    wrapped.code = error.code
    throw wrapped
  }
}

function dockerObjectMissing(error, kind = 'object') {
  const message = String(error?.message || '').toLowerCase()
  return message.includes(`no such ${kind}`) || (message.includes(kind) && message.includes('not found'))
}

export function containerName(userId) {
  return `vibe-student-${Number(userId)}`
}

export function workspaceVolume(userId) {
  return `vibe-workspace-${Number(userId)}`
}

export function studentNetwork(userId) {
  return `vibe-net-${Number(userId)}`
}

function studentSubnet(userId) {
  const index = Number(userId) - 1
  if (!Number.isInteger(index) || index < 0 || index >= 4096) {
    throw new Error('学生编号超出专属网络地址池容量')
  }
  const thirdOctet = Math.floor(index / 16)
  const fourthOctet = (index % 16) * 16
  return `10.240.${thirdOctet}.${fourthOctet}/28`
}

async function serial(userId, task) {
  const previous = locks.get(userId) || Promise.resolve()
  const current = previous.catch(() => {}).then(task)
  locks.set(userId, current)
  try {
    return await current
  } finally {
    if (locks.get(userId) === current) locks.delete(userId)
  }
}

async function inspect(name) {
  try {
    const output = await docker(['inspect', '--format', '{{json .State}}\t{{.Config.Image}}', name])
    const separator = output.lastIndexOf('\t')
    const state = JSON.parse(separator < 0 ? output : output.slice(0, separator))
    state.ImageName = separator < 0 ? null : output.slice(separator + 1)
    return state
  } catch (error) {
    if (dockerObjectMissing(error)) return null
    throw error
  }
}

async function ensureNetwork(userId) {
  const name = studentNetwork(userId)
  try {
    await docker(['network', 'inspect', name])
  } catch (error) {
    if (!dockerObjectMissing(error, 'network')) throw error
    await docker([
      'network', 'create',
      '--driver', 'bridge',
      '--subnet', studentSubnet(userId),
      '--label', 'vibe.managed=true',
      '--label', `vibe.user-id=${Number(userId)}`,
      name
    ])
  }
  return name
}

export async function dockerReady() {
  try {
    await docker(['info', '--format', '{{.ServerVersion}}'])
    await docker(['image', 'inspect', config.dockerImage])
    return true
  } catch {
    return false
  }
}

export async function stateFor(userId) {
  const name = containerName(userId)
  const state = await inspect(name)
  const status = !state ? 'missing' : state.Running ? 'running' : 'stopped'
  const row = db.prepare('SELECT * FROM containers WHERE user_id = ?').get(userId)

  if (!row) {
    db.prepare('INSERT INTO containers (user_id, container_name, status) VALUES (?, ?, ?)')
      .run(userId, name, status)
  } else if (row.status !== status) {
    db.prepare('UPDATE containers SET status = ? WHERE user_id = ?').run(status, userId)
  }

  const latest = db.prepare('SELECT * FROM containers WHERE user_id = ?').get(userId)
  const idleDeadline = status === 'running' && latest.last_activity
    ? latest.last_activity + config.idleMinutes * 60_000
    : null
  return {
    status,
    name,
    lastActivity: latest.last_activity,
    idleDeadline,
    idleMinutes: config.idleMinutes,
    createdAt: latest.created_at,
    startedAt: latest.started_at,
    stoppedAt: latest.stopped_at,
    image: state?.ImageName || null
  }
}

export async function statesFor(userIds) {
  const ids = [...new Set(userIds.map(Number).filter(Number.isInteger))]
  if (!ids.length) return new Map()

  const output = await docker([
    'container', 'ls', '-a',
    '--filter', 'label=vibe.managed=true',
    '--format', '{{.Names}}\t{{.State}}\t{{.Image}}'
  ])
  const liveStates = new Map(output.split('\n').filter(Boolean).map((line) => {
    const [name, state, image] = line.split('\t')
    return [name, { status: state === 'running' ? 'running' : 'stopped', image }]
  }))
  const rows = db.prepare(`SELECT * FROM containers WHERE user_id IN (${ids.map(() => '?').join(',')})`).all(...ids)
  const rowsByUser = new Map(rows.map((row) => [row.user_id, row]))
  const result = new Map()

  for (const userId of ids) {
    const name = containerName(userId)
    const live = liveStates.get(name)
    const status = live?.status || 'missing'
    let row = rowsByUser.get(userId)
    if (!row) {
      db.prepare('INSERT INTO containers (user_id, container_name, status) VALUES (?, ?, ?)')
        .run(userId, name, status)
      row = db.prepare('SELECT * FROM containers WHERE user_id = ?').get(userId)
    } else if (row.status !== status) {
      db.prepare('UPDATE containers SET status = ? WHERE user_id = ?').run(status, userId)
      row = { ...row, status }
    }
    result.set(userId, {
      status,
      name,
      lastActivity: row.last_activity,
      idleDeadline: status === 'running' && row.last_activity
        ? row.last_activity + config.idleMinutes * 60_000
        : null,
      idleMinutes: config.idleMinutes,
      createdAt: row.created_at,
      startedAt: row.started_at,
      stoppedAt: row.stopped_at,
      image: live?.image || null
    })
  }
  return result
}

async function createContainerIfMissing(userId, time = now()) {
  const name = containerName(userId)
  const existing = await inspect(name)
  if (existing) return existing

  const user = db.prepare('SELECT api_key_encrypted, image_channel, image_version FROM users WHERE id = ?').get(userId)
  const studentApiKey = user?.api_key_encrypted ? decryptSecret(user.api_key_encrypted) : ''
  if (!studentApiKey) throw new Error('该学生尚未分配模型中转站凭据，请联系 TA')
  const network = await ensureNetwork(userId)
  const runtimeSettings = getRuntimeSettings()
  const legacyVersion = user.image_channel === 'canary' ? 'dsh-0.1.5-rc.1' : 'stable'
  const imageVersion = config.imageVersions.find((entry) => entry.id === (user.image_version || legacyVersion))
  if (!imageVersion) throw new Error(`目标镜像版本 ${user.image_version} 已不在服务器镜像目录中`)
  const image = imageVersion.image
  const noProxyHosts = new Set(runtimeSettings.CONTAINER_NO_PROXY.split(',').map((value) => value.trim()).filter(Boolean))
  for (const endpoint of [config.newApiOpenaiBaseUrl, config.newApiAnthropicBaseUrl, config.dshSearchRelayBaseUrl]) {
    try { noProxyHosts.add(new URL(endpoint).hostname) } catch { /* validated platform configuration */ }
  }
  const noProxy = [...noProxyHosts].join(',')
  await docker([
    'create', '--name', name,
    '--hostname', `student-${Number(userId)}`,
    '--label', 'vibe.managed=true',
    '--label', `vibe.user-id=${Number(userId)}`,
    '--cpus', config.containerCpu,
    '--memory', config.containerMemory,
    '--pids-limit', String(config.containerPids),
    '--restart', 'no',
    '--cap-drop', 'NET_RAW',
    '--network', network,
    '--add-host', 'host.docker.internal:host-gateway',
    '--workdir', '/workspace',
    '--volume', `${workspaceVolume(userId)}:/workspace`,
    '--env', 'TERM=xterm-256color',
    '--env', 'COLORTERM=truecolor',
    '--env', 'VIBE_CODE_SERVER_AUTH=none',
    '--env', 'VIBE_START_SSHD=0',
    '--env', 'DSH_WEB_PUBLIC_PREFIX=/harness',
    '--env', `OPENAI_API_KEY=${studentApiKey}`,
    '--env', `OPENAI_BASE_URL=${config.newApiOpenaiBaseUrl}`,
    '--env', `OPENAI_MODEL=${runtimeSettings.DSH_MODEL}`,
    '--env', 'OPENAI_WIRE_API=responses',
    '--env', 'OPENAI_PROVIDER_NAME=vibe',
    '--env', `DEEPSEEK_API_KEY=${studentApiKey}`,
    '--env', `DEEPSEEK_BASE_URL=${config.newApiOpenaiBaseUrl}`,
    '--env', `DEEPSEEK_SEARCH_BASE_URL=${config.dshSearchRelayBaseUrl}`,
    '--env', 'DSH_HOME=/workspace/.dsh',
    '--env', `DSH_MODEL=${runtimeSettings.DSH_MODEL}`,
    '--env', `DSH_MODELS=${runtimeSettings.DSH_MODELS}`,
    '--env', `DSH_DISABLED_MODELS=${runtimeSettings.DSH_DISABLED_MODELS}`,
    '--env', `HTTP_PROXY=${runtimeSettings.CONTAINER_HTTP_PROXY}`,
    '--env', `HTTPS_PROXY=${runtimeSettings.CONTAINER_HTTP_PROXY}`,
    '--env', `NO_PROXY=${noProxy}`,
    '--env', `DSH_SEARCH_MODEL=${runtimeSettings.DSH_MODEL}`,
    '--env', `ANTHROPIC_AUTH_TOKEN=${studentApiKey}`,
    '--env', `ANTHROPIC_BASE_URL=${config.newApiAnthropicBaseUrl}`,
    '--env', `CLAUDE_CODE_ATTRIBUTION_HEADER=${runtimeSettings.CLAUDE_CODE_ATTRIBUTION_HEADER}`,
    '--env', `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=${runtimeSettings.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS}`,
    '--env', `ANTHROPIC_MODEL=${runtimeSettings.ANTHROPIC_MODEL}`,
    image
  ])
  db.prepare(`INSERT INTO containers (user_id, container_name, status, created_at, last_activity)
    VALUES (?, ?, 'stopped', ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET container_name=excluded.container_name,
      status='stopped', created_at=excluded.created_at, last_activity=excluded.last_activity`)
    .run(userId, name, time, time)
  return { Running: false }
}

export async function initializeContainer(userId) {
  return serial(userId, async () => {
    await createContainerIfMissing(userId)
    return stateFor(userId)
  })
}

export async function startContainer(userId) {
  return serial(userId, async () => {
    const name = containerName(userId)
    const time = now()
    const state = await createContainerIfMissing(userId, time)
    if (!state.Running) await docker(['start', name])
    await prepareStudentEnvironment(name)
    db.prepare(`INSERT INTO containers (user_id, container_name, status, started_at, last_activity)
      VALUES (?, ?, 'running', ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET status='running', started_at=excluded.started_at,
        last_activity=excluded.last_activity`)
      .run(userId, name, time, time)
    return stateFor(userId)
  })
}

export async function stopContainer(userId, reason = 'manual') {
  return serial(userId, async () => {
    const name = containerName(userId)
    const state = await inspect(name)
    if (state?.Running) await docker(['stop', '--time', '10', name])
    db.prepare(`INSERT INTO containers (user_id, container_name, status, stopped_at)
      VALUES (?, ?, 'stopped', ?)
      ON CONFLICT(user_id) DO UPDATE SET status='stopped', stopped_at=excluded.stopped_at`)
      .run(userId, name, now())
    return { ...(await stateFor(userId)), reason }
  })
}

export async function destroyContainer(userId) {
  return serial(userId, async () => {
    const name = containerName(userId)
    if (await inspect(name)) await docker(['rm', '--force', name])
    try {
      await docker(['network', 'rm', studentNetwork(userId)])
    } catch (error) {
      if (!dockerObjectMissing(error, 'network')) throw error
    }
    db.prepare(`INSERT INTO containers (user_id, container_name, status, stopped_at)
      VALUES (?, ?, 'missing', ?)
      ON CONFLICT(user_id) DO UPDATE SET status='missing', stopped_at=excluded.stopped_at`)
      .run(userId, name, now())
    return stateFor(userId)
  })
}

export async function recreateContainer(userId) {
  const previous = await stateFor(userId)
  await destroyContainer(userId)
  return previous.status === 'running' ? startContainer(userId) : initializeContainer(userId)
}

async function containerTarget(userId, port, label) {
  const name = containerName(userId)
  const state = await inspect(name)
  if (!state?.Running) throw new Error('容器尚未运行')
  const raw = await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', name])
  const networks = JSON.parse(raw)
  const network = networks[studentNetwork(userId)] || Object.values(networks)[0]
  if (!network?.IPAddress) throw new Error(`无法连接容器${label}`)
  return `http://${network.IPAddress}:${port}`
}

export async function editorTarget(userId) {
  return containerTarget(userId, 8080, '编辑器')
}

export async function harnessTarget(userId) {
  return containerTarget(userId, 3081, '的 Harness Web')
}

async function harnessReady(userId) {
  try {
    await docker([
      'exec', containerName(userId),
      'curl', '--silent', '--fail', '--output', '/dev/null', '--max-time', '2',
      'http://127.0.0.1:3081/'
    ])
    return true
  } catch {
    return false
  }
}

async function harnessListening(userId) {
  try {
    await docker([
      'exec', containerName(userId),
      'curl', '--silent', '--output', '/dev/null', '--max-time', '2',
      'http://127.0.0.1:3081/'
    ])
    return true
  } catch {
    return false
  }
}

async function waitForHarness(userId) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (await harnessReady(userId)) return true
  }
  return false
}

async function prepareStudentEnvironment(name) {
  const script = `mkdir -p /workspace/.dsh
if [ ! -f /workspace/.dsh/settings.yaml ]; then
  printf "agent-default-model:\n  reasoningEffort: low\n" > /workspace/.dsh/settings.yaml
fi
if [ ! -e /workspace/.dsh/AGENTS.md ]; then
  printf "%s\n" "$1" > /workspace/.dsh/AGENTS.md
fi
printf "%s\n" "#!/bin/sh" "printf '网页端不能直接打开文件。请在 VS Code 中打开路径：%s\\n' \"\$1\" >&2" "exit 1" > /usr/local/bin/xdg-open
chmod 755 /usr/local/bin/xdg-open`
  await docker([
    'exec', '--workdir', '/workspace', '--env', 'HOME=/workspace', name,
    'sh', '-lc', script, 'vibe-dsh-setup', dshReliabilityInstructions
  ])
}

export async function startHarness(userId) {
  return serial(userId, async () => {
    const name = containerName(userId)
    const state = await inspect(name)
    if (!state?.Running) {
      const error = new Error('请先启用实验环境')
      error.code = 'CONTAINER_NOT_RUNNING'
      throw error
    }

    await prepareStudentEnvironment(name)

    if (!await harnessReady(userId)) {
      // The proxy can answer 502 while its DSH child is still starting. Treat an
      // occupied proxy port as an in-progress launch instead of spawning a second
      // proxy, which would fail with EADDRINUSE on port 3081.
      if (await harnessListening(userId)) {
        if (await waitForHarness(userId)) {
          touchActivity(userId)
          return { running: true, url: harnessUrl }
        }
        const error = new Error('Harness Web 已启动但服务尚未就绪，请稍后重试')
        error.code = 'HARNESS_START_TIMEOUT'
        throw error
      }

      await docker([
        'exec', '--detach', '--workdir', '/workspace', '--env', 'HOME=/workspace', name, 'sh', '-lc',
        'fuser -k -TERM 3080/tcp 3081/tcp >/dev/null 2>&1 || true; sleep 1; ' +
          'exec dsh-web > /workspace/.dsh/web.log 2>&1'
      ])
      if (await waitForHarness(userId)) {
        touchActivity(userId)
        return { running: true, url: harnessUrl }
      }
      const error = new Error('Harness Web 启动超时，请稍后重试或联系 TA 查看启动日志')
      error.code = 'HARNESS_START_TIMEOUT'
      throw error
    }

    touchActivity(userId)
    return { running: true, url: harnessUrl }
  })
}

export async function purgeWorkspace(userId) {
  await destroyContainer(userId)
  try {
    await docker(['volume', 'rm', workspaceVolume(userId)])
  } catch (error) {
    if (!dockerObjectMissing(error, 'volume')) throw error
  }
}

export function touchActivity(userId) {
  db.prepare('UPDATE containers SET last_activity = ? WHERE user_id = ?').run(now(), userId)
}

export function openTerminal(userId, cols = 80, rows = 24) {
  const name = containerName(userId)
  const terminalId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const ttyFile = `/tmp/vibe-terminal-${terminalId}.tty`
  const pidFile = `/tmp/vibe-terminal-${terminalId}.pid`
  const processPty = pty.spawn('docker', [
    'exec', '-it',
    '--workdir', '/workspace',
    '--env', 'TERM=xterm-256color',
    '--env', 'COLORTERM=truecolor',
    name,
    '/bin/bash', '-c',
    'printf "%s" "$$" > "$1"; tty > "$2"; exec /bin/bash -l',
    'vibe-terminal', pidFile, ttyFile
  ], {
    name: 'xterm-256color',
    cols,
    rows,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  })
  let resizeVersion = 0
  let killed = false
  const resizeRemote = (nextCols, nextRows, version, attempt = 0) => {
    execFile('docker', [
      'exec', name, '/bin/bash', '-c',
      'tty_device=$(cat "$1") && stty rows "$2" cols "$3" < "$tty_device"',
      'vibe-resize', ttyFile, String(nextRows), String(nextCols)
    ], { timeout: 3000 }, (error) => {
      if (error && !killed && version === resizeVersion && attempt < 25) {
        setTimeout(() => resizeRemote(nextCols, nextRows, version, attempt + 1), 100)
      }
    })
  }
  const removeSessionFiles = () => {
    execFile('docker', ['exec', name, 'rm', '-f', pidFile, ttyFile], { timeout: 3000 }, () => {})
  }
  processPty.onExit(removeSessionFiles)
  return {
    get cols() { return processPty.cols },
    get rows() { return processPty.rows },
    onData: (listener) => processPty.onData(listener),
    onExit: (listener) => processPty.onExit(listener),
    write: (data) => processPty.write(data),
    resize: (nextCols, nextRows) => {
      processPty.resize(nextCols, nextRows)
      resizeVersion += 1
      resizeRemote(nextCols, nextRows, resizeVersion)
    },
    kill: () => {
      if (killed) return
      killed = true
      resizeVersion += 1
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        try { processPty.kill() } catch {}
      }
      const timer = setTimeout(finish, 1000)
      execFile('docker', [
        'exec', name, '/bin/bash', '-c',
        'session=$(cat "$1" 2>/dev/null) && pkill -HUP -s "$session" 2>/dev/null; rm -f -- "$1" "$2"',
        'vibe-terminal-close', pidFile, ttyFile
      ], { timeout: 3000 }, () => {
        clearTimeout(timer)
        finish()
      })
    }
  }
}

export async function stopIdleContainers(onStopped = () => {}) {
  const cutoff = now() - config.idleMinutes * 60_000
  const rows = db.prepare("SELECT user_id FROM containers WHERE status = 'running' AND last_activity < ?").all(cutoff)
  for (const row of rows) {
    try {
      await stopContainer(row.user_id, 'idle')
      onStopped(row.user_id)
    } catch (error) {
      console.error(`[idle] 无法停止用户 ${row.user_id} 的容器:`, error.message)
    }
  }
}

// The helper can see only one student's volume and one team's private Git data.
export async function runTeamGit({ userId, stateDir, remoteDir, request }) {
  if (userId) {
    try { await docker(['volume', 'inspect', workspaceVolume(userId)]) }
    catch { throw Object.assign(new Error('请先在实验工作区初始化你的环境，再准备团队目录'), { status: 409, code: 'WORKSPACE_MISSING' }) }
  }
  const layoutDir = path.join(config.dataDir, 'teamwork', 'layouts', String(userId || 'admin'))
  fs.mkdirSync(layoutDir, { recursive: true, mode: 0o700 })
  const name = `vibe-teamwork-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const args = ['run', '--rm', '--interactive', '--name', name, '--network', 'none',
    '--read-only', '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--security-opt', 'no-new-privileges',
    '--memory', '256m', '--cpus', '1', '--pids-limit', '64', '--tmpfs', '/tmp:rw,nosuid,noexec,size=32m',
    '--mount', `type=bind,src=${stateDir},dst=/state`,
    '--mount', `type=bind,src=${layoutDir},dst=/layout`,
    '--mount', `type=bind,src=${remoteDir},dst=/remote${request.action === 'init' || request.action === 'push' ? '' : ',readonly'}`]
  if (userId) args.push('--volume', `${workspaceVolume(userId)}:/workspace`)
  if (request.action === 'distribute-materials') args.push('--mount', `type=bind,src=${path.join(config.dataDir, 'team-assignments')},dst=/materials,readonly`)
  args.push(config.teamworkGitImage)
  try {
    const output = await new Promise((resolve, reject) => {
      const child = execFile('docker', args, { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify(request))
    })
    const payload = JSON.parse(output)
    if (payload.error) throw Object.assign(new Error(payload.error), { status: 409, code: payload.code })
    return payload.result
  } catch (error) {
    if (error.status) throw error
    throw Object.assign(new Error('团队 Git 服务暂不可用，请确认工作区已初始化，或请老师检查辅助镜像'), { status: 503, code: 'GIT_UNAVAILABLE' })
  } finally {
    await docker(['rm', '--force', name]).catch(() => {})
  }
}
