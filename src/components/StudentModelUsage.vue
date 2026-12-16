<script setup>
import { computed, onMounted, ref } from 'vue'
import { api, formatTime } from '../api.js'

const emit = defineEmits(['notify'])
const data = ref(null)
const loading = ref(true)
const page = ref(1)
const pageSize = 20
const temporaryKey = ref(null)
const temporaryKeySettings = ref({ maxHours: 336 })
const temporaryKeyDuration = ref(4)
const temporaryKeyBusy = ref(false)

const pageCount = computed(() => Math.max(1, Math.ceil((data.value?.usage.total || 0) / pageSize)))

function formatNumber(value) {
  return new Intl.NumberFormat('zh-CN').format(Number(value || 0))
}

function formatPercent(value, remaining = false) {
  if (!Number.isFinite(value)) return '—'
  if (remaining) return `${value.toFixed(value < 10 ? 1 : 0)}%`
  if (value === 0) return '0%'
  if (value < 0.0001) return '<0.0001%'
  return `${value.toFixed(value < 0.01 ? 4 : value < 1 ? 2 : 1)}%`
}

function ratioText(log) {
  const parts = []
  if (log.modelRatio !== null) parts.push(`模型 ×${log.modelRatio}`)
  if (log.completionRatio !== null) parts.push(`输出 ×${log.completionRatio}`)
  if (log.cacheRatio !== null) parts.push(`缓存 ×${log.cacheRatio}`)
  if (log.groupRatio !== null && log.groupRatio !== 1) parts.push(`分组 ×${log.groupRatio}`)
  return parts.join(' · ') || '以中转站实时规则为准'
}

