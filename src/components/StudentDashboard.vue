<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, formatTime } from '../api.js'
import TerminalPanel from './TerminalPanel.vue'

const props = defineProps({ user: Object })
const emit = defineEmits(['notify'])
const container = ref(null)
const loading = ref(true)
const action = ref('')
const harnessBusy = ref(false)
const terminalOpen = ref(false)
const clock = ref(Date.now())
const quotaPolicy = ref(null)
const quota = ref(null)
const quotaRequests = ref([])
const quotaModalOpen = ref(false)
const quotaReason = ref('')
const quotaBusy = ref(false)
const editingQuotaId = ref(null)
let pollTimer
let clockTimer

const statusCopy = computed(() => ({
  running: { label: '运行中', detail: '工作区在线，可以打开编辑器或终端' },
  stopped: { label: '已停止', detail: '文件已安全保存，启用后可继续工作' },
  missing: { label: '尚未初始化', detail: '首次启用会创建你的专属环境' }
}[container.value?.status] || { label: '检查中', detail: '正在读取环境状态' }))

const remaining = computed(() => {
  if (!container.value?.idleDeadline) return '—'
  const seconds = Math.max(0, Math.floor((container.value.idleDeadline - clock.value) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})

const latestQuotaRequest = computed(() => quotaRequests.value.at(-1) || null)
const canRequestQuota = computed(() => {
  return !quotaRequests.value.some((request) => request.status === 'pending')
})
const quotaStatusText = computed(() => {
  const request = latestQuotaRequest.value
  if (!request) return '尚未申请过额外额度'
  if (request.status === 'pending') return '申请已提交，正在等待人工审核'
  if (request.status === 'approved') return '最近一次申请已审核通过'
  if (request.status === 'rejected') return '最近一次申请未获批准'
  if (request.status === 'withdrawn') return '最近一次申请已撤回，可以重新申请'
  return '申请正在处理'
})
const quotaWarningLevel = computed(() => {
  if (quota.value?.percentage <= 10) return 'critical'
  if (quota.value?.percentage <= 25) return 'warning'
  return ''
})
const quotaWarningText = computed(() => quotaWarningLevel.value === 'critical'
  ? `模型额度仅剩 ${quota.value.percentage}%，请尽快申请补充额度。`
  : quotaWarningLevel.value === 'warning'
    ? `模型额度仅剩 ${quota.value.percentage}%，建议提前申请补充额度。`
    : '')

function quotaWarningKey(level) {
  return `vibe-quota-warning:${props.user.id}:${level}`
}

function notifyQuotaThreshold() {
  const percentage = quota.value?.percentage
  if (!Number.isFinite(percentage)) return
  if (percentage > 25) {
    sessionStorage.removeItem(quotaWarningKey('25'))
    sessionStorage.removeItem(quotaWarningKey('10'))
    return
  }
  if (percentage > 10) sessionStorage.removeItem(quotaWarningKey('10'))
  const level = percentage <= 10 ? '10' : '25'
  const key = quotaWarningKey(level)
  if (sessionStorage.getItem(key)) return
  sessionStorage.setItem(key, 'shown')
  emit('notify', quotaWarningText.value, level === '10' ? 'error' : 'warning')
}

async function refresh(quiet = false) {
  try {
    const [containerResult, quotaResult] = await Promise.all([
      api('/lab-api/container'),
      api('/lab-api/quota-request')
    ])
    container.value = containerResult.container
    quotaPolicy.value = quotaResult.policy
    quota.value = quotaResult.quota
    quotaRequests.value = quotaResult.requests
    notifyQuotaThreshold()
  } catch (error) {
    if (!quiet) emit('notify', error.message, 'error')
  } finally {
    loading.value = false
  }
}

function openQuotaRequest(request = null) {
  editingQuotaId.value = request?.id || null
  quotaReason.value = request?.reason || ''
  quotaModalOpen.value = true
}

async function withdrawQuotaRequest(request) {
  if (!window.confirm('确定撤回这条额度申请？撤回后可以重新申请。')) return
  quotaBusy.value = true
  try {
    await api(`/lab-api/quota-request/${request.id}`, { method: 'DELETE' })
    await refresh(true)
    emit('notify', '额度申请已撤回')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { quotaBusy.value = false }
}

async function submitQuotaRequest() {
  quotaBusy.value = true
  try {
    await api(editingQuotaId.value ? `/lab-api/quota-request/${editingQuotaId.value}` : '/lab-api/quota-request', {
      method: editingQuotaId.value ? 'PATCH' : 'POST', body: { reason: quotaReason.value }
    })
    quotaReason.value = ''
    quotaModalOpen.value = false
    await refresh(true)
    emit('notify', editingQuotaId.value ? '额度申请已修改，请等待处理' : '申请已提交，请等待处理')
  } catch (error) {
    emit('notify', error.message, 'error')
  } finally { quotaBusy.value = false }
}

async function run(nextAction) {
  action.value = nextAction
  try {
    const method = nextAction === 'destroy' ? 'DELETE' : 'POST'
    const url = nextAction === 'destroy' ? '/lab-api/container' : `/lab-api/container/${nextAction}`
    container.value = (await api(url, { method })).container
    if (nextAction !== 'start') terminalOpen.value = false
    emit('notify', {
      initialize: '容器已初始化，现在可以启用环境',
      start: '实验环境已启用',
      stop: '实验环境已停止，文件仍然保留',
      destroy: '容器已销毁，工作区文件仍然保留'
    }[nextAction])
  } catch (error) {
    emit('notify', error.message, 'error')
  } finally {
    action.value = ''
  }
}

function confirmDestroy() {
  if (window.confirm('确定销毁当前容器吗？工作区文件会保留，下次启用时将创建全新容器。')) run('destroy')
}

function openEditor() {
  window.open('/editor/', '_blank', 'noopener')
}

async function openHarness() {
  const popup = window.open('', '_blank')
  if (popup) {
    popup.document.title = '正在启动 Harness Web'
    popup.document.body.textContent = '正在启动 DeepSeek Harness，请稍候…'
  }
  harnessBusy.value = true
  try {
    const { harness } = await api('/lab-api/container/harness/start', { method: 'POST' })
    if (popup) {
      popup.opener = null
      popup.location.replace(harness.url)
    } else {
      emit('notify', 'Harness Web 已启动，但浏览器拦截了新窗口，请允许弹窗后重试', 'error')
    }
  } catch (error) {
    popup?.close()
    emit('notify', error.message, 'error')
    await refresh(true)
  } finally {
    harnessBusy.value = false
  }
}

onMounted(() => {
  refresh()
  pollTimer = setInterval(() => refresh(true), 15_000)
  clockTimer = setInterval(() => { clock.value = Date.now() }, 1000)
})
onBeforeUnmount(() => { clearInterval(pollTimer); clearInterval(clockTimer) })
</script>

<template>
  <main class="dashboard student-dashboard">
    <section class="hero-row">
      <div>
        <p class="eyebrow">YOUR PERSONAL WORKSPACE</p>
        <h1>实验工作区</h1>
        <p class="hero-subtitle">这里工作区的文件会被持久化保存，停止容器或者甚至销毁都不会丢失。</p>
      </div>
      <div class="hero-index">/ 01</div>
    </section>

    <section v-if="quotaPolicy" class="quota-request-card" :class="quotaWarningLevel">
      <div>
        <p class="overline">QUOTA</p>
        <h2>额度不够用？在这儿申请</h2>
        <p v-if="quotaWarningText" class="quota-alert"><strong>{{ quotaWarningText }}</strong></p>
        <p v-else>{{ quotaStatusText }}</p>
        <p v-if="quota"><span class="quota-meter"><i :style="{ width: `${quota.percentage}%` }"></i></span>剩余 {{ quota.percentage }}%</p>
        <small>请如实说明用途。申请开始处理前可以修改或撤回。</small>
        <p v-if="latestQuotaRequest?.editable" class="quota-pending-reason">申请理由：{{ latestQuotaRequest.reason }}</p>
      </div>
      <div class="request-actions"><button class="button primary" :disabled="!canRequestQuota || quotaBusy" @click="openQuotaRequest()">
        {{ canRequestQuota ? '申请更多额度' : '申请处理中' }}
      </button><template v-if="latestQuotaRequest?.editable"><button class="button secondary" :disabled="quotaBusy" @click="openQuotaRequest(latestQuotaRequest)">修改申请</button><button class="button secondary" :disabled="quotaBusy" @click="withdrawQuotaRequest(latestQuotaRequest)">撤回申请</button></template></div>
    </section>

    <section class="workspace-card" :class="container?.status">
      <div class="workspace-main">
        <div class="status-orbit"><span></span></div>
        <div class="workspace-copy">
          <div class="status-line"><span class="status-badge">{{ statusCopy.label }}</span><span v-if="container?.name" class="mono">{{ container.name }}</span></div>
          <h2>Vibe Coding Workspace</h2>
          <p>{{ statusCopy.detail }}</p>
        </div>
        <div class="workspace-actions">
          <template v-if="container?.status === 'running'">
            <button class="button primary" @click="openEditor">打开 VS Code <span>↗</span></button>
            <button class="button secondary" :disabled="harnessBusy" @click="openHarness">
              {{ harnessBusy ? '启动 Harness…' : 'Harness Web' }} <span v-if="!harnessBusy">↗</span>
            </button>
            <button class="button secondary" @click="terminalOpen = !terminalOpen">{{ terminalOpen ? '收起终端' : '打开终端' }}</button>
          </template>
          <span v-else class="workspace-hint">使用下方控制区管理你的容器</span>
        </div>
      </div>
      <div class="lifecycle-panel">
        <div class="lifecycle-copy"><strong>容器控制</strong><span>按顺序初始化并启用；停止或销毁都不会删除 /workspace</span></div>
        <div class="lifecycle-actions">
          <button class="button secondary" :disabled="loading || action || container?.status !== 'missing'" @click="run('initialize')">
            {{ action === 'initialize' ? '初始化中…' : container?.status === 'missing' ? '① 初始化' : '✓ 已初始化' }}
          </button>
          <button class="button primary" :disabled="loading || action || container?.status !== 'stopped'" @click="run('start')">
            {{ action === 'start' ? '启用中…' : container?.status === 'running' ? '✓ 已启用' : '② 启用' }}
          </button>
          <button class="button ghost" :disabled="loading || action || container?.status !== 'running'" @click="run('stop')">
            {{ action === 'stop' ? '停止中…' : '③ 停止' }}
          </button>
          <button class="button ghost danger-text" :disabled="loading || action || !container || container.status === 'missing'" @click="confirmDestroy">
            {{ action === 'destroy' ? '销毁中…' : '④ 销毁（不会删除文件）' }}
          </button>
        </div>
      </div>
      <div class="workspace-meta">
        <div><span>空闲自动停止</span><strong>{{ container?.status === 'running' ? remaining : `${container?.idleMinutes || 30} 分钟` }}</strong></div>
        <div><span>最近活动</span><strong>{{ formatTime(container?.lastActivity) }}</strong></div>
        <div><span>持久化目录</span><strong class="mono">/workspace</strong></div>
      </div>
    </section>

    <Transition name="slide">
      <section v-if="terminalOpen && container?.status === 'running'" class="terminal-card">
        <div class="terminal-bar">
          <div class="window-dots"><i></i><i></i><i></i></div>
          <span>workspace — bash</span>
          <button @click="terminalOpen = false">×</button>
        </div>
        <TerminalPanel @closed="terminalOpen = false" />
      </section>
    </Transition>

    <section class="quick-grid">
      <article>
        <span class="card-number">01</span><div><h3>VS Code 编辑器</h3><p>在浏览器里编辑文件、运行项目、安装扩展。</p></div>
      </article>
      <article>
        <span class="card-number">02</span><div><h3>TUI</h3><p>在终端运行 <span class="mono">dsh-tui</span> 或 claude 或 codex，直接开始！</p></div>
      </article>
      <article>
        <span class="card-number">03</span><div><h3>DeepSeek Harness Web</h3><p>点击上方入口即可自动启动 dsh；无需在终端重复运行 Web 服务。</p></div>
      </article>
      <article>
        <span class="card-number">04</span><div><h3>独立持久空间</h3><p>容器可以随时重建，/workspace 中的成果不会消失。</p></div>
      </article>
    </section>


    <div v-if="quotaModalOpen" class="modal-backdrop" @click.self="quotaModalOpen = false">
      <form class="modal-card quota-request-modal" @submit.prevent="submitQuotaRequest">
        <button type="button" class="modal-close" @click="quotaModalOpen = false">×</button>
        <p class="overline">QUOTA REQUEST</p>
        <h2>{{ editingQuotaId ? '修改额度申请' : '申请更多额度' }}</h2>
        <p class="credential-warning"><strong>此申请将被记录并接受人工审核。</strong><br>工作人员将根据实验需要决定是否批准以及增加多少额度，请完整填写理由。</p>
        <label>
          <span>申请理由（10–500 字）</span>
          <textarea v-model.trim="quotaReason" minlength="10" maxlength="500" required placeholder="请说明当前实验内容、额度用途以及为什么需要更多额度"></textarea>
        </label>
        <div class="modal-actions">
          <button type="button" class="button secondary" :disabled="quotaBusy" @click="quotaModalOpen = false">取消</button>
          <button class="button primary" :disabled="quotaBusy || quotaReason.length < 10">{{ quotaBusy ? '提交中…' : editingQuotaId ? '保存修改' : '确认提交审核' }}</button>
        </div>
      </form>
    </div>
  </main>
</template>
