<script setup>
import { inject } from 'vue'
import { scoped } from '../api.js'
const archived=inject('archived'),demo=inject('demo')
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { api, formatTime } from '../api.js'
import TeamAssignments from './TeamAssignments.vue'

const emit = defineEmits(['notify'])
const courseName = ref('')
const courseLateEnabled = ref(true)
const courseLateHours = ref(168)
const savedCoursePolicy = ref({ enabled: true, hours: 168 })
const selectedStudents = ref([])
const lateEditor = ref(null)
const lessons = ref([])
const editing = ref(null)
const busy = ref(false)
const submissionsLesson = ref(null)
const submissions = ref([])
const extensionRequests = ref([])
const students = ref([])
const submissionSearch = ref('')
const submissionFilter = ref('all')
const submissionPage = ref(1)
const submissionPageSize = 30
const expandedStudentId = ref(null)
const previewFiles = ref([])
const previewLoading = ref(false)
const previewTruncated = ref(false)
const deadlineEditor = ref(null)
const extensionEditor = ref(null)
const reviewEditor = ref(null)
const privateNoteEditor = ref(null)
const relayExport = ref(null)
const snapshots = ref([])
const snapshotEditor = ref(null)
const snapshotBusy = ref(false)
const snapshotConnectionError = ref(false)
let snapshotTimer = null
let snapshotPolling = false
let relayExportTimer = null
let relayExportDisposed = false
const platformAdmin=inject('admin'), active=inject('active'), groups=inject('groups')
const canAudit = computed(()=>platformAdmin.value && !demo.value && !archived.value)
const relayExportStorageKey = 'course-submission-export:'+active.value.id
const copying=ref(null)
function copyLesson(row) {
  const date=row.deadlineAt?new Date(row.deadlineAt-new Date().getTimezoneOffset()*60000).toISOString().slice(0,16):''
  copying.value={lessonId:row.id,title:row.title,publish:false,publishSource:!row.published&&!archived.value,
    options:groups.value.filter(g=>g.id!==active.value.id && !g.archived).map(g=>({id:g.id,label:g.term+' · '+g.name,date,checked:false}))}
}
async function saveCopies(){
  const {lessonId,publish,publishSource,options}=copying.value
  const targets=options.filter(g=>g.checked).map(g=>({id:g.id,deadline:g.date?new Date(g.date).getTime():null}))
  if(!targets.length) return emit('notify','请选择目标班级','error')
  busy.value=true
  try {
    await api('/lab-api/sections/'+active.value.id+'/copy',{method:'POST',body:{lessonId,targets,publish,publishSource:publish && publishSource}})
    copying.value=null
    await load()
    emit('notify',publish?'已分别发布课次':'已复制为独立草稿')
  } catch(e){emit('notify',e.message,'error')} finally {busy.value=false}
}

function rememberRelayExport() {
  try {
    if (relayExport.value) sessionStorage.setItem(relayExportStorageKey, JSON.stringify(relayExport.value))
    else sessionStorage.removeItem(relayExportStorageKey)
  } catch { /* Export still works when browser storage is unavailable. */ }
}

function dismissRelayExport() {
  clearRelayExportTimer()
  relayExport.value = null
  rememberRelayExport()
}
const pendingExtensionRequests = computed(() => extensionRequests.value.filter((item) => item.status === 'pending'))
const reviewedExtensionRequests = computed(() => extensionRequests.value.filter((item) => item.status !== 'pending'))
const submissionStatusLabels = {
  on_time: '正常提交',
  approved_extension: '获批延期提交',
  late: '晚交',
  missing: '未交'
}

const latestByStudent = computed(() => {
  const result = new Map()
  for (const item of submissions.value) if (!result.has(item.userId)) result.set(item.userId, item)
  return result
})
const expectedStudents=computed(()=>students.value.filter(u=>!u.former))
const submissionStats = computed(() => ({
  total: expectedStudents.value.length,
  onTime: expectedStudents.value.filter((student) => (latestByStudent.value.get(student.id)?.status || 'missing') === 'on_time').length,
  approvedExtension: expectedStudents.value.filter((student) => latestByStudent.value.get(student.id)?.status === 'approved_extension').length,
  late: expectedStudents.value.filter((student) => latestByStudent.value.get(student.id)?.status === 'late').length,
  missing: expectedStudents.value.filter((student) => !latestByStudent.value.has(student.id)).length
}))
const submissionRows = computed(() => students.value.map((user) => ({ ...user, latest: latestByStudent.value.get(user.id) || null,
  status: latestByStudent.value.get(user.id)?.status || 'missing',
  history: submissions.value.filter((item) => item.userId === user.id),
  extensionRequests: extensionRequests.value.filter((item) => item.userId === user.id) })).filter((row) => {
  if ((submissionFilter.value==='former') !== !!row.former) return false
  const term = submissionSearch.value.trim().toLowerCase()
  if (term && !row.username.toLowerCase().includes(term) && !row.displayName.toLowerCase().includes(term)) return false
  if (submissionFilter.value !== 'all' && submissionFilter.value !== 'former' && row.status !== submissionFilter.value) return false
  return true
}))
const submissionPages = computed(() => Math.max(1, Math.ceil(submissionRows.value.length / submissionPageSize)))
const pagedSubmissionRows = computed(() => submissionRows.value.slice((submissionPage.value - 1) * submissionPageSize, submissionPage.value * submissionPageSize))
watch([submissionSearch, submissionFilter], () => {
  submissionPage.value = 1
  selectedStudents.value = []
})
function selectFilteredStudents(event) {
  selectedStudents.value = event.target.checked ? submissionRows.value.map(row => row.id) : []
}

