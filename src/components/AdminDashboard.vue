<script setup>
import { parseStudentList } from '../student-list.js'
import { inject, computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, formatTime } from '../api.js'
import AdminAnnouncement from './AdminAnnouncement.vue'

const groups = inject('groups')
const activeSection = inject('active')
const batchSection = ref(null)
const emit = defineEmits(['notify'])
const users = ref([])
const usageError = ref('')
const selected = ref(new Set())
const loading = ref(true)
const busy = ref(false)
const batchProgress = ref({ completed: 0, total: 0 })
const showCreate = ref(false)
const batchText = ref('')
const credentials = ref([])
const logs = ref([])
const search = ref('')
const accountFilter = ref('all')
const environmentFilter = ref('all')
const imageFilter = ref('all')
const imageVersions = ref([])
const defaultImageVersion = ref('dsh-0.1.5-rc.1')
const batchImageVersion = ref('stable')
const selectedImageVersion = ref('stable')
const sortKey = ref('createdAt')
const sortDirection = ref('desc')
const page = ref(1)
const pageSize = ref(25)
const actionUser = ref(null)
const details = ref(null)
const detailsLoading = ref(false)
const detailsError = ref('')
const detailBusy = ref(false)
const editDisplayName = ref('')
const quotaInput = ref('')
const showQuotaSettings = ref(false)
const quotaSettingsBusy = ref(false)
const batchQuotaBusy = ref(false)
const defaultQuotaInput = ref('')
const batchQuotaInput = ref('')
const bonusPercentInput = ref('5')
const bonusDelayInput = ref('15')
const quotaPolicy = ref({ weeklyQuota: null, firstBonusPercent: 5, firstBonusDelayMinutes: 15 })
const quotaRequests = ref([])
const showTemporaryKeySettings = ref(false)
const temporaryKeySettingsBusy = ref(false)
const temporaryKeyMaxHours = ref(336)
const temporaryKeys = ref([])
const pendingQuotaRequests = computed(() => quotaRequests.value.filter((request) => request.status === 'pending'))
const reviewAmounts = ref({})
const reviewBusy = ref(null)
const showRuntimeSettings = ref(false)
const settingsBusy = ref(false)
const managedContainers = ref(0)
const resources = ref(null)
const resourcesExpanded = ref(localStorage.getItem('vibe.resourceBoardExpanded') !== '0')
const runtimeForm = ref({
  CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
  ANTHROPIC_MODEL: 'claude-opus-4-7',
  DSH_MODEL: 'gpt-5.6-sol',
  DSH_MODELS: 'gpt-5.6-sol,gpt-6-astra,claude-opus-4-7',
  DSH_DISABLED_MODELS: 'deepseek-flash,deepseek-v4-flash-vision-exp',
  CONTAINER_HTTP_PROXY: 'http://host.docker.internal:10809',
  CONTAINER_NO_PROXY: '127.0.0.1,localhost,host.docker.internal'
})
let pollTimer

const tokenStats = ref(null)
const tokenStatsLoading = ref(false)
const tokenStatsError = ref('')
const rangeStart = ref('')
const rangeEnd = ref('')
const activePreset = ref('7d')
const tokenBoardExpanded = ref(false)
const tokenUserPage = ref(1)
const tokenUserPageSize = ref(25)
let tokenStatsRequestId = 0

watch(resourcesExpanded, (value) => localStorage.setItem('vibe.resourceBoardExpanded', value ? '1' : '0'))

const filtered = computed(() => {
  const term = search.value.trim().toLowerCase()
  const result = users.value.filter((user) => {
    const matchesTerm = !term || user.username.toLowerCase().includes(term) || user.displayName.toLowerCase().includes(term)
    const matchesAccount = accountFilter.value === 'all' ||
      (accountFilter.value === 'enabled' && !user.disabled) ||
      (accountFilter.value === 'disabled' && user.disabled) ||
      (accountFilter.value === 'unmapped' && !user.relay?.userId)
    const matchesEnvironment = environmentFilter.value === 'all' || user.container.status === environmentFilter.value
    const matchesImage = imageFilter.value === 'all' || user.imageVersion === imageFilter.value
    return matchesTerm && matchesAccount && matchesEnvironment && matchesImage
  })
  return [...result].sort((left, right) => {
    let comparison = 0
    if (sortKey.value === 'student') {
      comparison = left.displayName.localeCompare(right.displayName, 'zh-CN', { numeric: true }) ||
        left.username.localeCompare(right.username, undefined, { numeric: true })
    } else if (sortKey.value === 'account') {
      comparison = Number(left.disabled) - Number(right.disabled)
    } else if (sortKey.value === 'environment') {
      const order = { running: 0, stopped: 1, missing: 2 }
      comparison = order[left.container.status] - order[right.container.status]
    } else if (sortKey.value === 'activity') {
      comparison = Number(left.container.lastActivity || 0) - Number(right.container.lastActivity || 0)
    } else if (sortKey.value === 'usedQuota') {
      const leftQuota = left.relay?.usedQuota
      const rightQuota = right.relay?.usedQuota
      // Keep unavailable totals last in either direction; zero is a known total.
      if ((leftQuota == null) !== (rightQuota == null)) return leftQuota == null ? 1 : -1
      comparison = (leftQuota ?? 0) - (rightQuota ?? 0)
    } else {
      comparison = Number(left.createdAt || 0) - Number(right.createdAt || 0)
    }
    return (comparison || left.id - right.id) * (sortDirection.value === 'asc' ? 1 : -1)
  })
})
const totalPages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize.value)))
const pagedUsers = computed(() => filtered.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))
const pageStart = computed(() => filtered.value.length ? (page.value - 1) * pageSize.value + 1 : 0)
const pageEnd = computed(() => Math.min(page.value * pageSize.value, filtered.value.length))
const pageButtons = computed(() => {
  const start = Math.max(1, Math.min(page.value - 2, totalPages.value - 4))
  const end = Math.min(totalPages.value, start + 4)
  return Array.from({ length: end - start + 1 }, (_, index) => start + index)
})
const allVisibleSelected = computed(() => pagedUsers.value.length > 0 && pagedUsers.value.every((user) => selected.value.has(user.id)))
const selectedUsers = computed(() => users.value.filter((user) => selected.value.has(user.id)))
const selectedPreview = computed(() => {
  const names = selectedUsers.value.slice(0, 4).map((user) => user.displayName).join('、')
  return selectedUsers.value.length > 4 ? `${names} 等 ${selectedUsers.value.length} 人` : names
})
const stats = computed(() => ({
  total: users.value.length,
  running: users.value.filter((user) => user.container.status === 'running').length,
  stopped: users.value.filter((user) => user.container.status === 'stopped').length,
  disabled: users.value.filter((user) => user.disabled).length
}))
const tokenUserTotalPages = computed(() => Math.max(1, Math.ceil((tokenStats.value?.byUser?.length || 0) / tokenUserPageSize.value)))
const pagedTokenUsers = computed(() => {
  const users = tokenStats.value?.byUser || []
  const start = (tokenUserPage.value - 1) * tokenUserPageSize.value
  return users.slice(start, start + tokenUserPageSize.value)
})

const runtime = computed(() => resources.value?.containers?.runtime || null)
const hostMemoryPercent = computed(() => percent(resources.value?.host?.memory?.used, resources.value?.host?.memory?.total))
const hostSwapPercent = computed(() => percent(resources.value?.host?.swap?.used, resources.value?.host?.swap?.total))
const hostDiskPercent = computed(() => percent(resources.value?.host?.disk?.used, resources.value?.host?.disk?.total))
const hostInodePercent = computed(() => percent(resources.value?.host?.disk?.inodeUsed, resources.value?.host?.disk?.inodeTotal))
const hostLoadPercent = computed(() => percent(resources.value?.host?.load?.[0], resources.value?.host?.cpuCount))
const containerMemoryPercent = computed(() => percent(runtime.value?.memoryUsedBytes, runtime.value?.memoryCeilingBytes))
const containerSwapPercent = computed(() => percent(runtime.value?.swapUsedBytes, runtime.value?.swapCeilingBytes))
// Only the busiest containers are worth listing; the rest are one click away via the student table.
const topConsumers = computed(() => (runtime.value?.containers || []).slice(0, 6))

