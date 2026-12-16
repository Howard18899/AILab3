<script setup>
import { computed, ref, watch } from 'vue'
import { api, formatTime } from '../api.js'

const props = defineProps({ team: Object, admin: Boolean })
const emit = defineEmits(['notify', 'changed', 'enabled-change'])
const data = ref(null)
const busy = ref(false)
const error = ref('')
const weeklyQuota = ref(0)
const secret = ref('')
const page = ref(1)
let generation = 0
const endpoint = computed(() => props.admin ? `/lab-api/admin/teams/${props.team.id}/model-key` : '/lab-api/teamwork/model-key')
const pages = computed(() => Math.max(1, Math.ceil((data.value?.usage.total || 0) / 20)))
const number = value => value === null || value === undefined ? '—' : Number(value).toLocaleString('zh-CN')

async function load(nextPage = page.value) {
  const requestGeneration = ++generation
  busy.value = true
  error.value = ''
  secret.value = ''
  try {
    const result = await api(`${endpoint.value}?page=${nextPage}`)
    if (requestGeneration !== generation) return
    data.value = result
    emit('enabled-change', result.enabled)
    weeklyQuota.value = result.weeklyQuota
    page.value = nextPage
  } catch (failure) {
    if (requestGeneration === generation) { data.value = null; error.value = failure.message }
  } finally { if (requestGeneration === generation) busy.value = false }
}

async function change(body, suffix = '', method = 'PATCH') {
  busy.value = true
  error.value = ''
  secret.value = ''
  try {
    await api(endpoint.value + suffix, { method, body })
    await load()
    emit('changed')
    emit('notify', '团队 Key 设置已更新')
  } catch (failure) { error.value = failure.message }
  finally { busy.value = false }
}

function toggle() {
  if (data.value.enabled && !window.confirm('关闭后已复制的团队 Key 将失效；重新启用会生成新 Key，余额保留。')) return
  change({ enabled: !data.value.enabled })
}
function reset() {
  if (window.confirm(`将团队剩余额度覆盖为 ${number(data.value.weeklyQuota)}？此操作不会开启 Key，也不会清除历史日志。`)) change({}, '/reset', 'POST')
}
async function reveal() {
  busy.value = true
  error.value = ''
  const requestGeneration = generation
  try {
    const result = await api(`${endpoint.value}/reveal`, { method: 'POST', body: {} })
    if (requestGeneration === generation) secret.value = result.key
  } catch (failure) { if (requestGeneration === generation) error.value = failure.message }
  finally { if (requestGeneration === generation) busy.value = false }
}
async function copy() {
  try { await navigator.clipboard.writeText(secret.value); emit('notify', '团队 Key 已复制') }
  catch { error.value = '无法自动复制，请选择 Key 后手动复制' }
}
watch(() => props.team.id, () => { data.value = null; load(1) }, { immediate: true })
</script>

<template>
  <section class="team-card team-model-key" aria-label="团队模型 Key">
    <div class="team-heading"><div><p class="overline">GROUP SPECIFIC KEY</p><h2>团队模型 Key</h2></div><button class="button secondary compact" :disabled="busy" @click="load()">刷新用量</button></div>
    <p>团队成员共享独立额度，用于团队项目的模型调用。使用此 Key 不会扣除个人额度。</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="busy && !data">正在读取团队额度…</p>
    <template v-if="data">
      <div class="team-key-status"><strong>{{ data.enabled ? '已启用' : '已禁用' }}</strong><span v-if="data.label">{{ data.label }}</span><span v-if="!data.enabled">等待管理员手动开启</span></div>
      <div class="usage-overview">
        <article><span>团队周额度</span><strong>{{ number(data.weeklyQuota) }}</strong><small>额度单位 · 管理员手动重置</small></article>
        <article><span>{{ data.provisioned ? '当前剩余额度' : '待启用额度' }}</span><strong>{{ number(data.remaining) }}</strong><small v-if="data.remainingPercentage !== null">{{ data.remainingPercentage.toFixed(1) }}% 周额度</small><small v-else>尚未分配周额度</small></article>
        <article><span>累计调用</span><strong>{{ number(data.usage.total) }}</strong><small>团队 Key 的全部历史记录</small></article>
        <article><span>累计 Token</span><strong>{{ number(data.usage.promptTokens + data.usage.completionTokens) }}</strong><small>输入 {{ number(data.usage.promptTokens) }} · 输出 {{ number(data.usage.completionTokens) }}</small></article>
      </div>
      <p v-if="data.lastResetAt">上次重置：{{ formatTime(data.lastResetAt) }}</p>
      <div v-if="admin" class="team-key-controls">
        <label>团队周额度<input v-model.number="weeklyQuota" type="number" min="0" max="2147483647" step="1"></label>
        <button class="button secondary compact" :disabled="busy || !Number.isInteger(weeklyQuota) || weeklyQuota < 0 || weeklyQuota > 2147483647" @click="change({ weeklyQuota })">保存周额度</button>
        <button class="button secondary compact" :disabled="busy" @click="reset">重置余额为周额度</button>
        <button class="button primary compact" role="switch" :aria-checked="data.enabled" :disabled="busy || team.archived" @click="toggle">{{ data.enabled ? '关闭团队 Key' : '开启团队 Key' }}</button>
        <p>保存策略不会改变当前余额；点击“重置余额为周额度”后生效。开启不会自动补充余额。成员离队或权限关闭会撤销团队 Key，需要管理员重新开启。</p>
      </div>
      <div v-else-if="data.enabled" class="team-key-access">
        <p>仅供当前团队使用，请勿公开或提交到代码仓库。</p>
        <button v-if="!secret" class="button secondary compact" :disabled="busy" @click="reveal">显示团队 Key</button>
        <div v-else class="team-key-secret"><code>{{ secret }}</code><button class="button secondary compact" :disabled="busy" @click="copy">复制 Key</button><button class="text-button" @click="secret = ''">隐藏</button></div>
        <dl><dt>OpenAI Base URL</dt><dd><code>{{ data.openaiBaseUrl }}</code></dd><dt>Anthropic Base URL</dt><dd><code>{{ data.anthropicBaseUrl }}</code></dd></dl>
      </div>
      <h3>团队使用记录</h3>
      <p v-if="!data.usage.items.length">暂无团队模型调用记录。</p>
      <div v-else class="usage-table-scroll"><table class="usage-table"><thead><tr><th>时间 / 模型</th><th>输入 / 输出 Token</th><th>消耗额度</th></tr></thead><tbody><tr v-for="log in data.usage.items" :key="log.id"><td><strong>{{ log.model }}</strong><small>{{ formatTime(log.createdAt) }}</small></td><td>{{ number(log.promptTokens) }} / {{ number(log.completionTokens) }}</td><td>{{ number(log.quota) }}</td></tr></tbody></table></div>
      <div v-if="pages > 1" class="usage-pagination"><button class="button secondary compact" :disabled="busy || page <= 1" @click="load(page - 1)">上一页</button><span>{{ page }} / {{ pages }}</span><button class="button secondary compact" :disabled="busy || page >= pages" @click="load(page + 1)">下一页</button></div>
    </template>
  </section>
</template>
