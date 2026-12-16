<script setup>
import { nextTick, ref } from 'vue'
import { api } from '../api.js'
import AnnouncementBanner from './AnnouncementBanner.vue'

const emit = defineEmits(['notify'])
const opened = ref(false)
const loading = ref(false)
const saving = ref(false)
const html = ref('')
const error = ref('')
const editor = ref(null)

async function open() {
  loading.value = true
  try {
    const result = await api('/lab-api/announcement')
    html.value = result.announcement.html
    error.value = ''
    opened.value = true
    await nextTick()
    editor.value?.focus()
  } catch (error) {
    emit('notify', error.message, 'error')
  } finally {
    loading.value = false
  }
}

async function save() {
  saving.value = true
  error.value = ''
  try {
    const result = await api('/lab-api/admin/announcement', { method: 'PUT', body: { html: html.value } })
    html.value = result.announcement.html
    opened.value = false
    emit('notify', html.value ? '公告已保存，学生端将在 30 秒内更新' : '公告已隐藏')
  } catch (cause) {
    error.value = cause.message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <button class="button secondary" :disabled="loading" @click="open">{{ loading ? '加载中…' : '公告设置' }}</button>
  <Teleport to="body">
    <div v-if="opened" class="modal-backdrop" @mousedown.self="!saving && (opened = false)" @keydown.esc="!saving && (opened = false)">
      <form class="modal-card announcement-modal" role="dialog" aria-modal="true" aria-labelledby="announcement-title" @submit.prevent="save">
        <button type="button" class="modal-close" aria-label="关闭公告设置" :disabled="saving" @click="opened = false">×</button>
        <p class="overline">ANNOUNCEMENT</p>
        <h2 id="announcement-title">公告设置</h2>
        <p class="muted">公告显示在学生端所有页面上方。清空内容并保存即可隐藏。</p>
        <label>
          <span>公告内容（支持 HTML）</span>
          <textarea ref="editor" v-model="html" :disabled="saving" maxlength="10000" rows="7" placeholder="例如：<strong>课程通知：</strong>请查看 <a href=&quot;https://example.com&quot; target=&quot;_blank&quot;>作业要求</a>。"></textarea>
        </label>
        <p class="announcement-help">支持加粗、斜体、下划线、链接和换行等文本标记；脚本、样式和嵌入内容会被过滤。{{ html.length }} / 10000</p>
        <div class="announcement-preview">
          <strong>学生端预览</strong>
          <AnnouncementBanner :html="html" />
          <p class="announcement-empty muted">暂无可显示的公告内容</p>
        </div>
        <p v-if="error" class="announcement-error" role="alert">{{ error }}</p>
        <div class="modal-actions">
          <button type="button" class="button secondary" :disabled="saving" @click="opened = false">取消</button>
          <button class="button primary" :disabled="saving">{{ saving ? '保存中…' : '保存公告' }}</button>
        </div>
      </form>
    </div>
  </Teleport>
</template>

<style scoped>
.announcement-modal { width: min(760px, 100%); }
.announcement-help { color: var(--muted); font-size: 12px; line-height: 1.7; }
.announcement-preview { display: grid; gap: 10px; margin-top: 16px; font-size: 13px; }
.announcement-preview :deep(.announcement-banner) { padding: 10px 12px; border: 1px solid #ead7ac; }
.announcement-preview :deep(.announcement-banner) + .announcement-empty { display: none; }
.announcement-error { color: #b63a29; font-size: 13px; }
</style>