async function setTeamwork(enabled, ids = [...selected.value]) {
  busy.value = true
  try {
    await api('/lab-api/admin/teamwork/accounts', { method: 'PATCH', body: { userIds: ids, enabled } })
    if (actionUser.value && ids.includes(actionUser.value.id)) actionUser.value.teamworkEnabled = enabled
    await refresh(true)
    emit('notify', enabled ? '已向选中学生开放团队协作，刷新页面后可见' : '已关闭选中学生的团队协作权限，文件和成员记录保留')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function refresh(quiet = false) {
  try {
    const [userResult, resourceResult, requestResult] = await Promise.all([
      api('/lab-api/admin/users'),
      api('/lab-api/admin/resources'),
      api('/lab-api/admin/quota-requests')
    ])
    users.value = userResult.users
    usageError.value = userResult.usageError || ''
    imageVersions.value = userResult.imageVersions || []
    defaultImageVersion.value = userResult.defaultImageVersion || 'dsh-0.1.5-rc.1'
    if (!imageVersions.value.some((entry) => entry.id === batchImageVersion.value)) batchImageVersion.value = imageVersions.value[0]?.id || 'stable'
    resources.value = resourceResult
    quotaRequests.value = requestResult.requests
    const existingIds = new Set(users.value.map((user) => user.id))
    selected.value = new Set([...selected.value].filter((id) => existingIds.has(id)))
  }
  catch (error) { if (!quiet) emit('notify', error.message, 'error') }
  finally { loading.value = false }
}

function percent(used, total) {
  return total > 0 ? Math.min(100, Math.round(used / total * 100)) : 0
}

function formatBytes(value) {
  const bytes = Number(value || 0)
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function formatLoad(value) {
  return Number(value || 0).toFixed(2)
}

// Bar colour: neutral is fine, amber means watch it, orange means students will notice.
function levelTone(value, warnAt = 80, dangerAt = 92) {
  const amount = Number(value) || 0
  if (amount >= dangerAt) return 'danger'
  if (amount >= warnAt) return 'warn'
  return ''
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  if (hours) return `${hours} 小时 ${minutes} 分`
  return `${minutes} 分钟`
}

function formatCount(value) {
  return Number(value || 0).toLocaleString('zh-CN')
}

function toLocalInput(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function setTokenRange(preset) {
  const now = new Date()
  const start = new Date(now)
  if (preset === 'today') start.setHours(0, 0, 0, 0)
  else if (preset === '7d') start.setDate(now.getDate() - 7)
  else if (preset === '30d') start.setDate(now.getDate() - 30)
  activePreset.value = preset
  rangeStart.value = toLocalInput(start)
  rangeEnd.value = toLocalInput(now)
  loadTokenStats()
}

function toggleTokenBoard() {
  tokenBoardExpanded.value = !tokenBoardExpanded.value
  if (tokenBoardExpanded.value && !rangeStart.value) setTokenRange('7d')
}

function markCustomTokenRange() {
  activePreset.value = ''
  tokenStatsRequestId += 1
  tokenStatsLoading.value = false
}

function formatTokens(value) {
  const amount = Number(value || 0)
  if (amount >= 1e9) return `${(amount / 1e9).toFixed(2)}B`
  if (amount >= 1e6) return `${(amount / 1e6).toFixed(2)}M`
  if (amount >= 1e3) return `${(amount / 1e3).toFixed(1)}K`
  return amount.toLocaleString('zh-CN')
}

async function loadTokenStats() {
  const requestId = ++tokenStatsRequestId
  const startMs = new Date(rangeStart.value).getTime()
  const endMs = new Date(rangeEnd.value).getTime()
  if (!rangeStart.value || !rangeEnd.value || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs) {
    tokenStatsLoading.value = false
    tokenStatsError.value = '请选择有效的时间范围'
    return
  }
  tokenStatsLoading.value = true
  tokenStatsError.value = ''
  try {
    const stats = await api(`/lab-api/admin/token-stats?start=${startMs}&end=${endMs}`)
    if (requestId === tokenStatsRequestId) tokenStats.value = stats
  } catch (error) {
    if (requestId === tokenStatsRequestId) tokenStatsError.value = error.message
  } finally {
    if (requestId === tokenStatsRequestId) tokenStatsLoading.value = false
  }
}

async function loadLogs() {
  try { logs.value = (await api('/lab-api/admin/logs')).logs }
  catch (error) { emit('notify', error.message, 'error') }
}

function toggle(id) {
  const next = new Set(selected.value)
  next.has(id) ? next.delete(id) : next.add(id)
  selected.value = next
}

function toggleAll() {
  const next = new Set(selected.value)
  if (allVisibleSelected.value) pagedUsers.value.forEach((user) => next.delete(user.id))
  else pagedUsers.value.forEach((user) => next.add(user.id))
  selected.value = next
}

function changeSort(key) {
  if (sortKey.value === key) sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc'
  else {
    sortKey.value = key
    sortDirection.value = ['activity', 'createdAt', 'usedQuota'].includes(key) ? 'desc' : 'asc'
  }
}

function sortIndicator(key) {
  return sortKey.value === key ? (sortDirection.value === 'asc' ? '↑' : '↓') : '↕'
}

function resetListControls() {
  search.value = ''
  accountFilter.value = 'all'
  environmentFilter.value = 'all'
  imageFilter.value = 'all'
  sortKey.value = 'createdAt'
  sortDirection.value = 'desc'
}

async function openCreate() {
  const available = groups.value.filter(group => !group.archived)
  if (!available.length) return emit('notify', '请先在教学班管理中创建在授班级', 'warning')
  batchSection.value = available.find(group => group.id === activeSection.value?.id)?.id ?? available[0].id
  showCreate.value = true
  if (quotaPolicy.value.weeklyQuota === null) await loadQuotaSettings(true).catch(() => {})
}

async function createUsers() {
  busy.value = true
  try {
    const input = parseStudentList(batchText.value, { allowUsernameOnly: true })
    batchProgress.value = { completed: 0, total: input.length }
    const response = await fetch('/lab-api/admin/users/batch', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ users: input,sectionId:batchSection.value })
    })
    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw new Error(data.error || `请求失败（${response.status}）`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let completedUsers = null
    while (true) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        if (!line) continue
        const event = JSON.parse(line)
        if (event.type === 'progress') batchProgress.value = { completed: event.completed, total: event.total }
        if (event.type === 'complete') completedUsers = event.users
        if (event.type === 'error') throw new Error(event.error)
      }
      if (done) break
    }
    if (!completedUsers) throw new Error('创建连接意外中断，请刷新列表确认结果')
    credentials.value = completedUsers
    batchText.value = ''
    await refresh(true)
    emit('notify', `已创建 ${credentials.value.length} 个账号，请立即保存初始密码`)
  } catch (error) {
    emit('notify', error.message, 'error')
  } finally {
    busy.value = false
    batchProgress.value = { completed: 0, total: 0 }
  }
}