function formatBytes(value) {
  const bytes = Number(value || 0)
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function localDateTime(timestamp) {
  return timestamp ? new Date(timestamp - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
}

function lessonPaths(position) {
  return {
    coursewarePath: `course/week-${position}/materials`,
    assignmentPath: `course/week-${position}/homework`
  }
}

const blank = () => {
  const position = lessons.value.length + 1
  return { position, title: '', lessonDate: '', description: '', assignmentInstructions: '', ...lessonPaths(position), deadlineLocal: '', lateMode: 'inherit', customHours: savedCoursePolicy.value.hours, published: false, maxMegabytes: 500, maxFiles: 5000, ignoredText: '.git, node_modules, .cache, __pycache__' }
}

watch(() => editing.value?.position, (position, previousPosition) => {
  if (!editing.value || editing.value.id || !Number.isFinite(position)) return
  const previousPaths = lessonPaths(previousPosition)
  const nextPaths = lessonPaths(position)
  if (!editing.value.coursewarePath || editing.value.coursewarePath === previousPaths.coursewarePath) {
    editing.value.coursewarePath = nextPaths.coursewarePath
  }
  if (!editing.value.assignmentPath || editing.value.assignmentPath === previousPaths.assignmentPath) {
    editing.value.assignmentPath = nextPaths.assignmentPath
  }
})

function editLesson(lesson = null) {
  editing.value = lesson ? {
    ...lesson, lateMode: lesson.lateHours == null ? 'inherit' : lesson.lateHours === 0 ? 'closed' : 'open',
    customHours: lesson.lateHours || savedCoursePolicy.value.hours, deadlineLocal: lesson.deadlineAt ? new Date(lesson.deadlineAt - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '',
    maxMegabytes: Math.round(lesson.maxBytes / 1024 / 1024), ignoredText: lesson.ignoredNames.join(', ')
  } : blank()
}

async function load() {
  try {
    const result = await api('/lab-api/admin/course')
    courseName.value = result.course.COURSE_NAME
    courseLateEnabled.value = result.course.COURSE_LATE_ENABLED !== '0'
    courseLateHours.value = Number(result.course.COURSE_LATE_HOURS || 168)
    savedCoursePolicy.value = { enabled: courseLateEnabled.value, hours: courseLateHours.value }
    lessons.value = result.lessons
  } catch (error) { emit('notify', error.message, 'error') }
}

async function saveCourse() {
  busy.value = true
  try {
    const { course } = await api('/lab-api/admin/course', { method: 'PUT', body: {
      COURSE_NAME: courseName.value, lateEnabled: courseLateEnabled.value, lateHours: courseLateHours.value
    } })
    savedCoursePolicy.value = { enabled: course.COURSE_LATE_ENABLED === '1', hours: Number(course.COURSE_LATE_HOURS) }
    emit('notify', '课程设置已保存')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function saveLesson() {
  const item = editing.value
  const body = { ...item, lateHours: item.lateMode === 'inherit' ? null : item.lateMode === 'closed' ? 0 : item.customHours, deadlineAt: item.deadlineLocal ? new Date(item.deadlineLocal).getTime() : null, maxBytes: Number(item.maxMegabytes) * 1024 * 1024, maxFiles: Number(item.maxFiles), ignoredNames: item.ignoredText.split(',').map((part) => part.trim()).filter(Boolean) }
  if (!body.coursewarePath) body.coursewarePath = lessonPaths(body.position).coursewarePath
  if (!body.assignmentPath) body.assignmentPath = lessonPaths(body.position).assignmentPath
  busy.value = true
  try {
    await api(item.id ? `/lab-api/admin/course/lessons/${item.id}` : '/lab-api/admin/course/lessons', { method: item.id ? 'PUT' : 'POST', body })
    editing.value = null
    await load()
    emit('notify', '课次设置已保存')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function togglePublish(lesson) {
  try { await api(`/lab-api/admin/course/lessons/${lesson.id}`, { method: 'PUT', body: { ...lesson, published: !lesson.published } }); await load() }
  catch (error) { emit('notify', error.message, 'error') }
}

async function removeLesson(lesson) {
  if (!window.confirm(`删除“${lesson.title}”？已有提交的课次不能删除。`)) return
  try { await api(`/lab-api/admin/course/lessons/${lesson.id}`, { method: 'DELETE' }); await load(); emit('notify', '课次已删除') }
  catch (error) { emit('notify', error.message, 'error') }
}

async function uploadMaterials(lesson, event) {
  const input = event.target
  const files = [...(input.files || [])]
  if (!files.length) return
  busy.value = true
  try {
    for (const file of files) {
      const response = await fetch(scoped(`/lab-api/admin/course/lessons/${lesson.id}/materials`), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `上传失败（${response.status}）`)
    }
    input.value = ''
    await load()
    emit('notify', `已上传 ${files.length} 个课件；同名文件已成为最新版`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function currentMaterials(lesson) {
  return lesson.materials.filter((item) => item.current !== false)
}

function olderMaterials(lesson) {
  return lesson.materials.filter((item) => item.current === false)
}

async function renameMaterial(file) {
  const filename = window.prompt('输入新的课件文件名（包括扩展名）：', file.filename)?.trim()
  if (!filename || filename === file.filename) return
  try {
    await api(`/lab-api/admin/course/materials/${file.id}`, { method: 'PATCH', body: { filename } })
    await load()
    emit('notify', '课件名称已更新，历史版本同步归入新名称')
  } catch (error) { emit('notify', error.message, 'error') }
}

async function deleteMaterial(file) {
  if (!window.confirm(`删除课件“${file.filename}”及其全部历史版本？已分发到学生 workspace 的副本不会被删除。`)) return
  try {
    await api(`/lab-api/admin/course/materials/${file.id}`, { method: 'DELETE' })
    await load()
    emit('notify', '课件及其历史版本已删除')
  } catch (error) { emit('notify', error.message, 'error') }
}

async function distribute(lesson) {
  if (!window.confirm(`将本节最新版课件覆盖分发到本班在读学生的 /workspace/${lesson.coursewarePath}？`)) return
  busy.value = true
  try {
    const result = await api(`/lab-api/admin/course/lessons/${lesson.id}/distribute`, { method: 'POST', body: {} })
    const failed = result.results.filter((item) => !item.ok)
    emit('notify', failed.length ? `分发完成，${failed.length} 名学生失败` : `已覆盖分发给 ${result.results.length} 名学生`, failed.length ? 'error' : 'success')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function viewSubmissions(lesson) {
  try {
    const result = await api(`/lab-api/admin/course/lessons/${lesson.id}/submissions`)
    selectedStudents.value = []
    submissionsLesson.value = lesson
    submissions.value = result.submissions
    extensionRequests.value = result.extensionRequests
    students.value = result.students
    submissionSearch.value = ''
    submissionFilter.value = 'all'
    submissionPage.value = 1
    expandedStudentId.value = null
    previewFiles.value = []
    deadlineEditor.value = null
    extensionEditor.value = null
    reviewEditor.value = null
    privateNoteEditor.value = null
  } catch (error) { emit('notify', error.message, 'error') }
}

function clearRelayExportTimer() {
  if (relayExportTimer) window.clearTimeout(relayExportTimer)
  relayExportTimer = null
}

async function pollRelayExport(jobId) {
  try {
    const result = await api(`/lab-api/admin/course/exports/${jobId}`, { signal: AbortSignal.timeout(15_000) })
    if (relayExportDisposed || !relayExport.value || relayExport.value.jobId !== jobId) return
    relayExport.value = { ...relayExport.value, ...result, reconnecting: false, retryCount: 0 }
    if (result.status === 'done') {
      clearRelayExportTimer()
      if (!relayExport.value.downloadStarted) {
        relayExport.value.downloadStarted = true
        window.location.href = scoped(result.downloadUrl)
      }
      rememberRelayExport()
      return
    }
    if (result.status === 'error') {
      clearRelayExportTimer()
      emit('notify', result.error || '导出失败', 'error')
      relayExport.value = null
      rememberRelayExport()
      return
    }
    rememberRelayExport()
    relayExportTimer = window.setTimeout(() => pollRelayExport(jobId), 1500)
  } catch (error) {
    if (relayExportDisposed || relayExport.value?.jobId !== jobId) return
    clearRelayExportTimer()
    if ([401, 403, 404].includes(error.status)) {
      emit('notify', error.message, 'error')
      relayExport.value = null
    } else {
      const retryCount = (relayExport.value.retryCount || 0) + 1
      relayExport.value = { ...relayExport.value, reconnecting: true, retryCount }
      relayExportTimer = window.setTimeout(() => pollRelayExport(jobId), Math.min(30_000, 1500 * 2 ** Math.min(retryCount, 5)))
    }
    rememberRelayExport()
  }
}

async function exportRelayLogs(lesson) {
  if (relayExport.value && ['queued', 'running'].includes(relayExport.value.status)) return
  clearRelayExportTimer()
  try {
    const result = await api(`/lab-api/admin/course/lessons/${lesson.id}/submissions/export`, { method: 'POST', body: {} })
    relayExport.value = { ...result, lessonId: lesson.id, lessonTitle: lesson.title }
    rememberRelayExport()
    void pollRelayExport(result.jobId)
  } catch (error) { emit('notify', error.message, 'error') }
}

function relayExportActive(lesson) {
  return relayExport.value?.lessonId === lesson?.id && ['queued', 'running'].includes(relayExport.value.status)
}

function latestSnapshot(lesson) {
  return snapshots.value.find((job) => job.lessonId === lesson.id && job.status !== 'cancelled')
}

function readySnapshot(lesson) {
  return snapshots.value.find((job) => job.lessonId === lesson.id && job.status === 'done')
}

function snapshotActive(lesson) {
  return snapshots.value.some((job) => job.lessonId === lesson.id && ['scheduled', 'queued', 'running'].includes(job.status))
}

function snapshotStatus(job) {
  return { scheduled: '等待定时执行', queued: '排队中', running: '正在准备', done: '快照已就绪', error: '准备失败', cancelled: '已取消' }[job?.status] || '尚未准备快照'
}

async function pollSnapshots() {
  if (snapshotPolling || relayExportDisposed) return
  snapshotPolling = true
  try {
    const result = await api('/lab-api/admin/course/export-snapshots', { signal: AbortSignal.timeout(15_000) })
    if (relayExportDisposed) return
    snapshots.value = result.snapshots
    snapshotConnectionError.value = false
  } catch { snapshotConnectionError.value = true }
  finally {
    snapshotPolling = false
    if (!relayExportDisposed) snapshotTimer = window.setTimeout(pollSnapshots, snapshots.value.some((job) => ['queued', 'running'].includes(job.status)) ? 3000 : 15_000)
  }
}

async function prepareSnapshot() {
  const editor = snapshotEditor.value
  const scheduledAt = editor.mode === 'later' ? new Date(editor.time).getTime() : null
  if (editor.mode === 'later' && (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now())) return emit('notify', '请选择未来的执行时间', 'error')
  snapshotBusy.value = true
  try {
    const job = await api(`/lab-api/admin/course/lessons/${editor.lesson.id}/export-snapshots`, { method: 'POST', body: { scheduledAt } })
    snapshots.value = [job, ...snapshots.value.filter((item) => item.jobId !== job.jobId)]
    snapshotEditor.value = null
    window.clearTimeout(snapshotTimer)
    void pollSnapshots()
    emit('notify', job.status === 'scheduled' ? '已安排快照任务，关闭页面后仍会按时执行' : '快照任务已提交，可关闭页面，平台会在后台继续整理')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { snapshotBusy.value = false }
}

async function cancelSnapshot(job) {
  try {
    const result = await api(`/lab-api/admin/course/export-snapshots/${job.jobId}`, { method: 'DELETE' })
    snapshots.value = snapshots.value.map((item) => item.jobId === job.jobId ? result : item)
    emit('notify', '定时任务已取消')
  } catch (error) { emit('notify', error.message, 'error') }
}

function auditStage(task) {
  if (task?.done) return '整理完成'
  return { queued: '等待整理线程', connecting: '连接对话来源', inventory: '扫描记录目录', manifests: '核对请求清单',
    copying: '读取对话正文', compacting: '精简已有缓存', reading: '合并问答内容', writing: '生成精简记录', done: '整理完成' }[task?.stage] || '等待开始'
}

function exportDuration(seconds = 0) {
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}

function editStudentDeadline(row) {
  deadlineEditor.value = {
    ...row,
    deadlineLocal: localDateTime(row.deadlineOverrideAt || row.effectiveDeadlineAt || submissionsLesson.value?.deadlineAt)
  }
}

function editLateSubmission(row) {
  const ids = row ? [row.id] : [...selectedStudents.value]
  lateEditor.value = {
    ids, name: row ? row.displayName : `已选 ${ids.length} 名学生`,
    mode: row?.personalLateHours === 0 ? 'closed' : 'open',
    hours: row?.personalLateHours || submissionsLesson.value.lateHours || savedCoursePolicy.value.hours
  }
}

async function saveLateSubmission() {
  const editor = lateEditor.value
  busy.value = true
  try {
    const result = await api(`/lab-api/admin/course/lessons/${submissionsLesson.value.id}/late-submission`, {
      method: 'PUT', body: { userIds: editor.ids, enabled: editor.mode === 'inherit' ? null : editor.mode === 'open', hours: editor.hours }
    })
    const updates = new Map(result.students.map(student => [student.id, student]))
    students.value = students.value.map(student => ({ ...student, ...updates.get(student.id) }))
    extensionRequests.value = extensionRequests.value.map(request => updates.has(request.userId)
      ? { ...request, lateSubmissionAllowed: updates.get(request.userId).lateSubmissionAllowed } : request)
    selectedStudents.value = []
    lateEditor.value = null
    emit('notify', `已更新 ${editor.ids.length} 名学生的晚交设置`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function extensionStatus(request) {
  if (request.lateSubmissionAllowed && request.status === 'rejected') return '已拒绝（允许晚交）'
  return { pending: '待审批', approved: '已批准', rejected: '已拒绝', withdrawn: '已撤回' }[request.status] || request.status
}

async function saveStudentDeadline() {
  const editor = deadlineEditor.value
  const deadlineAt = editor.deadlineLocal ? new Date(editor.deadlineLocal).getTime() : NaN
  if (!Number.isFinite(deadlineAt)) return emit('notify', '请选择有效的个人截止时间', 'error')
  busy.value = true
  try {
    await api(`/lab-api/admin/course/lessons/${submissionsLesson.value.id}/students/${editor.id}/deadline`, {
      method: 'PUT', body: { deadlineAt }
    })
    deadlineEditor.value = null
    await viewSubmissions(submissionsLesson.value)
    emit('notify', '个人截止时间已保存，晚交状态已重新计算')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function resetStudentDeadline() {
  const editor = deadlineEditor.value
  busy.value = true
  try {
    await api(`/lab-api/admin/course/lessons/${submissionsLesson.value.id}/students/${editor.id}/deadline`, { method: 'DELETE' })
    deadlineEditor.value = null
    await viewSubmissions(submissionsLesson.value)
    emit('notify', '已恢复课程截止时间，晚交状态已重新计算')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function editSubmissionNote(item) {
  reviewEditor.value = {
    id: item.id,
    version: item.version,
    displayName: item.displayName,
    username: item.username,
    adminNote: item.adminNote || ''
  }
}

async function saveSubmissionNote() {
  const editor = reviewEditor.value
  busy.value = true
  try {
    const updated = await api(`/lab-api/admin/course/submissions/${editor.id}/note`, {
      method: 'PATCH', body: { adminNote: editor.adminNote }
    })
    const index = submissions.value.findIndex((item) => item.id === editor.id)
    if (index >= 0) submissions.value[index] = { ...submissions.value[index], ...updated }
    reviewEditor.value = null
    emit('notify', updated.adminNote ? '教师评语已保存' : '教师评语已清空')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

function editPrivateNote(item) {
  privateNoteEditor.value = {
    id: item.id,
    version: item.version,
    displayName: item.displayName,
    username: item.username,
    privateNote: item.privateNote || ''
  }
}

async function savePrivateNote() {
  const editor = privateNoteEditor.value
  busy.value = true
  try {
    const updated = await api(`/lab-api/admin/course/submissions/${editor.id}/private-note`, {
      method: 'PATCH', body: { privateNote: editor.privateNote }
    })
    const index = submissions.value.findIndex((item) => item.id === editor.id)
    if (index >= 0) submissions.value[index] = { ...submissions.value[index], ...updated }
    privateNoteEditor.value = null
    emit('notify', updated.privateNote ? '教师私有备注已保存' : '教师私有备注已清空')
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function toggleSubmissionPreview(row) {
  if (expandedStudentId.value === row.id) {
    expandedStudentId.value = null
    previewFiles.value = []
    return
  }
  expandedStudentId.value = row.id
  previewFiles.value = []
  previewTruncated.value = false
  if (!row.latest) return
  previewLoading.value = true
  try {
    const result = await api(`/lab-api/admin/course/submissions/${row.latest.id}/files`)
    if (expandedStudentId.value !== row.id) return
    previewFiles.value = result.files
    previewTruncated.value = result.truncated
  } catch (error) { emit('notify', error.message, 'error') }
  finally { previewLoading.value = false }
}

async function reviewExtension(request, status, allowLateSubmission = false) {
  const action = status === 'approved' ? '批准' : allowLateSubmission ? '拒绝但允许晚交' : '拒绝'
  const responseNote = window.prompt(`${action} ${request.displayName} 的延期申请。可填写审批说明：`, '')
  if (responseNote === null) return
  await submitExtensionReview(request, { status, allowLateSubmission, responseNote })
}

function editExtensionDeadline(request) {
  extensionEditor.value = {
    ...request,
    deadlineLocal: localDateTime(request.requestedDeadlineAt),
    responseNote: ''
  }
}

async function approveCustomExtension() {
  const editor = extensionEditor.value
  const approvedDeadlineAt = new Date(editor.deadlineLocal).getTime()
  if (!Number.isFinite(approvedDeadlineAt) || approvedDeadlineAt <= Date.now() || approvedDeadlineAt <= editor.baseDeadlineAt) {
    return emit('notify', '请选择晚于当前时间和申请前截止时间的有效日期时间', 'error')
  }
  await submitExtensionReview(editor, { status: 'approved', approvedDeadlineAt, responseNote: editor.responseNote })
}

async function submitExtensionReview(request, body) {
  if (busy.value) return
  busy.value = true
  try {
    await api(`/lab-api/admin/course/extension-requests/${request.id}/review`, { method: 'POST', body })
    extensionEditor.value = null
    const lesson = submissionsLesson.value
    await viewSubmissions(lesson)
    await load()
    emit('notify', body.allowLateSubmission ? '已拒绝延期申请，并允许该学生晚交' : `已${body.status === 'approved' ? '批准' : '拒绝'}延期申请`)
  } catch (error) { emit('notify', error.message, 'error') }
  finally { busy.value = false }
}

async function removeSubmission(item) {
  if (!window.confirm(`删除 ${item.displayName} 的 v${item.version} 提交快照？`)) return
  try { await api(`/lab-api/admin/course/submissions/${item.id}`, { method: 'DELETE' }); await viewSubmissions(submissionsLesson.value) }
  catch (error) { emit('notify', error.message, 'error') }
}

function collect(lesson) {
  if (!window.confirm(`立即从本班在读学生的 /workspace/${lesson.assignmentPath} 收取当前内容？`)) return
  const form = document.createElement('form')
  form.method = 'POST'; form.action = scoped(`/lab-api/admin/course/lessons/${lesson.id}/collect`); form.style.display = 'none'
  document.body.appendChild(form); form.submit(); form.remove()
}

onMounted(() => {
  load()
  if(!canAudit.value) return
  void pollSnapshots()
  try {
    const saved = JSON.parse(sessionStorage.getItem(relayExportStorageKey) || 'null')
    if (saved?.jobId && (!saved.expiresAt || saved.expiresAt > Date.now())) {
      relayExport.value = saved
      void pollRelayExport(saved.jobId)
    } else sessionStorage.removeItem(relayExportStorageKey)
  } catch { /* Ignore malformed or unavailable browser storage. */ }
})
onUnmounted(() => { relayExportDisposed = true; clearRelayExportTimer(); window.clearTimeout(snapshotTimer) })
</script>

<template>
  <main class="dashboard course-admin">
    <div v-if="copying" class="modal-backdrop">
      <form class="modal-card class-form" @submit.prevent="saveCopies">
        <h2>复制与多班发布</h2><strong>{{copying.title}}</strong>
        <p>各班独立保存课次和课件，学生的作业和评语不会复制。截止时间可以分别修改。</p>
        <div v-for="o in copying.options" :key="o.id" class="bar"><label class="pick"><input type="checkbox" v-model="o.checked">{{o.label}}</label><input v-model="o.date" type="datetime-local" :aria-label="o.label+'截止时间'"></div>
        <label class="pick"><input type="checkbox" v-model="copying.publish">直接发布到所选班级（不勾选则保存为草稿）</label>
        <label v-if="copying.publish && !archived && !lessons.find(l=>l.id===copying.lessonId)?.published" class="pick"><input type="checkbox" v-model="copying.publishSource">同时发布当前班级的原课次</label>
        <div class="bar"><button type="button" class="button secondary" @click="copying=null">取消</button><button :disabled="busy" class="button primary">{{copying.publish?'确认发布':'复制草稿'}}</button></div>
      </form>
    </div>
    <section class="admin-heading">
      <div><p class="eyebrow">COURSE & ASSIGNMENTS</p><h1>课程与作业</h1><p>管理本班课件、作业与反馈。</p></div>
      <button v-if="!archived" class="button primary" @click="editLesson()">＋ 新建课次</button>
    </section>
    <div class="course-assignment-columns">
      <TeamAssignments admin @notify="(...args) => emit('notify', ...args)" />
      <section class="individual-assignments" aria-label="个人作业">
        <form v-if="!archived" class="course-name-card" @submit.prevent="saveCourse">
          <label><span>课程名称</span><input :disabled="!platformAdmin" v-model.trim="courseName" maxlength="100" required></label>
          <label><span>默认晚交</span><select v-model="courseLateEnabled"><option :value="true">开放</option><option :value="false">关闭</option></select></label>
          <label><span>默认时长（小时）</span><input v-model.number="courseLateHours" type="number" min="1" max="8760" required></label>
          <button class="button secondary compact" :disabled="busy">保存课程设置</button>
        </form>
        <p v-if="!lessons.length" class="course-empty">还没有课次，请创建第一节课。</p>
        <section v-for="lesson in lessons" :key="lesson.id" class="admin-lesson-card">
          <header><div><span>第 {{ lesson.position || lesson.id }} 课 · {{ lesson.published ? '学生可见' : '草稿' }}</span><h2>{{ lesson.title }}</h2></div><div class="row-actions"><button v-if="groups.some(g=>g.id!==active.id&&!g.archived)" @click="copyLesson(lesson)">复制 / 多班发布</button><button v-if="!archived" @click="editLesson(lesson)">编辑</button><button v-if="!archived" @click="togglePublish(lesson)">{{ lesson.published ? '隐藏' : '发布' }}</button><button v-if="!archived" class="danger-text" @click="removeLesson(lesson)">删除</button></div></header>
          <div class="lesson-meta"><span>课件目录 <code>/workspace/{{ lesson.coursewarePath }}</code></span><span>作业路径 <code>/workspace/{{ lesson.assignmentPath }}</code></span><span>截止 {{ lesson.deadlineAt ? formatTime(lesson.deadlineAt) : '不限' }}</span></div>
          <div class="material-admin">
            <div class="material-manager">
              <p v-if="!currentMaterials(lesson).length" class="muted">暂无课件。</p>
              <div v-for="file in currentMaterials(lesson)" :key="file.id" class="material-row">
                <div><strong>{{ file.filename }}</strong><small>当前版本 v{{ file.version }} · {{ Math.ceil(file.size / 1024) }} KB · {{ formatTime(file.createdAt) }}</small></div>
                <span><a :href="scoped(`/lab-api/admin/course/materials/${file.id}/download`)">下载</a><button v-if="!archived" @click="renameMaterial(file)">重命名</button><button v-if="!archived" class="danger-text" @click="deleteMaterial(file)">删除</button></span>
              </div>
              <details v-if="olderMaterials(lesson).length"><summary>查看 {{ olderMaterials(lesson).length }} 个历史版本</summary><div v-for="file in olderMaterials(lesson)" :key="file.id" class="material-history"><span>{{ file.filename }} · v{{ file.version }} · {{ formatTime(file.createdAt) }}</span><a :href="scoped(`/lab-api/admin/course/materials/${file.id}/download`)">下载</a></div></details>
            </div>
            <label v-if="!archived" class="upload-button">选择课件<input type="file" multiple @change="uploadMaterials(lesson, $event)"></label>
            <button class="button secondary compact" v-if="!archived" :disabled="busy || !currentMaterials(lesson).length" @click="distribute(lesson)">分发到本班工作区</button>
            <button v-if="!archived" class="button secondary compact" @click="collect(lesson)">收取本班工作区</button>
            <button class="button secondary compact submission-review-button" @click="viewSubmissions(lesson)">查看提交<span v-if="lesson.pendingExtensionCount" class="pending-badge">{{ lesson.pendingExtensionCount }} 条延期待审批</span></button>
            <a class="button primary compact" :href="scoped(`/lab-api/admin/course/lessons/${lesson.id}/submissions/download`)">下载作业汇总 ZIP</a>
            <button class="button secondary compact" v-if="canAudit" :disabled="relayExportActive(lesson)" @click="exportRelayLogs(lesson)">{{ relayExportActive(lesson) ? '导出中…' : '导出作业&对话记录 ZIP' }}</button>
            <button class="button secondary compact" v-if="canAudit" :disabled="snapshotActive(lesson)" @click="snapshotEditor = { lesson, mode: 'now', time: '' }">准备导出快照</button>
          </div>
          <div v-if="canAudit" class="course-export-snapshot">
            <strong>{{ snapshotStatus(latestSnapshot(lesson)) }}</strong>
            <small v-if="snapshotConnectionError">快照状态连接暂时中断，正在重试。</small>
            <template v-if="latestSnapshot(lesson)">
              <span v-if="latestSnapshot(lesson).status === 'scheduled'">计划执行：{{ formatTime(latestSnapshot(lesson).scheduledAt) }}</span>
              <span v-if="['queued', 'running'].includes(latestSnapshot(lesson).status)">已用时 {{ exportDuration(latestSnapshot(lesson).progress?.elapsedSeconds) }}<template v-if="latestSnapshot(lesson).resumed"> · 服务重启后继续整理</template></span>
              <template v-if="latestSnapshot(lesson).status === 'running'">
                <small v-if="latestSnapshot(lesson).progress?.tasks?.collecting">作业 {{ latestSnapshot(lesson).progress.tasks.collecting.completed || 0 }}/{{ latestSnapshot(lesson).progress.tasks.collecting.total || 0 }} 人 · {{ latestSnapshot(lesson).progress.tasks.collecting.activeStudents?.join('、') }}</small>
                <small v-if="latestSnapshot(lesson).progress?.tasks?.auditing">对话：{{ auditStage(latestSnapshot(lesson).progress.tasks.auditing) }} · 已扫描 {{ latestSnapshot(lesson).progress.tasks.auditing.scanned || 0 }} · 已核对 {{ latestSnapshot(lesson).progress.tasks.auditing.completed || 0 }}/{{ latestSnapshot(lesson).progress.tasks.auditing.total || 0 }} · 新整理 {{ latestSnapshot(lesson).progress.tasks.auditing.processed || 0 }}<template v-if="latestSnapshot(lesson).progress.tasks.auditing.currentStudent"> · {{ latestSnapshot(lesson).progress.tasks.auditing.currentStudent }}</template></small>
                <small v-if="latestSnapshot(lesson).progress?.tasks?.packing">打包：复用 {{ latestSnapshot(lesson).progress.tasks.packing.reusedStudents || 0 }} 人 · 更新 {{ latestSnapshot(lesson).progress.tasks.packing.updatedStudents || 0 }}/{{ latestSnapshot(lesson).progress.tasks.packing.studentsTotal || 0 }} 人 · {{ formatBytes(latestSnapshot(lesson).progress.tasks.packing.inputBytes || 0) }}/{{ formatBytes(latestSnapshot(lesson).progress.tasks.packing.totalBytes || 0) }}</small>
                <small v-if="latestSnapshot(lesson).progress?.idleSeconds >= 15">已有 {{ latestSnapshot(lesson).progress.idleSeconds }} 秒未收到新的处理进度。</small>
              </template>
              <p v-if="latestSnapshot(lesson).status === 'error'" class="snapshot-error">{{ latestSnapshot(lesson).error }}。可再次准备，已完成的有效缓存会继续复用。</p>
              <button v-if="['scheduled', 'queued'].includes(latestSnapshot(lesson).status)" class="button secondary compact" @click="cancelSnapshot(latestSnapshot(lesson))">取消计划</button>
            </template>
            <small v-if="readySnapshot(lesson)">可复用快照：{{ formatTime(readySnapshot(lesson).details?.checkedAt || readySnapshot(lesson).completedAt) }} · 保留至 {{ formatTime(readySnapshot(lesson).expiresAt) }}<template v-if="readySnapshot(lesson).details?.missingCount"> · {{ readySnapshot(lesson).details.missingCount }} 人作业未找到，请查看导出汇总</template></small>
            <small>快照保留 7 天。原导出按钮会检查并补齐变化；未提交学生仍实时回收工作区，不会替学生提交作业。</small>
          </div>
        </section>
      </section>
    </div>
  </main>

  <div v-if="snapshotEditor" class="modal-backdrop" @mousedown.self="!snapshotBusy && (snapshotEditor = null)">
    <form class="modal-card" @submit.prevent="prepareSnapshot">
      <button type="button" class="modal-close" :disabled="snapshotBusy" @click="snapshotEditor = null">×</button>
      <h2>准备导出快照</h2><p>{{ snapshotEditor.lesson.title }}</p>
      <p>后台收集作业并整理精简对话，生成可复用的 ZIP。关闭浏览器不影响执行。</p>
      <label><span>执行时间</span><select v-model="snapshotEditor.mode"><option value="now">立即开始</option><option value="later">指定时间</option></select></label>
      <label v-if="snapshotEditor.mode === 'later'"><span>本机时区：{{ Intl.DateTimeFormat().resolvedOptions().timeZone }}</span><input v-model="snapshotEditor.time" type="datetime-local" required :min="localDateTime(Date.now())" :max="localDateTime(Date.now() + 30 * 86400000)"></label>
      <p class="muted">可安排未来 30 天内的一次任务。到时采用最新提交与截止设置；任务完成后保留 7 天。</p>
      <button class="button primary" :disabled="snapshotBusy">{{ snapshotBusy ? '正在提交…' : '确认准备' }}</button>
    </form>
  </div>

  <div v-if="editing" class="modal-backdrop" @mousedown.self="editing = null">
    <form class="modal-card lesson-editor" @submit.prevent="saveLesson">
      <button type="button" class="modal-close" @click="editing = null">×</button><p class="overline">LESSON</p><h2>{{ editing.id ? '编辑课次' : '新建课次' }}</h2>
      <div class="form-grid"><label><span>顺序</span><input v-model.number="editing.position" type="number" min="0" required></label><label><span>课程日期</span><input v-model="editing.lessonDate" type="date"></label></div>
      <label><span>标题</span><input v-model.trim="editing.title" maxlength="100" required></label>
      <label><span>课次介绍</span><textarea v-model="editing.description" rows="3"></textarea></label>
      <label><span>作业说明</span><textarea v-model="editing.assignmentInstructions" rows="4"></textarea></label>
      <p class="muted">工作区的课件与作业目录按班级和课次编号自动分配。</p>
      <div class="form-grid">
        <label><span>作业晚交规则</span><select v-model="editing.lateMode"><option value="inherit">沿用本班（{{ savedCoursePolicy.enabled ? '截止后开放 ' + savedCoursePolicy.hours + ' 小时' : '关闭' }}）</option><option value="open">自定义开放</option><option value="closed">关闭</option></select></label>
        <label v-if="editing.lateMode === 'open'"><span>有效截止后开放时长（小时）</span><input v-model.number="editing.customHours" type="number" min="1" max="8760" required></label>
      </div>
      <div class="form-grid"><label><span>截止时间</span><input v-model="editing.deadlineLocal" type="datetime-local"></label><label><span>发布状态</span><select v-model="editing.published"><option :value="false">草稿</option><option :value="true">发布</option></select></label></div>
      <div class="form-grid"><label><span>最大容量（MB）</span><input v-model.number="editing.maxMegabytes" type="number" min="1" max="5120"></label><label><span>最大文件数</span><input v-model.number="editing.maxFiles" type="number" min="1" max="50000"></label></div>
      <label><span>忽略的目录名（逗号分隔）</span><input v-model="editing.ignoredText"></label>
      <div class="modal-actions"><button type="button" class="button secondary" @click="editing = null">取消</button><button class="button primary" :disabled="busy">保存课次</button></div>
    </form>
  </div>

  <div v-if="submissionsLesson" class="modal-backdrop submissions-backdrop" @mousedown.self="submissionsLesson = null">
    <section class="modal-card submissions-modal">
      <button class="modal-close" @click="submissionsLesson = null">×</button><p class="overline">SUBMISSIONS</p><h2>{{ submissionsLesson.title }}</h2>
      <section v-if="pendingExtensionRequests.length" class="extension-review-board">
        <header><div><p class="overline">EXTENSION REQUESTS</p><h3>待审批延期</h3></div><strong>{{ pendingExtensionRequests.length }}</strong></header>
        <article v-for="request in pendingExtensionRequests" :key="request.id">
          <div><h4>{{ request.displayName }} <small>@{{ request.username }}</small></h4><p>{{ request.reason }}</p><small>申请追加 {{ request.requestedHours }} 小时 · {{ formatTime(request.baseDeadlineAt) }} → {{ formatTime(request.requestedDeadlineAt) }} · 申请于 {{ formatTime(request.createdAt) }}</small></div>
          <div v-if="!archived" class="extension-review-actions"><button class="button secondary compact" :disabled="busy" @click="reviewExtension(request, 'rejected')">拒绝</button><button class="button secondary compact" :disabled="busy" @click="reviewExtension(request, 'rejected', true)">拒绝但允许晚交</button><button class="button primary compact" :disabled="busy || request.requestedDeadlineAt <= Date.now()" :title="request.requestedDeadlineAt <= Date.now() ? '目标截止时间已经过去' : ''" @click="reviewExtension(request, 'approved')">批准</button><button class="button secondary compact" :disabled="busy" @click="editExtensionDeadline(request)">自定义延期时间并批准</button></div>
        </article>
      </section>
      <details v-if="reviewedExtensionRequests.length" class="extension-review-history">
        <summary>已处理与撤回记录（{{ reviewedExtensionRequests.length }}）</summary>
        <article v-for="request in reviewedExtensionRequests" :key="request.id">
          <div><h4>{{ request.displayName }} <small>@{{ request.username }}</small><em :class="request.status">{{ extensionStatus(request) }}</em></h4><p>{{ request.reason }}</p><small>申请追加 {{ request.requestedHours }} 小时 · 申请截止 {{ formatTime(request.requestedDeadlineAt) }}<template v-if="request.approvedDeadlineAt"> · 批准截止 {{ formatTime(request.approvedDeadlineAt) }}</template><template v-if="request.reviewedAt"> · 审批于 {{ formatTime(request.reviewedAt) }}</template></small><p v-if="request.responseNote" class="review-response">老师说明：{{ request.responseNote }}</p></div>
        </article>
      </details>
      <p class="submission-fallback-note">{{archived?'归档班级仅导出已有提交。':'汇总优先使用最新提交，未提交时尝试从本班约定目录回收文件，单独标记并保留未交状态。'}}</p>
      <div class="submission-stats"><button :class="{ active: submissionFilter === 'all' }" @click="submissionFilter = 'all'"><span>全部</span><strong>{{ submissionStats.total }}</strong></button><button :class="{ active: submissionFilter === 'on_time' }" @click="submissionFilter = 'on_time'"><span>正常提交</span><strong>{{ submissionStats.onTime }}</strong></button><button :class="{ active: submissionFilter === 'approved_extension' }" @click="submissionFilter = 'approved_extension'"><span>获批延期提交</span><strong>{{ submissionStats.approvedExtension }}</strong></button><button :class="{ active: submissionFilter === 'late' }" @click="submissionFilter = 'late'"><span>晚交</span><strong>{{ submissionStats.late }}</strong></button><button :class="{ active: submissionFilter === 'missing' }" @click="submissionFilter = 'missing'"><span>未交</span><strong>{{ submissionStats.missing }}</strong></button></div>
      <button v-if="students.some(u=>u.former)" class="button secondary compact" @click="submissionFilter='former'">查看转出学生的历史提交</button>
      <div class="submission-toolbar"><div class="search-box"><span>⌕</span><input v-model="submissionSearch" placeholder="搜索姓名或账号"></div><span class="submission-download-actions"><a class="button primary compact" :href="scoped(`/lab-api/admin/course/lessons/${submissionsLesson.id}/submissions/download`)">下载统一汇总 ZIP</a><button class="button secondary compact" v-if="canAudit" :disabled="relayExportActive(submissionsLesson)" @click="exportRelayLogs(submissionsLesson)">{{ relayExportActive(submissionsLesson) ? '导出中…' : '导出作业&对话记录 ZIP' }}</button></span></div>
      <div v-if="!archived && submissionFilter!=='former'" class="late-bulk-actions">
        <label><input type="checkbox" :checked="submissionRows.length > 0 && selectedStudents.length === submissionRows.length" :indeterminate="selectedStudents.length > 0 && selectedStudents.length < submissionRows.length" @change="selectFilteredStudents"> 全选筛选结果（{{ submissionRows.length }} 人）</label>
        <button class="button secondary compact" :disabled="busy || !selectedStudents.length" @click="editLateSubmission()">批量设置晚交（{{ selectedStudents.length }} 人）</button>
      </div>
      <div class="submission-roster">
        <template v-for="row in pagedSubmissionRows" :key="row.id">
          <div class="submission-row" :class="{ expanded: expandedStudentId === row.id }">
            <div class="late-student-select"><input v-if="!archived && !row.former" v-model="selectedStudents" type="checkbox" :value="row.id" :aria-label="`选择 ${row.displayName}`"><button class="submission-student" title="查看提交内容" @click="toggleSubmissionPreview(row)"><span>{{ row.displayName.slice(0, 1) }}</span><div><strong>{{ row.displayName }}{{row.former?'（已转出）':''}}</strong><small>@{{ row.username }}</small></div></button></div>
            <div v-if="row.latest" class="submission-summary"><strong><em class="submission-status" :class="row.status">{{ submissionStatusLabels[row.status] }}</em> · v{{ row.latest.version }} · {{ row.latest.standardPath ? '标准路径' : '自选路径' }} <em v-if="row.latest.size === 0">空提交</em></strong><small>{{ row.latest.fileCount }} 个文件 · {{ formatBytes(row.latest.size) }} · {{ formatTime(row.latest.createdAt) }}</small><small>有效截止：{{ row.effectiveDeadlineAt ? formatTime(row.effectiveDeadlineAt) : '不限' }}<em v-if="row.deadlineOverrideAt" class="deadline-override-badge">个人调整</em><em v-if="row.lateSubmissionUntil || row.personalLateHours === 0 || row.lateSubmissionAllowed" class="deadline-override-badge">{{ row.personalLateHours === 0 ? '个人已关闭晚交' : row.lateSubmissionUntil ? '晚交至 ' + formatTime(row.lateSubmissionUntil) : '已开放晚交' }}</em></small><code>/workspace/{{ row.latest.sourcePath }}</code><p v-if="row.latest.note" class="submission-note-preview">学生备注：{{ row.latest.note }}</p><p v-if="row.latest.adminNote" class="admin-note-preview">教师评语：{{ row.latest.adminNote }}</p><p v-if="row.latest.privateNote" class="private-note-preview">私有备注：{{ row.latest.privateNote }}</p></div>
            <div v-else class="submission-summary missing"><strong><em class="submission-status missing">未交</em></strong><small>下载汇总时将尝试约定路径 fallback</small><small>有效截止：{{ row.effectiveDeadlineAt ? formatTime(row.effectiveDeadlineAt) : '不限' }}<em v-if="row.deadlineOverrideAt" class="deadline-override-badge">个人调整</em><em v-if="row.lateSubmissionUntil || row.personalLateHours === 0 || row.lateSubmissionAllowed" class="deadline-override-badge">{{ row.personalLateHours === 0 ? '个人已关闭晚交' : row.lateSubmissionUntil ? '晚交至 ' + formatTime(row.lateSubmissionUntil) : '已开放晚交' }}</em></small></div>
            <div class="submission-row-actions"><button :disabled="busy" v-show="!archived && !row.former" @click="editLateSubmission(row)">设置晚交</button><button v-show="!archived && !row.former" @click="editStudentDeadline(row)">调整截止</button><button v-if="row.latest" class="review-note-button" v-show="!archived && !row.former" @click="editSubmissionNote(row.latest)">{{ row.latest.adminNote ? '改评语' : '写评语' }}</button><button v-if="row.latest" class="private-note-button" v-show="!archived && !row.former" @click="editPrivateNote(row.latest)">{{ row.latest.privateNote ? '改备注' : '写备注' }}</button><a v-if="row.latest" :href="scoped(`/lab-api/course/submissions/${row.latest.id}/download`)">下载</a><button v-if="row.latest && platformAdmin && !archived" class="danger-text" @click="removeSubmission(row.latest)">删除</button><button @click="toggleSubmissionPreview(row)">{{ expandedStudentId === row.id ? '收起' : '详情' }}</button></div>
          </div>
          <div v-if="expandedStudentId === row.id" class="submission-preview">
            <template v-if="row.latest"><p v-if="row.latest.note" class="submission-note-detail"><strong>学生提交备注</strong>{{ row.latest.note }}</p><div class="submission-review-summary" :class="{ empty: !row.latest.adminNote }"><div><strong>教师评语 · 学生可见</strong><p>{{ row.latest.adminNote || '尚未填写评语。' }}</p><small v-if="row.latest.adminNoteAt">更新于 {{ formatTime(row.latest.adminNoteAt) }}</small></div><button class="button secondary compact" v-show="!archived && !row.former" @click="editSubmissionNote(row.latest)">{{ row.latest.adminNote ? '修改评语' : '填写评语' }}</button></div><div class="submission-private-summary" :class="{ empty: !row.latest.privateNote }"><div><strong>教师私有备注 · 仅教学人员可见</strong><p>{{ row.latest.privateNote || '尚未填写私有备注。' }}</p><small v-if="row.latest.privateNoteAt">更新于 {{ formatTime(row.latest.privateNoteAt) }}</small></div><button class="button secondary compact" v-show="!archived && !row.former" @click="editPrivateNote(row.latest)">{{ row.latest.privateNote ? '修改备注' : '填写备注' }}</button></div><div class="preview-heading"><strong>最新提交内容</strong><span>{{ previewLoading ? '正在读取…' : `${previewFiles.length} 项` }}</span></div><div v-if="!previewLoading" class="preview-file-list"><div v-for="file in previewFiles" :key="file.path"><code>{{ file.path }}</code><span>{{ formatBytes(file.size) }}</span></div><p v-if="!previewFiles.length">快照中没有可预览的普通文件</p></div><p v-if="previewTruncated" class="preview-warning">文件较多，此处只显示前 2,000 项；下载快照可查看全部。</p><details v-if="row.history.length > 1"><summary>历史提交（{{ row.history.length - 1 }}）</summary><div v-for="item in row.history.slice(1)" :key="item.id" class="submission-history-review"><a :href="scoped(`/lab-api/course/submissions/${item.id}/download`)">v{{ item.version }} · {{ item.fileCount }} 个文件 · {{ formatBytes(item.size) }} · {{ formatTime(item.createdAt) }}<small v-if="item.note">学生备注：{{ item.note }}</small><small v-if="item.adminNote">教师评语：{{ item.adminNote }}</small><small v-if="item.privateNote" class="private-note-text">私有备注：{{ item.privateNote }}</small></a><span><button v-show="!archived && !row.former" @click="editSubmissionNote(item)">{{ item.adminNote ? '改评语' : '写评语' }}</button><button class="private-note-button" v-show="!archived && !row.former" @click="editPrivateNote(item)">{{ item.privateNote ? '改备注' : '写备注' }}</button></span></div></details></template>
            <p v-else>该学生没有主动提交记录。统一汇总下载时会尝试读取约定作业路径，并在 CSV 中标记结果。</p>
            <div v-if="row.extensionRequests.length" class="admin-extension-history"><strong>延期记录</strong><article v-for="request in row.extensionRequests" :key="request.id"><span>申请追加 {{ request.requestedHours }} 小时 · {{ extensionStatus(request) }} · 申请截止 {{ formatTime(request.requestedDeadlineAt) }}<template v-if="request.approvedDeadlineAt"> · 批准截止 {{ formatTime(request.approvedDeadlineAt) }}</template></span><small>{{ request.reason }}<template v-if="request.responseNote"> · 老师说明：{{ request.responseNote }}</template></small></article></div>
          </div>
        </template>
        <p v-if="!pagedSubmissionRows.length" class="course-empty">没有符合筛选条件的学生。</p>
      </div>
      <div class="submission-pagination"><span>共 {{ submissionRows.length }} 人 · 第 {{ submissionPage }}/{{ submissionPages }} 页</span><div><button :disabled="submissionPage <= 1" @click="submissionPage -= 1">上一页</button><button :disabled="submissionPage >= submissionPages" @click="submissionPage += 1">下一页</button></div></div>
    </section>
  </div>

  <div v-if="relayExport && ['queued', 'running', 'done'].includes(relayExport.status)" class="export-progress-toast">
    <template v-if="relayExport.status === 'done'">
      <strong>作业与对话记录 ZIP 已生成</strong>
      <small v-if="relayExport.details">复用 {{ relayExport.details.reusedStudents || 0 }} 人 · 更新 {{ relayExport.details.updatedStudents || 0 }} 人<template v-if="relayExport.details.wholeArchiveReused"> · 已核对，无变化，直接复用完整 ZIP</template></small>
      <small>文件保留至 {{ formatTime(relayExport.expiresAt) }}，下载中断后可重试。</small>
      <a class="button secondary compact" :href="scoped(relayExport.downloadUrl)">重新下载 ZIP</a>
      <button class="button secondary compact" @click="dismissRelayExport">关闭</button>
    </template>
    <template v-else>
      <strong>正在生成作业与对话记录 ZIP</strong>
      <span>{{ relayExport.status === 'queued' ? '任务排队中' : `已用时 ${exportDuration(relayExport.progress?.elapsedSeconds)}` }}</span>
      <div v-if="relayExport.progress?.tasks?.collecting" class="export-stage">
        <span>作业：{{ relayExport.progress.tasks.collecting.completed || 0 }}/{{ relayExport.progress.tasks.collecting.total || 0 }} 人</span>
        <small>提交快照 {{ relayExport.progress.tasks.collecting.submitted || 0 }} · 工作区回收 {{ relayExport.progress.tasks.collecting.fallback || 0 }} · 未找到 {{ relayExport.progress.tasks.collecting.missing || 0 }}</small>
        <small v-if="relayExport.progress.tasks.collecting.activeStudents?.length">{{ relayExport.progress.tasks.collecting.activeStudents.join('、') }}</small>
      </div>
      <div v-if="relayExport.progress?.tasks?.auditing" class="export-stage">
        <span>对话：{{ auditStage(relayExport.progress.tasks.auditing) }}</span>
        <small v-if="relayExport.progress.tasks.auditing.stage === 'inventory'">已扫描 {{ relayExport.progress.tasks.auditing.scanned || 0 }} 条 · 目录 {{ relayExport.progress.tasks.auditing.directories || 0 }}/{{ relayExport.progress.tasks.auditing.directoryTotal || 0 }}</small>
        <small v-else>已核对 {{ relayExport.progress.tasks.auditing.completed || 0 }}/{{ relayExport.progress.tasks.auditing.total || 0 }} 条 · 复用 {{ relayExport.progress.tasks.auditing.cached || 0 }} · 新整理 {{ relayExport.progress.tasks.auditing.processed || 0 }}</small>
        <small v-if="relayExport.progress.tasks.auditing.currentStudent">当前学生：{{ relayExport.progress.tasks.auditing.currentStudent }}</small>
        <small v-if="relayExport.progress.tasks.auditing.stage === 'copying'">已传输 {{ formatBytes(relayExport.progress.tasks.auditing.transferredBytes || 0) }}</small>
        <small v-if="relayExport.progress.tasks.auditing.readBytes">已读取 {{ formatBytes(relayExport.progress.tasks.auditing.readBytes) }} · 已输出 {{ formatBytes(relayExport.progress.tasks.auditing.writtenBytes || 0) }}</small>
      </div>
      <div v-if="relayExport.progress?.tasks?.packing" class="export-stage">
        <span>{{ relayExport.progress.tasks.packing.stage === 'assembling' ? '合并 ZIP' : '压缩变化内容' }}：{{ relayExport.progress.tasks.packing.completed || 0 }}/{{ relayExport.progress.tasks.packing.total || 0 }} 个文件</span>
        <small v-if="relayExport.progress.tasks.packing.studentsTotal != null">复用 {{ relayExport.progress.tasks.packing.reusedStudents || 0 }} 人 · 更新 {{ relayExport.progress.tasks.packing.updatedStudents || 0 }}/{{ relayExport.progress.tasks.packing.studentsTotal }} 人</small>
        <small>{{ formatBytes(relayExport.progress.tasks.packing.inputBytes || 0) }}/{{ formatBytes(relayExport.progress.tasks.packing.totalBytes || 0) }}</small>
        <progress :value="relayExport.progress.tasks.packing.inputBytes || 0" :max="relayExport.progress.tasks.packing.totalBytes || 1"></progress>
        <small class="export-current-file">{{ relayExport.progress.tasks.packing.currentFile }}</small>
      </div>
      <small v-if="relayExport.reconnecting">连接暂时中断，正在自动重试；后台导出会继续。</small>
      <small v-else-if="relayExport.status === 'running' && relayExport.progress?.idleSeconds >= 15">状态连接正常，已有 {{ relayExport.progress.idleSeconds }} 秒未收到新的处理进度。</small>
    </template>
  </div>

  <div v-if="extensionEditor" class="modal-backdrop deadline-editor-backdrop" @mousedown.self="!busy && (extensionEditor = null)">
    <form class="modal-card deadline-editor-modal" @submit.prevent="approveCustomExtension">
      <button type="button" class="modal-close" :disabled="busy" @click="extensionEditor = null">×</button>
      <p class="overline">DEADLINE EXTENSION</p><h2>自定义延期时间并批准</h2>
      <p class="muted">{{ extensionEditor.displayName }}（@{{ extensionEditor.username }}）· {{ submissionsLesson.title }}</p>
      <p class="muted">申请前截止：{{ formatTime(extensionEditor.baseDeadlineAt) }}<br>学生申请截止：{{ formatTime(extensionEditor.requestedDeadlineAt) }}</p>
      <label><span>批准的截止时间（本地时间）</span><input v-model="extensionEditor.deadlineLocal" type="datetime-local" :disabled="busy" required></label>
      <label><span>审批说明（选填，最多 500 字）</span><textarea v-model="extensionEditor.responseNote" rows="3" maxlength="500" :disabled="busy"></textarea></label>
      <p class="deadline-editor-hint">批准后按此截止时间延长学生的提交期限；已有更晚的个人截止时间仍然有效。</p>
      <div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="extensionEditor = null">取消</button><button class="button primary" :disabled="busy">批准</button></div>
    </form>
  </div>

  <div v-if="lateEditor" class="modal-backdrop deadline-editor-backdrop">
    <form class="modal-card" role="dialog" aria-modal="true" aria-label="设置晚交" @submit.prevent="saveLateSubmission">
      <h2>设置晚交</h2><p>{{ lateEditor.name }} · {{ submissionsLesson.title }}</p>
      <label><span>学生晚交规则</span><select v-model="lateEditor.mode"><option value="open">开放</option><option value="closed">关闭</option><option value="inherit">恢复作业规则</option></select></label>
      <label v-if="lateEditor.mode === 'open'"><span>开放时长（小时）</span><input v-model.number="lateEditor.hours" type="number" min="1" max="8760" required></label>
      <p v-if="lateEditor.mode === 'open'" class="muted">已截止的作业从保存时开始计时，其余从学生的有效截止时间开始。</p>
      <div class="modal-actions"><button type="button" class="button secondary" :disabled="busy" @click="lateEditor = null">取消</button><button class="button primary" :disabled="busy">保存晚交设置</button></div>
    </form>
  </div>
  <div v-if="deadlineEditor" class="modal-backdrop deadline-editor-backdrop" @mousedown.self="deadlineEditor = null">
    <form class="modal-card deadline-editor-modal" @submit.prevent="saveStudentDeadline">
      <button type="button" class="modal-close" @click="deadlineEditor = null">×</button>
      <p class="overline">PERSONAL DEADLINE</p><h2>调整个人截止时间</h2>
      <p class="muted">{{ deadlineEditor.displayName }}（@{{ deadlineEditor.username }}）· {{ submissionsLesson.title }}</p>
      <label><span>个人截止时间</span><input v-model="deadlineEditor.deadlineLocal" type="datetime-local" required></label>
      <p class="deadline-editor-hint">保存后，系统会立即按有效截止时间重新计算该学生所有提交版本的晚交状态。已批准且更晚的延期仍然有效。</p>
      <div class="modal-actions"><button v-if="deadlineEditor.deadlineOverrideAt" type="button" class="button secondary" :disabled="busy" @click="resetStudentDeadline">恢复课程截止</button><button type="button" class="button secondary" @click="deadlineEditor = null">取消</button><button class="button primary" :disabled="busy">保存并重算</button></div>
    </form>
  </div>

  <div v-if="reviewEditor" class="modal-backdrop review-editor-backdrop" @mousedown.self="reviewEditor = null">
    <form class="modal-card review-editor-modal" @submit.prevent="saveSubmissionNote">
      <button type="button" class="modal-close" @click="reviewEditor = null">×</button>
      <p class="overline">TEACHER REVIEW</p><h2>教师评语</h2>
      <p class="muted">{{ reviewEditor.displayName }}（@{{ reviewEditor.username }}）· 提交版本 v{{ reviewEditor.version }}</p>
      <label><span>评语（最多 1000 字，留空保存可清除）</span><textarea v-model="reviewEditor.adminNote" rows="8" maxlength="1000" placeholder="填写对本次提交的反馈、评分说明或需要改进的地方"></textarea></label>
      <p class="deadline-editor-hint">评语会显示给学生，并随作业汇总 ZIP 中的 CSV 一并导出。</p>
      <div class="modal-actions"><button type="button" class="button secondary" @click="reviewEditor = null">取消</button><button class="button primary" :disabled="busy">保存评语</button></div>
    </form>
  </div>

  <div v-if="privateNoteEditor" class="modal-backdrop private-note-editor-backdrop" @mousedown.self="privateNoteEditor = null">
    <form class="modal-card review-editor-modal" @submit.prevent="savePrivateNote">
      <button type="button" class="modal-close" @click="privateNoteEditor = null">×</button>
      <p class="overline">PRIVATE NOTE</p><h2>教师私有备注</h2>
      <p class="muted">{{ privateNoteEditor.displayName }}（@{{ privateNoteEditor.username }}）· 提交版本 v{{ privateNoteEditor.version }}</p>
      <label><span>私有备注（最多 1000 字，留空保存可清除）</span><textarea v-model="privateNoteEditor.privateNote" rows="8" maxlength="1000" placeholder="仅供教师记录，不会展示给学生"></textarea></label>
      <p class="private-note-warning">仅管理员和本班任课教师可在提交详情及导出的汇总 CSV 中查看此备注。</p>
      <div class="modal-actions"><button type="button" class="button secondary" @click="privateNoteEditor = null">取消</button><button class="button primary" :disabled="busy">保存备注</button></div>
    </form>
  </div>
</template>

<style scoped>
.course-name-card, .late-bulk-actions { flex-wrap: wrap; }
.late-bulk-actions, .late-student-select { display: flex; align-items: center; gap: 10px; }
.late-bulk-actions { margin: 12px 0; }
.late-bulk-actions label { display: inline-flex; align-items: center; gap: 6px; }
.late-bulk-actions input, .late-student-select input { width: auto; }
.course-assignment-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 540px), 1fr)); align-items: start; gap: var(--page-gap); }
.course-assignment-columns > * { min-width: 0; }
.course-assignment-columns > .team-assignments { margin: 0; }
.individual-assignments { overflow-wrap: anywhere; }
.individual-assignments .course-name-card label { min-width: 0; }
.individual-assignments .admin-lesson-card:last-child { margin-bottom: 0; }
.individual-assignments .admin-lesson-card > header { flex-wrap: wrap; }
.individual-assignments .material-manager { min-width: 0; }
.individual-assignments .material-row { flex-wrap: wrap; }
.individual-assignments .material-row > div { min-width: 0; }
</style>
