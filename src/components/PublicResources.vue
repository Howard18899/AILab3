<script setup>
import { onMounted, ref } from 'vue'
import { api, formatTime } from '../api.js'
import FeedbackPanel from './FeedbackPanel.vue'

defineProps({ admin: Boolean, standalone: Boolean })
const emit = defineEmits(['notify', 'back'])
const resources = ref([])
const loading = ref(true)
const busy = ref(false)
const maxUploadBytes = ref(100 * 1024 * 1024)

function formatBytes(value) {
  const bytes = Number(value || 0)
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`
}

async function refresh() {
  loading.value = true
  try {
    const result = await api('/lab-api/public-resources')
    resources.value = result.resources
    maxUploadBytes.value = result.maxUploadBytes
  } catch (error) { emit('notify', error.message, 'error') }
  finally { loading.value = false }
}

async function upload(event) {
  const files = [...event.target.files]
  event.target.value = ''
  if (!files.length) return
  busy.value = true
  try {
    for (const file of files) {
      if (file.size > maxUploadBytes.value) throw new Error(`${file.name} 超过 ${formatBytes(maxUploadBytes.value)} 限制`)
      const response = await fetch('/lab-api/admin/public-resources', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
        body: file
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || `上传失败（${response.status}）`)
    }
    emit('notify', `已上传 ${files.length} 个公共素材`)
    await refresh()
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function remove(item) {
  if (!window.confirm(`确定删除公共素材“${item.filename}”吗？`)) return
  busy.value = true
  try {
    await api(`/lab-api/admin/public-resources/${item.id}`, { method: 'DELETE' })
    resources.value = resources.value.filter((resource) => resource.id !== item.id)
    emit('notify', '公共素材已删除')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

onMounted(refresh)
</script>

<template>
  <main class="dashboard public-resources-page" :class="{ standalone }">
    <section class="section-heading public-resources-heading">
      <div><p class="overline">PUBLIC DOWNLOADS</p><h1>公共素材</h1><p>课程文件无需登录即可下载。{{ admin ? '点击「反馈管理」查看和回复师生意见。' : '学生和教师登录后可提交反馈、查看进度与回复。' }}</p></div>
      <div class="public-resource-actions">
        <FeedbackPanel :admin="admin" :guest="standalone" @login="emit('back')" />
        <label v-if="admin" class="upload-button" :class="{ disabled: busy }">{{ busy ? '上传中…' : '上传文件' }}<input type="file" multiple :disabled="busy" @change="upload"></label>
        <button v-if="standalone" class="button secondary" @click="emit('back')">返回登录</button>
      </div>
    </section>
    <section class="public-resource-card">
      <p v-if="loading" class="empty-row">正在读取素材…</p>
      <p v-else-if="!resources.length" class="empty-row">暂时还没有公共素材</p>
      <div v-else class="public-resource-list">
        <article v-for="item in resources" :key="item.id">
          <div class="public-file-icon">↓</div>
          <div><strong>{{ item.filename }}</strong><small>{{ formatBytes(item.size) }} · {{ formatTime(item.createdAt) }}</small></div>
          <a class="button secondary compact" :href="`/lab-api/public-resources/${item.id}/download`">下载</a>
          <button v-if="admin" class="danger-text" :disabled="busy" @click="remove(item)">删除</button>
        </article>
      </div>
    </section>
  </main>
</template>