async function batchAction(action, ids = [...selected.value], options = {}) {
  if (!ids.length) return emit('notify', '请先选择学生', 'error')
  const labels = {
    start: '启动环境', stop: '停止环境', destroy: '销毁容器', recreate: '重建并应用配置', set_image_version: '调整目标镜像版本', purge_workspace: '清空工作区',
    enable: '启用账号', disable: '禁用账号', delete_account: '彻底删除账号'
  }
  if (['destroy', 'disable', 'recreate'].includes(action) && !window.confirm(`确定要对 ${ids.length} 名学生执行“${labels[action]}”吗？${action === 'recreate' ? ' workspace 会保留，运行中的容器会短暂中断。' : ''}`)) return
  let confirmation
  if (action === 'purge_workspace') {
    confirmation = window.prompt(`这会永久删除 ${ids.length} 名学生的全部工作区文件。请输入 PURGE 继续：`)
    if (confirmation !== 'PURGE') return
  }
  if (action === 'delete_account') {
    confirmation = window.prompt(`这会永久删除 ${ids.length} 名学生的平台账号、会话、容器、工作区和模型中转站账户。请输入 DELETE 继续：`)
    if (confirmation !== 'DELETE') return
  }
  busy.value = true
  try {
    const { results } = await api('/lab-api/admin/users/batch-action', {
      method: 'POST', body: { userIds: ids, action, confirm: confirmation, ...options }
    })
    const failed = results.filter((item) => !item.ok)
    selected.value = new Set()
    await refresh(true)
    emit('notify', failed.length ? `操作完成，${failed.length} 项失败` : `${labels[action]}操作已完成`, failed.length ? 'error' : 'success')
    return !failed.length
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function manageAction(action) {
  const user = actionUser.value
  if (!user) return
  const completed = await batchAction(action, [user.id])
  if (completed) actionUser.value = null
}

async function openManagement(user) {
  actionUser.value = user
  details.value = null
  detailsError.value = ''
  editDisplayName.value = user.displayName
  quotaInput.value = ''
  selectedImageVersion.value = user.imageVersion
  await loadDetails(user)
}

function closeManagement() {
  actionUser.value = null
  details.value = null
  detailsError.value = ''
}

async function saveImageVersion() {
  const user = actionUser.value
  if (!user) return
  const completed = await batchAction('set_image_version', [user.id], { imageVersion: selectedImageVersion.value })
  if (completed) actionUser.value = null
}

function imageVersionLabel(id) {
  return imageVersions.value.find((entry) => entry.id === id)?.label || id
}

async function loadDetails(user = actionUser.value) {
  if (!user) return
  detailsLoading.value = true
  detailsError.value = ''
  try {
    const result = await api(`/lab-api/admin/users/${user.id}/details`)
    if (actionUser.value?.id !== user.id) return
    details.value = result
    editDisplayName.value = result.user.displayName
    quotaInput.value = result.relay.live.user ? String(result.relay.live.user.quota) : ''
  } catch (error) {
    detailsError.value = error.message
  } finally { detailsLoading.value = false }
}

async function saveStudentInfo() {
  if (!actionUser.value) return
  detailBusy.value = true
  try {
    await api(`/lab-api/admin/users/${actionUser.value.id}`, {
      method: 'PATCH', body: { displayName: editDisplayName.value }
    })
    actionUser.value.displayName = editDisplayName.value.trim()
    await refresh(true)
    emit('notify', '学生信息已更新')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { detailBusy.value = false }
}

async function saveRelayQuota() {
  if (!actionUser.value) return
  detailBusy.value = true
  try {
    await api(`/lab-api/admin/users/${actionUser.value.id}/relay/quota`, {
      method: 'POST', body: { quota: Number(quotaInput.value) }
    })
    await loadDetails(actionUser.value)
    emit('notify', '中转站额度已更新')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { detailBusy.value = false }
}

async function toggleRelayStatus() {
  const liveUser = details.value?.relay.live.user
  if (!actionUser.value || !liveUser) return
  detailBusy.value = true
  try {
    await api(`/lab-api/admin/users/${actionUser.value.id}/relay/status`, {
      method: 'POST', body: { enabled: !liveUser.enabled }
    })
    await loadDetails(actionUser.value)
    emit('notify', `中转站账号已${liveUser.enabled ? '停用' : '启用'}`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { detailBusy.value = false }
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString('zh-CN')
}

function quotaValue(value) {
  if (value === '' || value === null || value === undefined) return null
  const quota = Number(value)
  return Number.isSafeInteger(quota) && quota >= 0 && quota <= 2_147_483_647 ? quota : null
}

function quotaStatusText(status) {
  return ({ scheduled: '等待自动发放', processing: '发放中', pending: '待人工审核', approved: '已批准', rejected: '已拒绝', withdrawn: '已撤回' })[status] || status
}

async function loadQuotaSettings(quiet = false) {
  try {
    const result = await api('/lab-api/admin/relay-settings')
    quotaPolicy.value = { ...result.settings }
    defaultQuotaInput.value = String(result.settings.weeklyQuota)
    bonusPercentInput.value = String(result.settings.firstBonusPercent)
    bonusDelayInput.value = String(result.settings.firstBonusDelayMinutes)
  } catch (error) {
    if (!quiet) emit('notify', error.message, 'error')
    throw error
  }
}

async function openQuotaSettings() {
  showQuotaSettings.value = true
  quotaSettingsBusy.value = true
  try {
    await loadQuotaSettings()
    if (batchQuotaInput.value === '') batchQuotaInput.value = String(quotaPolicy.value.weeklyQuota)
  } catch {
    // loadQuotaSettings has already surfaced the error.
  } finally { quotaSettingsBusy.value = false }
}

async function openTemporaryKeySettings() {
  showTemporaryKeySettings.value = true
  temporaryKeySettingsBusy.value = true
  try {
    const [settingsResult, keysResult] = await Promise.all([
      api('/lab-api/admin/temporary-key-settings'),
      api('/lab-api/admin/temporary-keys')
    ])
    temporaryKeyMaxHours.value = settingsResult.settings.maxHours
    temporaryKeys.value = keysResult.keys
  } catch (error) { emit('notify', error.message, 'error') }
  finally { temporaryKeySettingsBusy.value = false }
}

async function saveTemporaryKeySettings() {
  const value = Number(temporaryKeyMaxHours.value)
  if (!Number.isInteger(value) || value < 1 || value > 336) return emit('notify', '最长有效期需为 1–336 小时', 'error')
  temporaryKeySettingsBusy.value = true
  try {
    const result = await api('/lab-api/admin/temporary-key-settings', { method: 'PUT', body: { maxHours: value } })
    temporaryKeyMaxHours.value = result.settings.maxHours
    emit('notify', '临时 Key 有效期上限已保存')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { temporaryKeySettingsBusy.value = false }
}

async function revokeTemporaryKey(key) {
  if (!window.confirm(`确定撤销 ${key.displayName} 的临时 Key #${key.id} 吗？`)) return
  temporaryKeySettingsBusy.value = true
  try {
    await api(`/lab-api/admin/temporary-keys/${key.id}/revoke`, { method: 'POST' })
    key.status = 'revoked'
    emit('notify', '临时 Key 已撤销')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { temporaryKeySettingsBusy.value = false }
}

async function saveDefaultQuota() {
  const weeklyQuota = quotaValue(defaultQuotaInput.value)
  const firstBonusPercent = Number(bonusPercentInput.value)
  const firstBonusDelayMinutes = Number(bonusDelayInput.value)
  if (weeklyQuota === null || !Number.isInteger(firstBonusPercent) || firstBonusPercent < 1 || firstBonusPercent > 100 || !Number.isInteger(firstBonusDelayMinutes) || firstBonusDelayMinutes < 1 || firstBonusDelayMinutes > 1440) return emit('notify', '请输入有效的额度策略', 'error')
  quotaSettingsBusy.value = true
  try {
    const result = await api('/lab-api/admin/relay-settings', {
      method: 'PUT', body: { weeklyQuota, firstBonusPercent, firstBonusDelayMinutes }
    })
    quotaPolicy.value = { ...result.settings }
    defaultQuotaInput.value = String(result.settings.weeklyQuota)
    emit('notify', '周额度与首次申请策略已保存')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { quotaSettingsBusy.value = false }
}

async function reviewQuotaRequest(request, decision) {
  const amount = Number(reviewAmounts.value[request.id])
  if (decision === 'approve' && (quotaValue(amount) === null || amount === 0)) return emit('notify', '请输入要增加的正整数额度', 'error')
  reviewBusy.value = request.id
  try {
    await api(`/lab-api/admin/quota-requests/${request.id}/review`, { method: 'POST', body: { decision, amount } })
    await refresh(true)
    emit('notify', decision === 'approve' ? `已为 ${request.displayName} 增加 ${amount} 单位额度` : `已拒绝 ${request.displayName} 的申请`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { reviewBusy.value = null }
}

async function applyBatchQuota() {
  const ids = [...selected.value]
  const quota = quotaValue(batchQuotaInput.value)
  if (!ids.length) return emit('notify', '请先选择学生', 'error')
  if (quota === null) return emit('notify', '请输入有效的批量额度整数', 'error')
  if (!window.confirm(`确定将 ${ids.length} 名学生的剩余额度统一覆盖为 ${formatNumber(quota)} 吗？`)) return
  batchQuotaBusy.value = true
  try {
    const { results } = await api('/lab-api/admin/relay/quota/batch', {
      method: 'POST', body: { userIds: ids, quota }
    })
    const failed = results.filter((item) => !item.ok)
    selected.value = new Set(failed.map((item) => item.id))
    if (!failed.length) showQuotaSettings.value = false
    emit(
      'notify',
      failed.length ? `已更新 ${results.length - failed.length} 人，${failed.length} 人失败并保持选中` : `已统一更新 ${results.length} 名学生的额度`,
      failed.length ? 'error' : 'success'
    )
  } catch (error) { emit('notify', error.message, 'error') }
  finally { batchQuotaBusy.value = false }
}

async function openRuntimeSettings() {
  showRuntimeSettings.value = true
  settingsBusy.value = true
  try {
    const result = await api('/lab-api/admin/runtime-settings')
    runtimeForm.value = { ...result.settings }
    managedContainers.value = result.managedContainers
  } catch (error) { emit('notify', error.message, 'error') }
  finally { settingsBusy.value = false }
}

async function saveRuntimeSettings() {
  settingsBusy.value = true
  try {
    const result = await api('/lab-api/admin/runtime-settings', { method: 'PUT', body: runtimeForm.value })
    runtimeForm.value = { ...result.settings }
    showRuntimeSettings.value = false
    emit('notify', '容器运行配置已保存；请重建已有容器以应用')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { settingsBusy.value = false }
}

async function purgeUser(user) {
  const confirmation = window.prompt(`永久清空 ${user.displayName} 的工作区文件，但保留其平台账号和模型权限。\n请输入账号 ${user.username} 确认：`)
  if (confirmation !== user.username) return
  busy.value = true
  try {
    await api(`/lab-api/admin/users/${user.id}/workspace`, { method: 'DELETE', body: { confirm: confirmation } })
    await refresh(true)
    actionUser.value = null
    emit('notify', `${user.username} 的容器和工作区已永久删除`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function deleteUser(user) {
  const confirmation = window.prompt(`永久删除 ${user.displayName} 的平台账号、登录会话、容器、工作区和模型中转站账户。此操作不可恢复。\n请输入账号 ${user.username} 确认：`)
  if (confirmation !== user.username) return
  busy.value = true
  try {
    await api(`/lab-api/admin/users/${user.id}`, { method: 'DELETE', body: { confirm: confirmation } })
    selected.value.delete(user.id)
    selected.value = new Set(selected.value)
    await refresh(true)
    actionUser.value = null
    emit('notify', `学生账号 ${user.username} 及其全部资源已永久删除`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function resetPassword(user) {
  if (!window.confirm(`重置 ${user.displayName}（${user.username}）的密码？该学生会被登出。`)) return
  try {
    const result = await api(`/lab-api/admin/users/${user.id}/reset-password`, { method: 'POST', body: {} })
    credentials.value = [{ id: user.id, username: user.username, displayName: user.displayName, password: result.password }]
    actionUser.value = null
    showCreate.value = true
    emit('notify', '密码已重置，请将新密码交给学生')
  } catch (error) { emit('notify', error.message, 'error') }
}

function credentialCsv() {
  const escape = (value) => `"${String(value).replaceAll('"', '""')}"`
  return ['账号,姓名,初始密码', ...credentials.value.map((item) => [item.username, item.displayName, item.password].map(escape).join(','))].join('\n')
}

async function copyCredentials() {
  await navigator.clipboard.writeText(credentialCsv())
  emit('notify', '账号凭据已复制')
}

function downloadCredentials() {
  const blob = new Blob(['\ufeff' + credentialCsv()], { type: 'text/csv;charset=utf-8' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `vibe-accounts-${new Date().toISOString().slice(0, 10)}.csv`
  link.click()
  URL.revokeObjectURL(link.href)
}

function closeCreate() {
  credentials.value = []
  showCreate.value = false
}

onMounted(() => {
  refresh()
  loadQuotaSettings(true).catch(() => {})
  pollTimer = setInterval(() => refresh(true), 15_000)
})
onBeforeUnmount(() => clearInterval(pollTimer))

watch([search, accountFilter, environmentFilter, imageFilter, pageSize, sortKey, sortDirection], () => { page.value = 1 })
watch(totalPages, (value) => { if (page.value > value) page.value = value })
watch([tokenStats, tokenUserPageSize], () => { tokenUserPage.value = 1 })
watch(tokenUserTotalPages, (value) => { if (tokenUserPage.value > value) tokenUserPage.value = value })
</script>

<template>
  <main class="dashboard admin-dashboard">
    <section class="admin-heading">
      <div><p class="eyebrow">COURSE OPERATIONS</p><h1>课程运行总览</h1><p>批量管理账号与实验环境，状态每 15 秒自动刷新。</p></div>
      <div class="admin-heading-actions">
        <AdminAnnouncement @notify="(...args) => emit('notify', ...args)" />
        <button class="button secondary" @click="openQuotaSettings">◫ 额度管理<template v-if="pendingQuotaRequests.length">（待审 {{ pendingQuotaRequests.length }}）</template></button>
        <button class="button secondary" @click="openTemporaryKeySettings">⌁ 临时 Key</button>
        <button class="button secondary" @click="openRuntimeSettings">⚙ 容器运行配置</button>
        <button class="button primary" @click="openCreate">＋ 批量创建账号</button>
      </div>
    </section>

    <section class="stats-grid">
      <article><span>学生总数</span><strong>{{ stats.total }}</strong><small>已分配课程账号</small></article>
      <article class="accent"><span>运行中</span><strong>{{ stats.running }}</strong><small>正在使用计算资源</small></article>
      <article><span>已停止</span><strong>{{ stats.stopped }}</strong><small>工作区仍然保留</small></article>
      <article><span>已禁用</span><strong>{{ stats.disabled }}</strong><small>当前无法登录</small></article>
    </section>

    <section class="token-board" :class="{ collapsed: !tokenBoardExpanded }">
      <div class="token-board-heading">
        <div><p class="overline">TOKEN USAGE</p><h2>Token 用量统计</h2></div>
        <div class="token-board-heading-actions">
          <button type="button" class="token-board-toggle" :aria-expanded="tokenBoardExpanded" @click="toggleTokenBoard">{{ tokenBoardExpanded ? '收起' : '展开' }}</button>
        </div>
        <div v-if="tokenBoardExpanded" class="token-range-controls">
          <div class="token-range-presets">
            <button type="button" :class="{ active: activePreset === 'today' }" @click="setTokenRange('today')">今天</button>
            <button type="button" :class="{ active: activePreset === '7d' }" @click="setTokenRange('7d')">近 7 天</button>
            <button type="button" :class="{ active: activePreset === '30d' }" @click="setTokenRange('30d')">近 30 天</button>
          </div>
          <label>从 <input v-model="rangeStart" type="datetime-local" step="1" @change="markCustomTokenRange"></label>
          <label>至 <input v-model="rangeEnd" type="datetime-local" step="1" @change="markCustomTokenRange"></label>
          <button type="button" class="button secondary compact" :disabled="tokenStatsLoading" @click="loadTokenStats">{{ tokenStatsLoading ? '统计中…' : '查询' }}</button>
        </div>
      </div>

      <p v-if="tokenBoardExpanded && tokenStatsError" class="token-stats-error">{{ tokenStatsError }}</p>

      <template v-if="tokenBoardExpanded && tokenStats">
        <div class="token-summary">
          <article><span>输入 Token</span><strong>{{ formatTokens(tokenStats.promptTokens) }}</strong><small>{{ formatCount(tokenStats.promptTokens) }} tokens</small></article>
          <article class="accent"><span>输出 Token</span><strong>{{ formatTokens(tokenStats.completionTokens) }}</strong><small>{{ formatCount(tokenStats.completionTokens) }} tokens</small></article>
          <article><span>合计 Token</span><strong>{{ formatTokens(tokenStats.promptTokens + tokenStats.completionTokens) }}</strong><small>{{ formatCount(tokenStats.promptTokens + tokenStats.completionTokens) }} tokens</small></article>
          <article><span>请求次数</span><strong>{{ formatCount(tokenStats.requests) }}</strong><small>该时间段内调用次数</small></article>
        </div>

        <div class="token-breakdown">
          <div class="token-breakdown-card">
            <h3>按模型分布</h3>
            <p v-if="!tokenStats.byModel.length" class="token-empty">该时间段暂无用量记录</p>
            <div v-else class="token-table-scroll">
              <table>
                <thead><tr><th>模型</th><th>输入</th><th>输出</th><th>合计</th><th>请求数</th></tr></thead>
                <tbody>
                  <tr v-for="item in tokenStats.byModel" :key="item.model">
                    <td>{{ item.model || '未知模型' }}</td>
                    <td>{{ formatTokens(item.promptTokens) }}</td>
                    <td>{{ formatTokens(item.completionTokens) }}</td>
                    <td>{{ formatTokens(item.totalTokens) }}</td>
                    <td>{{ formatCount(item.requests) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="token-breakdown-card">
            <div class="token-breakdown-heading">
              <h3>按学生分布</h3>
              <label>每页 <select v-model.number="tokenUserPageSize"><option :value="10">10</option><option :value="25">25</option><option :value="50">50</option><option :value="100">100</option></select></label>
            </div>
            <p v-if="!tokenStats.byUser.length" class="token-empty">该时间段暂无用量记录</p>
            <div v-else class="token-table-scroll">
              <table>
                <thead><tr><th>学生</th><th>输入</th><th>输出</th><th>合计</th><th>请求数</th></tr></thead>
                <tbody>
                  <tr v-for="item in pagedTokenUsers" :key="item.userId">
                    <td>{{ item.displayName || item.username || `#${item.userId}` }}</td>
                    <td>{{ formatTokens(item.promptTokens) }}</td>
                    <td>{{ formatTokens(item.completionTokens) }}</td>
                    <td>{{ formatTokens(item.totalTokens) }}</td>
                    <td>{{ formatCount(item.requests) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div v-if="tokenUserTotalPages > 1" class="token-breakdown-pagination">
              <span>第 {{ tokenUserPage }} / {{ tokenUserTotalPages }} 页，共 {{ formatCount(tokenStats.byUser.length) }} 名学生</span>
              <nav>
                <button type="button" :disabled="tokenUserPage <= 1" @click="tokenUserPage -= 1">上一页</button>
                <button type="button" :disabled="tokenUserPage >= tokenUserTotalPages" @click="tokenUserPage += 1">下一页</button>
              </nav>
            </div>
          </div>
        </div>
      </template>
    </section>

    <section v-if="pendingQuotaRequests.length" class="quota-review-board">
      <div class="quota-review-heading"><div><p class="overline">MANUAL REVIEW</p><h2>额度申请待审核</h2></div><strong>{{ pendingQuotaRequests.length }} 项</strong></div>
      <article v-for="request in pendingQuotaRequests" :key="request.id">
        <div><h3>{{ request.displayName }} <small>@{{ request.username }}</small></h3><p>{{ request.reason }}</p><small>{{ formatTime(request.createdAt) }} · 第 {{ request.requestNumber }} 次申请</small></div>
        <div class="quota-review-actions">
          <input v-model="reviewAmounts[request.id]" type="number" min="1" max="2147483647" step="1" placeholder="增加额度">
          <button class="button primary compact" :disabled="reviewBusy === request.id" @click="reviewQuotaRequest(request, 'approve')">批准并发放</button>
          <button class="button secondary compact danger-text" :disabled="reviewBusy === request.id" @click="reviewQuotaRequest(request, 'reject')">拒绝</button>
        </div>
      </article>
    </section>

    <section v-if="resources" class="resource-board">
      <div class="resource-board-heading">
        <div><p class="overline">RESOURCE CAPACITY</p><h2>资源看板</h2></div>
        <div class="resource-board-controls">
          <div v-if="!resourcesExpanded" class="resource-glance">
            <span>内存 <b>{{ hostMemoryPercent }}%</b></span>
            <span>SWAP <b>{{ hostSwapPercent }}%</b></span>
            <span>容器 <b>{{ resources.containers.running }}</b>/{{ resources.containers.managed }}</span>
            <span :class="{ alert: resources.host.oomKills > 0 }">OOM <b>{{ formatCount(resources.host.oomKills) }}</b></span>
          </div>
          <small class="resource-refresh-note">每 15 秒刷新</small>
          <button class="resource-toggle" type="button" :aria-expanded="resourcesExpanded" @click="resourcesExpanded = !resourcesExpanded">
            {{ resourcesExpanded ? '收起' : '展开' }}
            <i class="resource-chevron" :class="{ open: resourcesExpanded }"></i>
          </button>
        </div>
      </div>

      <div v-show="resourcesExpanded" class="resource-body">
        <div class="resource-metrics">
          <article>
            <div><span>主机内存</span><strong>{{ hostMemoryPercent }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(hostMemoryPercent)" :style="{ width: `${hostMemoryPercent}%` }"></i></div>
            <small>已用 {{ formatBytes(resources.host.memory.used) }} · 可用 {{ formatBytes(resources.host.memory.available) }} / {{ formatBytes(resources.host.memory.total) }}</small>
          </article>
          <article>
            <div><span>交换分区 SWAP</span><strong>{{ hostSwapPercent }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(hostSwapPercent)" :style="{ width: `${hostSwapPercent}%` }"></i></div>
            <small>已用 {{ formatBytes(resources.host.swap.used) }} · 空闲 {{ formatBytes(resources.host.swap.free) }} / {{ formatBytes(resources.host.swap.total) }}</small>
          </article>
          <article>
            <div><span>数据盘</span><strong>{{ hostDiskPercent }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(hostDiskPercent)" :style="{ width: `${hostDiskPercent}%` }"></i></div>
            <small>已用 {{ formatBytes(resources.host.disk.used) }} · 可用 {{ formatBytes(resources.host.disk.free) }} / {{ formatBytes(resources.host.disk.total) }}</small>
            <small class="resource-subnote">inode {{ hostInodePercent }}% · {{ formatCount(resources.host.disk.inodeUsed) }} / {{ formatCount(resources.host.disk.inodeTotal) }}</small>
          </article>
          <article>
            <div><span>CPU 负载</span><strong>{{ formatLoad(resources.host.load[0]) }}</strong></div>
            <div class="resource-track"><i :class="levelTone(hostLoadPercent)" :style="{ width: `${hostLoadPercent}%` }"></i></div>
            <small>1/5/15 分钟 {{ formatLoad(resources.host.load[0]) }} / {{ formatLoad(resources.host.load[1]) }} / {{ formatLoad(resources.host.load[2]) }} · {{ resources.host.cpuCount }} 核 · 忙 {{ resources.host.cpuBusy }}%</small>
          </article>
        </div>

        <div class="resource-metrics secondary">
          <article>
            <div><span>内存压力 PSI</span><strong>{{ resources.host.pressure.full10.toFixed(2) }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(resources.host.pressure.full10, 2, 5)" :style="{ width: `${Math.min(100, resources.host.pressure.full10 * 10)}%` }"></i></div>
            <small>任务因缺内存停顿的时间占比 · some {{ resources.host.pressure.some10.toFixed(2) }}% / full {{ resources.host.pressure.full10.toFixed(2) }}%</small>
          </article>
          <article>
            <div><span>OOM 击杀</span><strong>{{ formatCount(resources.host.oomKills) }}</strong></div>
            <div class="resource-track"><i :class="resources.host.oomKills > 0 ? 'danger' : ''" :style="{ width: resources.host.oomKills > 0 ? '100%' : '0%' }"></i></div>
            <small>主机自开机累计 · 运行容器内共 {{ formatCount(runtime?.oomKills) }} 次</small>
          </article>
          <article>
            <div><span>容器内存实占</span><strong>{{ containerMemoryPercent }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(containerMemoryPercent)" :style="{ width: `${containerMemoryPercent}%` }"></i></div>
            <small>{{ formatBytes(runtime?.memoryUsedBytes) }} / 上限 {{ formatBytes(runtime?.memoryCeilingBytes) }} · {{ runtime?.running || 0 }} 个运行中</small>
          </article>
          <article>
            <div><span>容器交换实占</span><strong>{{ containerSwapPercent }}%</strong></div>
            <div class="resource-track"><i :class="levelTone(containerSwapPercent)" :style="{ width: `${containerSwapPercent}%` }"></i></div>
            <small>{{ formatBytes(runtime?.swapUsedBytes) }} / 上限 {{ formatBytes(runtime?.swapCeilingBytes) }}</small>
          </article>
        </div>

        <div v-if="topConsumers.length" class="resource-consumers">
          <div class="resource-consumers-heading">
            <h3>容器资源占用</h3>
            <small>按内存占用排序，显示前 {{ topConsumers.length }} 个</small>
          </div>
          <div v-for="item in topConsumers" :key="item.name" class="resource-consumer">
            <div class="resource-consumer-name">
              {{ item.name }}
              <span v-if="item.oomKills" class="resource-oom-badge" :title="`该容器累计被 OOM 击杀 ${item.oomKills} 次`">OOM ×{{ item.oomKills }}</span>
            </div>
            <div v-if="!item.unlimited" class="resource-track"><i :class="levelTone(percent(item.memoryBytes, item.memoryMaxBytes))" :style="{ width: `${percent(item.memoryBytes, item.memoryMaxBytes)}%` }"></i></div>
            <div v-else class="resource-unlimited">未设内存上限</div>
            <div class="resource-consumer-values">
              <span>{{ formatBytes(item.memoryBytes) }} / {{ item.unlimited ? '不限' : formatBytes(item.memoryMaxBytes) }}</span>
              <span>SWAP {{ formatBytes(item.swapBytes) }}</span>
            </div>
          </div>
        </div>

        <p class="resource-capacity-note">
          运行中容器内存上限合计 {{ formatBytes(runtime?.memoryCeilingBytes) }} · 交换上限合计 {{ formatBytes(runtime?.swapCeilingBytes) }} · 合计 {{ formatBytes((runtime?.memoryCeilingBytes || 0) + (runtime?.swapCeilingBytes || 0)) }}<span v-if="runtime?.unlimited"> · 另有 {{ runtime.unlimited }} 个容器未设内存上限</span>
          <span class="resource-note-detail">主机已运行 {{ formatDuration(resources.host.uptimeSeconds) }} · 页面配置 {{ resources.containers.memoryLimit }} 内存 / {{ resources.containers.cpuLimit }} CPU</span>
          <span v-if="resources.containers.driftedLimits > 0" class="resource-drift-warning">⚠ {{ resources.containers.driftedLimits }} 个运行中容器仍在使用创建时的旧内存上限，改完 .env 需要对存量容器执行 docker update 才会生效</span>
          <span v-if="runtime && !runtime.available" class="resource-drift-warning">⚠ 无法读取 Docker 实时数据（{{ runtime.reason }}），容器实占与上限暂按 0 显示</span>
        </p>
      </div>
    </section>

    <section class="table-card">
      <div class="table-toolbar">
        <div class="search-box"><span>⌕</span><input v-model="search" placeholder="搜索账号或姓名"></div>
        <div class="list-filters">
          <select v-model="accountFilter" aria-label="筛选账号状态">
            <option value="all">全部账号</option><option value="enabled">账号正常</option><option value="disabled">账号禁用</option><option value="unmapped">中转未分配</option>
          </select>
          <select v-model="environmentFilter" aria-label="筛选环境状态">
            <option value="all">全部环境</option><option value="running">运行中</option><option value="stopped">已停止</option><option value="missing">未初始化</option>
          </select>
          <select v-model="imageFilter" aria-label="筛选镜像通道">
            <option value="all">全部版本</option><option v-for="entry in imageVersions" :key="entry.id" :value="entry.id">{{ entry.label }}</option>
          </select>
          <button v-if="search || accountFilter !== 'all' || environmentFilter !== 'all' || imageFilter !== 'all' || sortKey !== 'createdAt'" class="clear-filters" @click="resetListControls">重置</button>
        </div>
        <div v-if="selected.size" class="batch-tools">
          <strong>已选 <b>{{ selected.size }}</b> 人</strong>
          <span class="batch-group">
            <button class="quota-batch-button" @click="openQuotaSettings">设置额度</button>
            <button @click="batchAction('enable')">启用账号</button><button @click="batchAction('disable')">禁用账号</button>
          </span>
          <span class="batch-group">
            <button @click="batchAction('start')">启动环境</button><button @click="batchAction('stop')">停止环境</button>
            <select v-model="batchImageVersion" aria-label="批量目标镜像"><option v-for="entry in imageVersions" :key="entry.id" :value="entry.id">{{ entry.label }}</option></select>
            <button class="canary-action" @click="batchAction('set_image_version', [...selected], { imageVersion: batchImageVersion })">设置目标版本</button>
            <button @click="batchAction('recreate')">重建并应用配置</button>
          </span>
          <span class="batch-group"><button :disabled="busy" @click="setTeamwork(true)">开放团队协作</button><button :disabled="busy" @click="setTeamwork(false)">关闭团队协作</button></span>
          <span class="batch-group batch-danger-group">
            <button class="danger-text" @click="batchAction('destroy')">销毁容器</button>
            <button class="danger-text" @click="batchAction('purge_workspace')">清空工作区</button>
            <button class="danger-text" @click="batchAction('delete_account')">彻底删除账号</button>
          </span>
          <button class="batch-cancel" @click="selected = new Set()">取消选择</button>
        </div>
        <button class="button secondary compact" :disabled="loading" @click="refresh()">刷新</button>
      </div>
      <div class="table-scroll">
        <table>
          <caption v-if="usageError" class="student-usage-error" role="status">{{ usageError }}</caption>
          <thead><tr>
            <th><input type="checkbox" title="选择当前页" :checked="allVisibleSelected" @change="toggleAll"></th>
            <th><button class="sort-button" @click="changeSort('student')">学生 {{ sortIndicator('student') }}</button></th>
            <th><button class="sort-button" @click="changeSort('account')">账号状态 {{ sortIndicator('account') }}</button></th>
            <th>中转站映射</th>
            <th class="student-used-quota" :aria-sort="sortKey === 'usedQuota' ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'"><button class="sort-button" title="个人中转账号累计消耗的额度，含临时 Key；点击排序" @click="changeSort('usedQuota')">累计已用额度（单位） {{ sortIndicator('usedQuota') }}</button></th>
            <th>目标版本</th>
            <th><button class="sort-button" @click="changeSort('environment')">环境 {{ sortIndicator('environment') }}</button></th>
            <th><button class="sort-button" @click="changeSort('activity')">最近活动 {{ sortIndicator('activity') }}</button></th>
            <th>操作</th>
          </tr></thead>
          <tbody>
            <tr v-if="!filtered.length"><td colspan="9" class="empty-row">{{ loading ? '正在加载…' : '还没有学生账号' }}</td></tr>
            <tr v-for="user in pagedUsers" :key="user.id">
              <td><input type="checkbox" :checked="selected.has(user.id)" @change="toggle(user.id)"></td>
              <td><div class="student-cell"><span>{{ user.displayName.slice(0, 1).toUpperCase() }}</span><div><strong>{{ user.displayName }}</strong><small>@{{ user.username }}</small></div></div></td>
              <td><span class="account-state" :class="{ disabled: user.disabled }">{{ user.disabled ? '已禁用' : '正常' }}</span></td>
              <td>
                <div v-if="user.relay?.userId" class="relay-cell">
                  <strong>{{ user.relay.username }}</strong>
                  <small>User #{{ user.relay.userId }} · Token #{{ user.relay.tokenId }}</small>
                </div>
                <span v-else class="model-state">未分配</span>
              </td>
              <td class="student-used-quota" :title="user.relay?.usedQuota == null ? (user.relay?.userId ? '累计额度暂不可用' : '未分配中转账号') : '个人中转账号累计消耗的额度（单位）'">{{ user.relay?.usedQuota == null ? '—' : formatCount(user.relay.usedQuota) }}</td>
              <td><span class="canary-badge">{{ imageVersionLabel(user.imageVersion) }}</span></td>
              <td><span class="container-state" :class="user.container.status"><i></i>{{ { running: '运行中', stopped: '已停止', missing: '未初始化' }[user.container.status] }}</span></td>
              <td>{{ formatTime(user.container.lastActivity) }}</td>
              <td><div class="row-actions">
                <button v-if="user.container.status !== 'running'" title="启动环境" @click="batchAction('start', [user.id])">启动</button>
                <button v-else title="停止环境" @click="batchAction('stop', [user.id])">停止</button>
                <button title="管理员应急重置学生密码" @click="resetPassword(user)">重置密码</button>
                <button class="manage-button" title="账号与资源管理" @click="openManagement(user)">管理</button>
              </div></td>
            </tr>
          </tbody>
        </table>
      </div>
      <footer class="table-pagination">
        <span>显示 {{ pageStart }}–{{ pageEnd }}，共 {{ filtered.length }} 人<template v-if="filtered.length !== users.length">（总账号 {{ users.length }}）</template></span>
        <label>每页 <select v-model.number="pageSize"><option :value="25">25</option><option :value="50">50</option><option :value="100">100</option></select></label>
        <nav v-if="totalPages > 1" aria-label="学生列表分页">
          <button :disabled="page === 1" @click="page--">上一页</button>
          <button v-for="number in pageButtons" :key="number" :class="{ active: page === number }" @click="page = number">{{ number }}</button>
          <button :disabled="page === totalPages" @click="page++">下一页</button>
        </nav>
      </footer>
    </section>

    <section class="audit-section">
      <div><p class="overline">AUDIT TRAIL</p><h2>最近操作记录</h2></div>
      <button class="text-button" @click="loadLogs">{{ logs.length ? '重新加载' : '查看记录' }}</button>
      <div v-if="logs.length" class="log-list">
        <div v-for="log in logs" :key="log.id"><span>{{ formatTime(log.createdAt) }}</span><strong>{{ log.actor || '系统' }}</strong><code>{{ log.action }}</code><span>{{ log.target || '—' }}</span></div>
      </div>
    </section>
  </main>

  <div v-if="showCreate" class="modal-backdrop" @mousedown.self="closeCreate">
    <section class="modal-card">
      <button class="modal-close" @click="closeCreate">×</button>
      <template v-if="!credentials.length">
        <p class="overline">BATCH ONBOARDING</p><h2>批量创建学生账号</h2>
        <label>加入教学班<select v-model="batchSection" required><option v-for="g in groups.filter(s=>!s.archived)" :key="g.id" :value="g.id">{{g.term}} · {{g.name}}</option></select></label>
        <p class="muted">每行一个学生，格式：<code>账号, 姓名, 密码（可留空）</code>。留空密码会安全随机生成。</p>
        <p class="quota-create-hint">新账号的目标镜像默认为 <strong>{{ imageVersionLabel(defaultImageVersion) }}</strong>；现有账号不会因此变更。</p>
        <p v-if="quotaPolicy.weeklyQuota !== null" class="quota-create-hint">新账号将获得 <strong>{{ formatNumber(quotaPolicy.weeklyQuota) }} 单位</strong>周额度，可在“额度管理”中修改默认值。</p>
        <textarea v-model="batchText" rows="10" placeholder="student01, 演示学生一&#10;student02, 演示学生二"></textarea>
        <div v-if="busy" class="batch-create-progress">
          <progress :value="batchProgress.completed" :max="batchProgress.total || 1"></progress>
          <span>正在创建 {{ batchProgress.completed }} / {{ batchProgress.total }}，为避免中转站限流会稍慢一些</span>
        </div>
        <div class="modal-actions"><button class="button secondary" :disabled="busy" @click="closeCreate">取消</button><button class="button primary" :disabled="busy || !batchText.trim()" @click="createUsers">{{ busy ? '正在创建…' : '创建账号' }}</button></div>
      </template>
      <template v-else>
        <div class="success-seal">✓</div><p class="overline">CREATED</p><h2>账号已经准备好了</h2>
        <p class="credential-warning">初始密码只在这里显示一次。请现在复制或下载，再通过安全渠道交给学生。</p>
        <div class="credential-list"><div v-for="item in credentials" :key="item.id"><span>{{ item.displayName }}</span><code>{{ item.username }}</code><strong>{{ item.password }}</strong></div></div>
        <div class="modal-actions"><button class="button secondary" @click="copyCredentials">复制全部</button><button class="button primary" @click="downloadCredentials">下载 CSV</button></div>
      </template>
    </section>
  </div>

  <div v-if="showTemporaryKeySettings" class="modal-backdrop" @mousedown.self="showTemporaryKeySettings = false">
    <section class="modal-card quota-settings-modal">
      <button class="modal-close" @click="showTemporaryKeySettings = false">×</button>
      <p class="overline">TEMPORARY ACCESS KEYS</p>
      <h2>临时 Key 管理</h2>
      <p class="muted">学生可自助生成临时模型 Key。修改上限只影响之后生成的 Key，最长 14 天。</p>
      <label><span>最长有效期（小时）</span><input v-model.number="temporaryKeyMaxHours" type="number" min="1" max="336" step="1"></label>
      <button class="button secondary compact" :disabled="temporaryKeySettingsBusy" @click="saveTemporaryKeySettings">保存有效期上限</button>
      <section class="quota-request-history">
        <div class="quota-review-heading"><div><span>最近记录</span><h3>学生临时 Key</h3></div><strong>{{ temporaryKeys.length }} 项</strong></div>
        <p v-if="!temporaryKeys.length" class="muted">目前没有临时 Key 记录。</p>
        <article v-for="key in temporaryKeys" :key="key.id">
          <div class="quota-history-main"><h4>{{ key.displayName }} <small>@{{ key.username }}</small><span class="quota-status" :class="key.status">{{ key.status === 'active' ? '有效' : key.status === 'expired' ? '已过期' : '已撤销' }}</span></h4><small>Key #{{ key.id }} · {{ formatTime(key.createdAt) }} → {{ formatTime(key.expiresAt) }}</small></div>
          <button v-if="key.status === 'active'" class="button secondary compact danger-text" :disabled="temporaryKeySettingsBusy" @click="revokeTemporaryKey(key)">撤销</button>
        </article>
      </section>
      <div class="modal-actions"><button class="button secondary" :disabled="temporaryKeySettingsBusy" @click="showTemporaryKeySettings = false">关闭</button></div>
    </section>
  </div>

  <div v-if="showQuotaSettings" class="modal-backdrop" @mousedown.self="showQuotaSettings = false">
    <section class="modal-card quota-settings-modal">
      <button class="modal-close" @click="showQuotaSettings = false">×</button>
      <p class="overline">RELAY QUOTA POLICY</p>
      <h2>额度管理</h2>
      <p class="muted">平台与中转站统一使用管理额度单位，不再进行乘数换算。当前周限额也用于计算首次申请奖励。</p>

      <div class="quota-policy-grid">
        <article>
          <div class="quota-card-heading">
            <div><span>统一额度策略</span><h3>默认周限额</h3></div>
            <strong v-if="quotaPolicy.weeklyQuota !== null">{{ formatNumber(quotaPolicy.weeklyQuota) }} 单位</strong>
          </div>
          <p>保存后仅用于之后创建的账号，不会自动改变现有学生。</p>
          <label>
            <span>每周额度（管理单位）</span>
            <input v-model="defaultQuotaInput" type="number" min="0" max="2147483647" step="1" inputmode="numeric">
          </label>
          <label><span>首次自动增加比例（%）</span><input v-model="bonusPercentInput" type="number" min="1" max="100" step="1"></label>
          <label><span>首次自动发放等待（分钟）</span><input v-model="bonusDelayInput" type="number" min="1" max="1440" step="1"></label>
          <button class="button secondary compact" :disabled="quotaSettingsBusy || quotaValue(defaultQuotaInput) === null" @click="saveDefaultQuota">
            {{ quotaSettingsBusy ? '保存中…' : '保存额度策略' }}
          </button>
        </article>

        <article :class="{ inactive: !selected.size }">
          <div class="quota-card-heading">
            <div><span>当前选择</span><h3>批量覆盖额度</h3></div>
            <strong>{{ selected.size }} 人</strong>
          </div>
          <p v-if="selected.size">{{ selectedPreview }}</p>
          <p v-else>请先在学生列表中勾选账号，再打开此面板进行批量设置。</p>
          <label>
            <span>统一设置剩余额度</span>
            <input v-model="batchQuotaInput" type="number" min="0" max="2147483647" step="1" inputmode="numeric" :disabled="!selected.size">
          </label>
          <button class="button primary compact" :disabled="batchQuotaBusy || !selected.size || quotaValue(batchQuotaInput) === null" @click="applyBatchQuota">
            {{ batchQuotaBusy ? '更新中…' : `应用到 ${selected.size} 人` }}
          </button>
        </article>
      </div>

      <section class="quota-request-history">
        <div class="quota-review-heading"><div><span>申请记录</span><h3>额度申请历史</h3></div><strong>{{ quotaRequests.length }} 项</strong></div>
        <p v-if="!quotaRequests.length" class="muted">目前没有额度申请记录。</p>
        <article v-for="request in quotaRequests" :key="request.id">
          <div class="quota-history-main">
            <h4>{{ request.displayName }} <small>@{{ request.username }}</small><span class="quota-status" :class="request.status">{{ quotaStatusText(request.status) }}</span></h4>
            <p>{{ request.reason }}</p>
            <small>{{ formatTime(request.createdAt) }} · 第 {{ request.requestNumber }} 次申请<template v-if="request.grantedAmount"> · 已发放 {{ formatNumber(request.grantedAmount) }} 单位</template><template v-if="request.reviewedAt"> · {{ formatTime(request.reviewedAt) }} 完成</template></small>
          </div>
          <div v-if="request.status === 'pending'" class="quota-review-actions">
            <input v-model="reviewAmounts[request.id]" type="number" min="1" max="2147483647" step="1" placeholder="增加额度">
            <button class="button primary compact" :disabled="reviewBusy === request.id" @click="reviewQuotaRequest(request, 'approve')">批准并发放</button>
            <button class="button secondary compact danger-text" :disabled="reviewBusy === request.id" @click="reviewQuotaRequest(request, 'reject')">拒绝</button>
          </div>
        </article>
      </section>

      <p class="runtime-warning">批量操作会直接覆盖“剩余额度”，不会修改累计已用额度。失败账号会保留选中，便于重试。</p>
      <div class="modal-actions">
        <button class="button secondary" :disabled="quotaSettingsBusy || batchQuotaBusy" @click="showQuotaSettings = false">关闭</button>
      </div>
    </section>
  </div>

  <div v-if="showRuntimeSettings" class="modal-backdrop" @mousedown.self="showRuntimeSettings = false">
    <section class="modal-card runtime-settings-modal">
      <button class="modal-close" @click="showRuntimeSettings = false">×</button>
      <p class="overline">CONTAINER RUNTIME</p>
      <h2>容器运行配置</h2>
      <p class="muted">这些变量由平台在 <code>docker create</code> 时注入，不需要重新编译 Dockerfile。</p>
      <div class="runtime-settings-form">
        <label>
          <span>Claude Code 归因 Header</span>
          <select v-model="runtimeForm.CLAUDE_CODE_ATTRIBUTION_HEADER">
            <option value="0">0 — 不发送归因 Header</option>
            <option value="1">1 — 发送归因 Header</option>
          </select>
          <code>CLAUDE_CODE_ATTRIBUTION_HEADER</code>
        </label>
        <label>
          <span>禁用实验性 Betas</span>
          <select v-model="runtimeForm.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS">
            <option value="1">1 — 禁用实验性 Betas</option>
            <option value="0">0 — 允许实验性 Betas</option>
          </select>
          <code>CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS</code>
        </label>
        <label>
          <span>Anthropic 默认模型</span>
          <input v-model.trim="runtimeForm.ANTHROPIC_MODEL" maxlength="100" placeholder="claude-opus-4-7">
          <code>ANTHROPIC_MODEL</code>
        </label>
        <label>
          <span>DeepSeek Harness 默认模型</span>
          <input v-model.trim="runtimeForm.DSH_MODEL" maxlength="100" placeholder="gpt-5.6-sol">
          <code>DSH_MODEL · dsh-tui</code>
        </label>
        <label>
          <span>DeepSeek Harness 可选模型</span>
          <input v-model.trim="runtimeForm.DSH_MODELS" maxlength="2000" placeholder="gpt-5.6-sol,gpt-6-astra,claude-opus-4-7">
          <code>DSH_MODELS · 逗号分隔，也可直接填入自定义模型名</code>
        </label>
        <label>
          <span>DeepSeek Harness 禁用模型</span>
          <input v-model.trim="runtimeForm.DSH_DISABLED_MODELS" maxlength="2000" placeholder="deepseek-flash,deepseek-v4-flash-vision-exp">
          <code>DSH_DISABLED_MODELS · 逗号分隔；deepseek-flash 即界面中的 V4.1 Flash</code>
        </label>
        <label>
          <span>容器外网 HTTP 代理</span>
          <input v-model.trim="runtimeForm.CONTAINER_HTTP_PROXY" maxlength="500" placeholder="http://host.docker.internal:10809">
          <code>同时注入 HTTP_PROXY / HTTPS_PROXY；容器内不能填写 127.0.0.1</code>
        </label>
        <label>
          <span>代理绕过地址</span>
          <input v-model.trim="runtimeForm.CONTAINER_NO_PROXY" maxlength="1000" placeholder="127.0.0.1,localhost,host.docker.internal">
          <code>NO_PROXY · 平台会自动追加模型中转站与内部搜索服务</code>
        </label>
      </div>
      <p class="runtime-warning">当前有 {{ managedContainers }} 个已创建容器。保存只影响新容器；请在学生列表中选择“重建并应用配置”，workspace 会保留。</p>
      <div class="modal-actions">
        <button class="button secondary" :disabled="settingsBusy" @click="showRuntimeSettings = false">取消</button>
        <button class="button primary" :disabled="settingsBusy || !runtimeForm.ANTHROPIC_MODEL || !runtimeForm.DSH_MODEL || !runtimeForm.DSH_MODELS || !runtimeForm.CONTAINER_HTTP_PROXY || !runtimeForm.CONTAINER_NO_PROXY" @click="saveRuntimeSettings">{{ settingsBusy ? '保存中…' : '保存配置' }}</button>
      </div>
    </section>
  </div>

  <div v-if="actionUser" class="modal-backdrop" @mousedown.self="closeManagement">
    <section class="modal-card manage-modal">
      <button class="modal-close" @click="closeManagement">×</button>
      <p class="overline">STUDENT MANAGEMENT</p>
      <h2>{{ actionUser.displayName }} <small>@{{ actionUser.username }}</small></h2>
      <p class="muted">查看并修改平台账号、中转站映射和运行资源。API Key 不会在管理台显示。</p>

      <div class="management-groups">
        <article class="management-detail">
          <div class="management-title"><div><h3>平台账号</h3><p>学生编号 #{{ actionUser.id }} · 创建于 {{ formatTime(actionUser.createdAt) }}</p></div><span class="account-state" :class="{ disabled: actionUser.disabled }">{{ actionUser.disabled ? '已禁用' : '正常' }}</span></div>
          <div class="inline-editor">
            <label><span>学生姓名</span><input v-model="editDisplayName" maxlength="50"></label>
            <button class="button secondary compact" :disabled="detailBusy || !editDisplayName.trim()" @click="saveStudentInfo">保存姓名</button>
          </div>
          <div class="management-actions">
            <button class="button secondary compact" :disabled="busy" @click="setTeamwork(!actionUser.teamworkEnabled, [actionUser.id])">{{ actionUser.teamworkEnabled ? '关闭团队协作测试' : '开放团队协作测试' }}</button>
            <button class="button secondary compact" :disabled="busy" @click="manageAction(actionUser.disabled ? 'enable' : 'disable')">{{ actionUser.disabled ? '重新启用账号' : '暂时禁用账号' }}</button>
            <button class="button secondary compact" :disabled="busy" @click="resetPassword(actionUser)">应急重置密码</button>
          </div>
        </article>

        <article class="management-detail relay-management">
          <div class="management-title">
            <div><h3>模型中转站账号</h3><p>{{ actionUser.relay?.username || '没有本地映射' }}<template v-if="details?.relay.operator"> · 操作身份 @{{ details.relay.operator.username }} #{{ details.relay.operator.userId }}</template></p></div>
            <button class="text-button" :disabled="detailsLoading" @click="loadDetails()">{{ detailsLoading ? '读取中…' : '刷新状态' }}</button>
          </div>
          <div class="detail-grid local-mapping">
            <div><span>中转站 User ID</span><strong>{{ actionUser.relay?.userId ? `#${actionUser.relay.userId}` : '—' }}</strong></div>
            <div><span>Token ID</span><strong>{{ actionUser.relay?.tokenId ? `#${actionUser.relay.tokenId}` : '—' }}</strong></div>
            <div><span>分配时间</span><strong>{{ formatTime(actionUser.relay?.provisionedAt) }}</strong></div>
            <div><span>密钥保管</span><strong>{{ details?.relay.local.encryptedKeyStored ? '已加密保存' : '未保存' }}</strong></div>
          </div>
          <p v-if="detailsError" class="inline-error">{{ detailsError }}</p>
          <p v-else-if="detailsLoading && !details" class="detail-placeholder">正在从中转站读取实时记录…</p>
          <template v-else-if="details">
            <div v-if="!details.relay.live.exists" class="missing-record">
              <strong>中转站用户记录已不存在</strong>
              <span>这不会阻止彻底删除平台账号；删除时会继续幂等清理可能残留的 Token。</span>
            </div>
            <template v-else>
              <div class="detail-grid live-details">
                <div><span>实时状态</span><strong :class="details.relay.live.user.enabled ? 'good-text' : 'danger-text'">{{ details.relay.live.user.enabled ? '已启用' : '已停用' }}</strong></div>
                <div><span>分组</span><strong>{{ details.relay.live.user.group }}</strong></div>
                <div><span>剩余额度</span><strong>{{ formatNumber(details.relay.live.user.quota) }}</strong></div>
                <div><span>累计已用</span><strong>{{ formatNumber(details.relay.live.user.usedQuota) }}</strong></div>
                <div><span>请求数</span><strong>{{ formatNumber(details.relay.live.user.requestCount) }}</strong></div>
                <div><span>最近登录</span><strong>{{ formatTime(details.relay.live.user.lastLoginAt) }}</strong></div>
                <div><span>令牌状态</span><strong>{{ details.relay.live.token ? (details.relay.live.token.enabled ? '有效' : '已停用') : '记录缺失' }}</strong></div>
                <div><span>令牌最近使用</span><strong>{{ formatTime(details.relay.live.token?.accessedAt) }}</strong></div>
              </div>
              <div class="relay-editors">
                <label><span>设置剩余额度（整数）</span><input v-model="quotaInput" type="number" min="0" max="2147483647" step="1"></label>
                <button class="button secondary compact" :disabled="detailBusy || quotaInput === ''" @click="saveRelayQuota">更新额度</button>
                <button class="button secondary compact" :class="{ 'danger-text': details.relay.live.user.enabled }" :disabled="detailBusy" @click="toggleRelayStatus">{{ details.relay.live.user.enabled ? '停用中转站账号' : '启用中转站账号' }}</button>
              </div>
            </template>
          </template>
        </article>

        <article>
          <div><h3>容器</h3><p>目标版本：{{ imageVersionLabel(actionUser.imageVersion) }} · 当前镜像：<code>{{ actionUser.container.image || '尚未创建' }}</code>。调整目标版本后需重建才会生效，workspace 会保留。</p></div>
          <div class="inline-editor">
            <label><span>学生可重建到的最新版</span><select v-model="selectedImageVersion"><option v-for="entry in imageVersions" :key="entry.id" :value="entry.id">{{ entry.label }} · {{ entry.image }}</option></select></label>
            <button class="button secondary compact" :disabled="busy || selectedImageVersion === actionUser.imageVersion" @click="saveImageVersion">保存目标版本</button>
          </div>
          <div class="management-actions">
            <button v-if="actionUser.container.status === 'running'" class="button secondary compact" :disabled="busy" @click="manageAction('stop')">停止容器</button>
            <button v-else class="button secondary compact" :disabled="busy" @click="manageAction('start')">启动容器</button>
            <button class="button secondary compact" :disabled="busy" @click="manageAction('recreate')">重建并应用配置</button>
            <button class="button secondary compact danger-text" :disabled="busy || actionUser.container.status === 'missing'" @click="manageAction('destroy')">销毁容器</button>
          </div>
        </article>
        <article class="danger-zone">
          <div><h3>永久删除</h3><p>清空工作区会保留账号；彻底删除会连同平台账号、会话、容器、工作区和模型中转站账户一起移除。</p></div>
          <div class="management-actions">
            <button class="button secondary compact danger-text" :disabled="busy" @click="purgeUser(actionUser)">清空工作区</button>
            <button class="button compact destructive" :disabled="busy" @click="deleteUser(actionUser)">彻底删除学生账号</button>
          </div>
        </article>
      </div>
    </section>
  </div>
</template>
