<script setup>
import { inject } from 'vue'
import { scoped } from '../api.js'
const archived=inject('archived'),demo=inject('demo')
import { onMounted, ref } from 'vue'
import { api, formatTime } from '../api.js'

const emit = defineEmits(['notify'])
const course = ref({ COURSE_NAME: '课程' })
const lessons = ref([])
const loading = ref(true)
const browserLesson = ref(null)
const browserPath = ref('')
const entries = ref([])
const selectedPath = ref('')
const busy = ref(false)
const extensionLesson = ref(null)
const extensionHours = ref(12)
const extensionReason = ref('')
const editingExtensionId = ref(null)
const submissionNotes = ref({})

function formatBytes(bytes) {
  if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

async function load() {
  try {
    const result = await api('/lab-api/course')
    course.value = result.course
    lessons.value = result.lessons
  } catch (error) { emit('notify', error.message, 'error') }
  finally { loading.value = false }
}

async function browse(lesson, nextPath = '') {
  browserLesson.value = lesson
  busy.value = true
  try {
    const result = await api(`/lab-api/course/workspace?path=${encodeURIComponent(nextPath)}`)
    browserPath.value = nextPath
    entries.value = result.entries
    selectedPath.value = nextPath
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function parentPath() {
  browse(browserLesson.value, browserPath.value.split('/').slice(0, -1).join('/'))
}

async function submit(lesson, chosenPath = lesson.assignmentPath) {
  if (!chosenPath) return emit('notify', '请选择文件或目录', 'error')
  busy.value = true
  try {
    const summary = await api(`/lab-api/course/workspace-summary?lessonId=${lesson.id}&path=${encodeURIComponent(chosenPath)}`)
    if (summary.fileCount === 0) {
      emit('notify', '所选内容中没有普通文件，请检查作业路径', 'error')
      return
    }
    if (summary.size === 0 && !window.confirm(`警告：所选的 ${summary.fileCount} 个文件全部为 0 字节，可能是空作业。仍要提交吗？`)) return
    if (summary.zeroByteCount > 0 && !window.confirm(`注意：所选内容包含 ${summary.zeroByteCount} 个 0 字节文件。请确认文件已正确保存，仍要提交吗？`)) return
    const send = (confirmLate = false) => api(`/lab-api/course/lessons/${lesson.id}/submit`, {
      method: 'POST', body: { path: chosenPath, note: submissionNotes.value[lesson.id] || '', confirmLate }
    })
    let result
    try {
      result = await send()
    } catch (error) {
      if (error.code !== 'LATE_CONFIRMATION_REQUIRED') throw error
      if (!window.confirm(`${error.message}。\n\n是否继续提交？`)) return
      result = await send(true)
    }
    submissionNotes.value[lesson.id] = ''
    browserLesson.value = null
    await load()
    emit('notify', result.submission.late ? '作业已保存，当前版本已标记为晚交' : '作业已保存为独立提交快照')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function copyMaterials(lesson) {
  busy.value = true
  try {
    const result = await api(`/lab-api/course/lessons/${lesson.id}/copy-materials`, { method: 'POST', body: {} })
    emit('notify', `课件已覆盖保存到 ${result.path}`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function openExtension(lesson, request = null) {
  extensionLesson.value = lesson
  editingExtensionId.value = request?.id || null
  extensionHours.value = request?.requestedHours || 12
  extensionReason.value = request?.reason || ''
}

async function requestExtension() {
  busy.value = true
  try {
    await api(editingExtensionId.value ? `/lab-api/course/extension-requests/${editingExtensionId.value}` : `/lab-api/course/lessons/${extensionLesson.value.id}/extension-requests`, {
      method: editingExtensionId.value ? 'PATCH' : 'POST', body: { requestedHours: extensionHours.value, reason: extensionReason.value }
    })
    extensionLesson.value = null
    await load()
    emit('notify', editingExtensionId.value ? '延期申请已修改，请等待老师审批' : '延期申请已提交，请等待老师审批')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function extensionStatus(status) {
  return { pending: '待审批', approved: '已批准', rejected: '已拒绝', withdrawn: '已撤回' }[status] || status
}

async function withdrawExtension(request) {
  if (!window.confirm('确定撤回这条延期申请？撤回后可以重新申请。')) return
  busy.value = true
  try {
    await api(`/lab-api/course/extension-requests/${request.id}`, { method: 'DELETE' })
    await load()
    emit('notify', '延期申请已撤回')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function upload(lesson,event) {
  busy.value=true
  try {
    for(const file of event.target.files) {
      const res=await fetch(scoped('/lab-api/local/files?lessonId='+lesson.id+'&name='+encodeURIComponent(file.name)),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file})
      if(!res.ok) throw new Error((await res.json()).error)
    }
    emit('notify','已上传到工作区，请点击提交约定路径完成提交')
  } catch(e){emit('notify',e.message,'error')} finally{busy.value=false;event.target.value=''}
}
onMounted(load)
</script>

<template>
  <main class="dashboard course-dashboard">
    <section class="hero-row">
      <div><p class="eyebrow">COURSE MATERIALS</p><h1>课程资料</h1><p class="hero-subtitle">按课次获取资料，并从自己的工作区提交作业。</p></div>
      <div class="hero-index">/ {{ String(lessons.length).padStart(2, '0') }}</div>
    </section>
    <p v-if="loading" class="course-empty">正在读取课程…</p>
    <p v-else-if="!lessons.length" class="course-empty">老师还没有发布课次。</p>
    <section v-for="lesson in lessons" :key="lesson.id" class="lesson-card">
      <header>
        <div><span>第 {{ lesson.position || lesson.id }} 课<template v-if="lesson.lessonDate"> · {{ lesson.lessonDate }}</template></span><h2>{{ lesson.title }}</h2></div>
        <span v-if="lesson.effectiveDeadlineAt" class="deadline" :class="{ expired: Date.now() > lesson.effectiveDeadlineAt }">
          {{ lesson.effectiveDeadlineAt !== lesson.deadlineAt ? '个人截止' : '截止' }} {{ formatTime(lesson.effectiveDeadlineAt) }}
        </span>
      </header>
      <p v-if="lesson.description" class="lesson-description">{{ lesson.description }}</p>
      <div class="lesson-columns">
        <article>
          <h3>课件资料</h3>
          <div v-if="lesson.materials.length" class="file-list">
            <a v-for="file in lesson.materials" :key="file.id" :href="scoped(`/lab-api/course/materials/${file.id}/download`)"><span>{{ file.filename }}</span><small>{{ formatBytes(file.size) }} · 下载</small></a>
          </div>
          <p v-else class="muted">暂无课件</p>
          <button v-if="lesson.materials.length && !archived" class="button secondary compact" :disabled="busy" @click="copyMaterials(lesson)">覆盖保存到 /workspace</button>
          <code>/workspace/{{ lesson.coursewarePath }}</code>
        </article>
        <article>
          <h3>作业提交</h3>
          <p v-if="lesson.lateSubmissionAllowed" class="late-submission-notice">{{ lesson.lateSubmissionUntil ? `可晚交至 ${formatTime(lesson.lateSubmissionUntil)}。` : '老师已开放晚交。' }}超过有效截止时间提交的新版本将标记为“晚交”，即使此前已按时提交。</p>
          <p class="assignment-copy">{{ lesson.assignmentInstructions || '请按课堂要求完成作业。' }}</p>
          <code>/workspace/{{ lesson.assignmentPath }}</code>
          <p v-if="lesson.exempt" class="muted">转班前的作业，已免交。</p>
          <template v-if="!archived && !lesson.exempt">
          <label v-if="demo" class="button secondary compact">上传到本课作业目录<input hidden type="file" multiple @change="upload(lesson,$event)"></label>
          <label class="submission-note"><span>提交备注（选填，最多 500 字）</span><textarea v-model="submissionNotes[lesson.id]" rows="2" maxlength="500" placeholder="例如：实现思路、需要老师留意的问题"></textarea></label>
          <div class="submission-actions">
            <button class="button primary compact" :disabled="busy" @click="submit(lesson)">提交约定路径</button>
            <button class="button secondary compact" :disabled="busy" @click="browse(lesson)">选择其他内容</button>
            <button v-if="lesson.effectiveDeadlineAt" class="button secondary compact" :disabled="busy || lesson.extensionRequests.some((item) => item.status === 'pending')" @click="openExtension(lesson)">申请延期</button>
          </div>
          </template>
          <div v-if="lesson.extensionRequests.length" class="extension-history">
            <strong>延期申请</strong>
            <article v-for="item in lesson.extensionRequests" :key="item.id">
              <div><span>申请追加 {{ item.requestedHours }} 小时</span><em :class="item.status">{{ extensionStatus(item.status) }}</em></div>
              <small>申请 {{ formatTime(item.createdAt) }} · 申请截止 {{ formatTime(item.requestedDeadlineAt) }}</small>
              <small v-if="item.approvedDeadlineAt">批准截止 {{ formatTime(item.approvedDeadlineAt) }}</small>
              <p>{{ item.reason }}</p>
              <p v-if="item.responseNote" class="review-note">老师说明：{{ item.responseNote }}</p>
              <div v-if="!archived && item.status === 'pending'" class="request-actions"><button class="button secondary compact" :disabled="busy" @click="openExtension(lesson, item)">修改申请</button><button class="button secondary compact" :disabled="busy" @click="withdrawExtension(item)">撤回申请</button></div>
            </article>
          </div>
          <p v-if="!archived && !lesson.exempt" class="empty-submission-warning">提交前请确认文件已保存，提交后请确认提交的文件大小非 0 字节</p>
          <div v-if="lesson.submissions.length" class="submission-history">
            <strong>提交历史</strong>
            <a v-for="item in lesson.submissions" :key="item.id" :href="scoped(`/lab-api/course/submissions/${item.id}/download`)">
              <span>v{{ item.version }} · {{ item.standardPath ? '标准路径' : '自选路径' }}<em v-if="item.late">晚交</em><em v-if="item.size === 0">空作业!</em></span><small>{{ item.fileCount }} 个文件 · {{ formatBytes(item.size) }} · {{ formatTime(item.createdAt) }} · 下载快照</small><small v-if="item.note" class="submission-history-note">我的提交备注：{{ item.note }}</small><small v-if="item.adminNote" class="submission-history-note teacher-review">教师评语：{{ item.adminNote }}<template v-if="item.adminNoteAt"> · {{ formatTime(item.adminNoteAt) }}</template></small>
            </a>
          </div>
        </article>
      </div>
    </section>
  </main>

  <div v-if="browserLesson" class="modal-backdrop" @mousedown.self="browserLesson = null">
    <section class="modal-card workspace-browser">
      <button class="modal-close" @click="browserLesson = null">×</button>
      <p class="overline">WORKSPACE PICKER</p><h2>选择提交内容</h2>
      <div class="browser-location"><button :disabled="!browserPath || busy" @click="parentPath">← 上一级</button><code>/workspace/{{ browserPath }}</code></div>
      <div class="browser-list">
        <p v-if="!entries.length">此目录为空</p>
        <div v-for="entry in entries" :key="entry.path" :class="{ selected: selectedPath === entry.path }" @click="selectedPath = entry.path" @dblclick="entry.type === 'directory' && browse(browserLesson, entry.path)">
          <button v-if="entry.type === 'directory'" title="双击这一行打开目录">▣ {{ entry.name }}</button>
          <span v-else>▤ {{ entry.name }}</span><small>{{ entry.type === 'directory' ? '目录 · 双击打开' : formatBytes(entry.size) }}</small>
        </div>
      </div>
      <p class="selected-file">将提交：<code>/workspace/{{ selectedPath }}</code></p>
      <label><span>提交备注（选填，最多 500 字）</span><textarea v-model="submissionNotes[browserLesson.id]" rows="3" maxlength="500" placeholder="例如：实现思路、需要老师留意的问题"></textarea></label>
      <div class="modal-actions"><button class="button secondary" @click="browserLesson = null">取消</button><button class="button primary" :disabled="busy || !selectedPath" @click="submit(browserLesson, selectedPath)">提交所选内容</button></div>
    </section>
  </div>

  <div v-if="extensionLesson" class="modal-backdrop" @mousedown.self="extensionLesson = null">
    <form class="modal-card extension-request-modal" @submit.prevent="requestExtension">
      <button type="button" class="modal-close" @click="extensionLesson = null">×</button>
      <p class="overline">DEADLINE EXTENSION</p><h2>{{ editingExtensionId ? '修改延期申请' : '申请作业延期' }}</h2>
      <p class="muted">当前个人截止：{{ formatTime(extensionLesson.effectiveDeadlineAt) }}。批准后将在此基础上追加时长。</p>
      <label><span>追加时长</span><select v-model.number="extensionHours"><option v-for="hours in 14" :key="hours" :value="hours * 12">{{ hours * 12 }} 小时</option></select></label>
      <label><span>申请理由（10–500 字）</span><textarea v-model="extensionReason" rows="5" minlength="10" maxlength="500" required></textarea></label>
      <p class="muted">申请后的目标截止：{{ formatTime(extensionLesson.effectiveDeadlineAt + extensionHours * 60 * 60 * 1000) }}</p>
      <div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="extensionLesson = null">取消</button><button class="button primary" :disabled="busy || extensionReason.trim().length < 10">{{ editingExtensionId ? '保存修改' : '提交申请' }}</button></div>
    </form>
  </div>
</template>