function durationLabel(hours) {
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24} 天`
  return `${hours} 小时`
}

async function loadTemporaryKey() {
  const result = await api('/lab-api/temporary-key')
  temporaryKey.value = result.key
  temporaryKeySettings.value = result.settings
  if (temporaryKeyDuration.value > result.settings.maxHours || ![1, 4, 24, 168, 336].includes(temporaryKeyDuration.value)) {
    temporaryKeyDuration.value = [1, 4, 24, 168, 336].find((value) => value <= result.settings.maxHours) || 1
  }
}

async function createTemporaryKey() {
  temporaryKeyBusy.value = true
  try {
    const result = await api('/lab-api/temporary-key', { method: 'POST', body: { durationHours: temporaryKeyDuration.value } })
    temporaryKey.value = result.key
    emit('notify', '临时 Key 已生成，请立即复制保存')
  } catch (error) { emit('notify', error.message, 'error') } finally { temporaryKeyBusy.value = false }
}

async function revokeTemporaryKey() {
  if (!window.confirm('撤销后该 Key 将立即失效，确定继续吗？')) return
  temporaryKeyBusy.value = true
  try {
    await api('/lab-api/temporary-key', { method: 'DELETE' })
    temporaryKey.value = null
    emit('notify', '临时 Key 已撤销')
  } catch (error) { emit('notify', error.message, 'error') } finally { temporaryKeyBusy.value = false }
}

async function copyTemporaryKey() {
  if (!temporaryKey.value?.key) return
  await navigator.clipboard.writeText(temporaryKey.value.key)
  emit('notify', '临时 Key 已复制')
}

async function load(nextPage = page.value) {
  loading.value = true
  try {
    const [usageResult] = await Promise.all([api(`/lab-api/model-usage?page=${nextPage}&pageSize=${pageSize}`), loadTemporaryKey()])
    data.value = usageResult
    page.value = nextPage
  } catch (error) {
    emit('notify', error.message, 'error')
  } finally {
    loading.value = false
  }
}

onMounted(() => load())
</script>

<template>
  <main class="dashboard model-usage-dashboard">
    <section class="hero-row">
      <div>
        <p class="eyebrow">MODEL & USAGE</p>
        <h1>模型与用量</h1>
        <p class="hero-subtitle">查看课程可用模型、Token 计算规则和你自己的调用记录。</p>
      </div>
      <button class="button secondary compact" :disabled="loading" @click="load()">{{ loading ? '加载中…' : '刷新日志' }}</button>
    </section>

    <section v-if="data" class="usage-overview">
      <article class="weekly-quota-card">
        <span>本周剩余额度</span>
        <strong>{{ formatPercent(data.quota.remainingPercentage, true) }}</strong>
        <div class="usage-meter"><i :style="{ width: `${Math.max(0, Math.min(100, data.quota.remainingPercentage || 0))}%` }"></i></div>
      </article>
      <article>
        <span>累计调用</span>
        <strong>{{ formatNumber(data.usage.total) }}</strong>
        <small>仅统计你自己的模型请求日志。</small>
      </article>
      <article>
        <span>累计输入 Token</span>
        <strong>{{ formatNumber(data.usage.promptTokens) }}</strong>
        <small>包含命中缓存的输入 Token。</small>
      </article>
      <article>
        <span>累计输出 Token</span>
        <strong>{{ formatNumber(data.usage.completionTokens) }}</strong>
        <small>包含模型推理与最终回答所产生的 Token。</small>
      </article>
    </section>

    <section class="temporary-key-card">
      <div>
        <p class="overline">TEMPORARY ACCESS KEY</p>
        <h2>临时模型 Key</h2>
        <p>用于本地 IDE 或脚本调用模型，共享你的现有额度。每人同时只能有一把有效 Key。</p>
      </div>
      <template v-if="temporaryKey">
        <div class="temporary-key-value"><code>{{ temporaryKey.key || temporaryKey.maskedKey }}</code><button class="button secondary compact" :disabled="temporaryKeyBusy || !temporaryKey.key" @click="copyTemporaryKey">复制</button></div>
        <small>有效至 {{ formatTime(temporaryKey.expiresAt) }} · {{ temporaryKey.status === 'active' ? '有效' : '已失效' }}</small>
        <button v-if="temporaryKey.status === 'active'" class="button secondary compact danger-text" :disabled="temporaryKeyBusy" @click="revokeTemporaryKey">立即撤销</button>
      </template>
      <div v-else class="temporary-key-create">
        <label>有效期 <select v-model.number="temporaryKeyDuration"><option v-for="hours in [1, 4, 24, 168, 336].filter(value => value <= temporaryKeySettings.maxHours)" :key="hours" :value="hours">{{ durationLabel(hours) }}</option></select></label>
        <button class="button primary compact" :disabled="temporaryKeyBusy" @click="createTemporaryKey">{{ temporaryKeyBusy ? '生成中…' : '生成临时 Key' }}</button>
      </div>
    </section>

    <section v-if="data" class="model-information-grid">
      <article class="available-models-card">
        <header><p class="overline">AVAILABLE MODELS</p><h2>课程可用模型</h2></header>
        <div class="model-list">
          <div v-for="model in data.models" :key="model.name">
            <code>{{ model.name }}</code>
            <span>{{ model.roles.join(' · ') }}</span>
            <small v-if="model.modelRatio !== null">当前模型倍率 ×{{ model.modelRatio }}</small>
          </div>
        </div>
      </article>

      <article class="token-formula-card">
        <header><p class="overline">TOKEN CALCULATION</p><h2>Token 如何计费</h2></header>
        <div class="formula-line">
          <span>计费 Token</span>
          <code>[(输入 − 缓存) + 缓存 × 缓存倍率 + 输出 × 输出倍率] × 模型倍率 × 分组倍率</code>
        </div>
        <ol>
          <li>输入 Token 是发送给模型的上下文；缓存命中的部分按缓存倍率计算。</li>
          <li>输出 Token 按模型的输出倍率计算，推理模型的倍率通常更高。</li>
          <li>最后应用模型与分组倍率，并折算为本周额度消耗百分比。</li>
        </ol>
        <p>倍率可能由中转站配置调整；下方每条日志展示该次请求实际采用的倍率。</p>
      </article>
    </section>

    <section class="usage-log-card">
      <header>
        <div><p class="overline">YOUR ACTIVITY</p><h2>我的使用日志</h2></div>
        <span v-if="data">第 {{ page }} / {{ pageCount }} 页</span>
      </header>
      <div v-if="loading && !data" class="usage-empty">正在读取使用日志…</div>
      <div v-else-if="data && !data.usage.items.length" class="usage-empty">还没有模型调用记录。</div>
      <div v-else-if="data" class="usage-table-scroll">
        <table class="usage-table">
          <thead><tr><th>时间 / 模型</th><th>调用 Key</th><th>Token</th><th>实际倍率</th><th>周额度消耗</th><th>耗时</th></tr></thead>
          <tbody>
            <tr v-for="log in data.usage.items" :key="log.id">
              <td><strong>{{ log.model }}</strong><small>{{ formatTime(log.createdAt) }} · {{ log.isStream ? '流式' : '非流式' }}</small></td>
              <td><small :class="{ 'temporary-key-label': log.keyType === 'temporary' }">{{ log.keyLabel }}</small></td>
              <td><strong>输入 {{ formatNumber(log.promptTokens) }} · 输出 {{ formatNumber(log.completionTokens) }}</strong><small v-if="log.cachedTokens">缓存命中 {{ formatNumber(log.cachedTokens) }}</small><small v-else>无缓存命中</small></td>
              <td><small>{{ ratioText(log) }}</small></td>
              <td><strong class="quota-percent">{{ formatPercent(log.weeklyQuotaPercentage) }}</strong></td>
              <td><strong>{{ log.useTime }} 秒</strong><small v-if="log.firstTokenTime !== null">首 Token {{ (log.firstTokenTime / 1000).toFixed(2) }} 秒</small></td>
            </tr>
          </tbody>
        </table>
      </div>
      <footer v-if="data && data.usage.total > pageSize" class="usage-pagination">
        <button class="button secondary compact" :disabled="loading || page <= 1" @click="load(page - 1)">上一页</button>
        <span>共 {{ formatNumber(data.usage.total) }} 条</span>
        <button class="button secondary compact" :disabled="loading || page >= pageCount" @click="load(page + 1)">下一页</button>
      </footer>
    </section>
  </main>
</template>
