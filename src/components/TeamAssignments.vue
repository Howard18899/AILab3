<script setup>
import { inject } from 'vue'
import { scoped } from '../api.js'
const archived=inject('archived'),demo=inject('demo')
import { onMounted, ref, watch } from 'vue'
import { api, formatTime } from '../api.js'

const props = defineProps({ admin: Boolean, team: Object, captain: Boolean })
const emit = defineEmits(['notify', 'loaded'])
const assignments = ref([])
const teams = ref([])
const busy = ref(false)
const error = ref('')
const editing = ref(null)
const distribution = ref({})
const notes = ref({})
const confirmation = ref(null)
const review = ref(null)
const deadlineEditor = ref(null)
const expandedHistory = ref({})
const expandedTargets = ref({})
const base = () => props.admin ? '/lab-api/admin/team-assignments' : `/lab-api/teams/${props.team.id}/assignments`
const localDate = stamp => stamp ? new Date(stamp - new Date(stamp).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
async function load() {
  try {
    const result = await api(base())
    assignments.value = result.assignments
    teams.value = result.teams || []
    emit('loaded', assignments.value.length)
  } catch (failure) { error.value = failure.message }
}
async function action(task) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await task() }
  catch (failure) { error.value = failure.message }
  finally { busy.value = false }
}
function edit(row) {
  editing.value = row ? { ...row, published: Boolean(row.published), deadline: localDate(row.deadline_at), teamIds: row.targets.map(item => item.team_id), allTeams: Boolean(row.all_teams) }
    : { title: '', instructions: '', published: false, deadline: '', teamIds: [], allTeams: true }
}
function save() {
  action(async () => {
    const row = editing.value
    await api(`${base()}${row.id ? `/${row.id}` : ''}`, { method: row.id ? 'PATCH' : 'POST', body: { ...row, deadlineAt: row.deadline ? new Date(row.deadline).getTime() : null } })
    editing.value = null
    await load()
    emit('notify', '小组作业已保存')
  })
}
function upload(row, event) {
  const files = [...event.target.files]
  event.target.value = ''
  action(async () => {
    for (const file of files) {
      const response = await fetch(scoped(`${base()}/${row.id}/materials`), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file })
      if (!response.ok) throw new Error((await response.json()).error || '附件上传失败')
    }
    await load()
    emit('notify', '附件已保存；同名附件会生成新版本，请重新发放更新')
  })
}
function removeMaterial(row, file) {
  if (!window.confirm(`删除附件 ${file.filename} 及历史版本？学生工作区中已经发放的副本会保留。`)) return
  action(async () => { await api(`${base()}/${row.id}/materials/${file.id}`, { method: 'DELETE' }); await load() })
}
function distribute(row, retry = false) {
  action(async () => {
    const userIds = retry ? distribution.value[row.id].filter(item => !item.ok).map(item => item.id) : undefined
    const result = await api(`${base()}/${row.id}/distribute`, { method: 'POST', body: { userIds } })
    distribution.value[row.id] = retry ? distribution.value[row.id].map(item => result.results.find(next => next.id === item.id) || item) : result.results
  })
}
function copy(row) {
  action(async () => {
    const result = await api(`${base()}/${row.id}/copy-materials`, { method: 'POST', body: {} })
    emit('notify', `资料已保存到 /workspace/${result.path}`)
  })
}
async function finishSubmission(row, result, confirmed) {
  await api(`${base()}/${row.id}/submit`, { method: 'POST', body: { token: result.token, confirmed, note: notes.value[row.id] || '' } })
  confirmation.value = null
  await load()
  emit('notify', `已提交团队版本 ${result.commit.slice(0, 8)}`)
}
function submit(row) {
  action(async () => {
    confirmation.value = null
    const result = await api(`${base()}/${row.id}/preflight`, { method: 'POST', body: {} })
    if (result.warnings.length) confirmation.value = { row, ...result }
    else await finishSubmission(row, result, false)
  })
}
function confirmSubmit() {
  action(async () => {
    const result = confirmation.value
    // A stale response must require a new preflight, never silently switch commits.
    confirmation.value = null
    await finishSubmission(result.row, result, true)
  })
}
function editDeadline(row, target) {
  deadlineEditor.value = { assignmentId: row.id, teamId: target.team_id, name: target.name, deadline: localDate(target.deadline_at), lateAllowed: Boolean(target.late_allowed) }
}
function saveDeadline() {
  action(async () => {
    const item = deadlineEditor.value
    await api(`${base()}/${item.assignmentId}/teams/${item.teamId}`, { method: 'PUT', body: { deadlineAt: item.deadline ? new Date(item.deadline).getTime() : null, lateAllowed: item.lateAllowed } })
    deadlineEditor.value = null
    await load()
  })
}
function saveReview() {
  action(async () => {
    const item = review.value
    await api(`${base()}/${item.assignment_id}/submissions/${item.id}`, { method: 'PATCH', body: { adminNote: item.admin_note } })
    review.value = null
    await load()
  })
}
onMounted(load)
watch(() => props.team?.id, () => { confirmation.value = null; assignments.value = []; load() })
</script>

<template>
  <section class="team-card team-assignments" :class="{ 'student-team-assignments': !admin }" aria-label="小组作业">
    <div class="team-heading"><div><h2>小组作业</h2><p>{{ admin ? '按本班队伍发布资料，收取队长提交的共享版本。' : '队长统一提交共享版本，全队可查看记录与评语。' }}</p></div><div class="team-actions"><button v-if="admin" class="button primary compact" :disabled="busy" @click="edit()">新建小组作业</button><button class="button secondary compact" :disabled="busy" @click="action(load)">刷新</button></div></div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="demo" class="muted">本地演示使用团队共享文件，队长可提交当前快照。</p>
    <p v-else-if="admin" class="muted">资料目录：<code>/workspace/course/group-work/materials/&lt;作业ID&gt;</code> · 协作目录：<code>/workspace/course/group-work/homework</code></p>
    <p v-if="!assignments.length">暂无{{ admin ? '' : '已发布的' }}小组作业。</p>
    <form v-if="editing" class="team-form assignment-editor" @submit.prevent="save">
      <h3>{{ editing.id ? '编辑小组作业' : '新建小组作业' }}</h3>
      <label>标题<input v-model.trim="editing.title" required maxlength="120"></label>
      <label>作业要求<textarea v-model="editing.instructions" rows="5" maxlength="10000"></textarea></label>
      <label>统一截止时间（留空不限）<input v-model="editing.deadline" type="datetime-local"></label>
      <label class="team-checkbox"><input v-model="editing.allTeams" type="checkbox">选择当前全部未归档队伍</label>
      <div v-if="!editing.allTeams" class="team-list"><label v-for="item in teams" :key="item.id" class="team-checkbox"><input v-model="editing.teamIds" :disabled="Boolean(item.archived)" type="checkbox" :value="item.id">{{ item.name }}{{ item.archived ? '（已归档）' : '' }}</label></div>
      <label class="team-checkbox"><input v-model="editing.published" type="checkbox">发布给目标队伍（保存后可上传附件并发放到工作区）</label>
      <div class="team-actions"><button class="button primary" :disabled="busy">保存</button><button type="button" class="button secondary" @click="editing = null">取消</button></div>
    </form>
    <article v-for="row in assignments" :key="row.id" class="assignment-card">
      <div class="team-heading"><h3>{{ row.title }} <small v-if="admin">{{ row.published ? '已发布' : '草稿' }}</small></h3><button v-if="admin" class="text-button" :disabled="busy" @click="edit(row)">编辑</button><span v-else class="assignment-status" :class="{ submitted: row.submissions.length }">{{ row.submissions.length ? `已提交 · v${row.submissions[0].version}` : '待提交' }}</span></div>
      <p class="assignment-deadline">截止：{{ row.deadline_at ? formatTime(row.deadline_at) : '不限' }}<span v-if="row.late_allowed"> · 已开放晚交</span></p>
      <component :is="admin ? 'div' : 'details'" class="assignment-requirements">
      <summary v-if="!admin">作业要求与资料<span v-if="row.materials.length"> · {{ row.materials.length }} 个附件</span></summary>
      <p class="team-prose">{{ row.instructions || '请按老师要求完成团队项目。' }}</p>
      <p v-if="!demo"><code>/workspace/course/group-work/materials/{{ row.id }}</code></p>
      <div v-for="file in row.materials" :key="file.id" class="team-file-row"><a :href="scoped(`${base()}/${row.id}/materials/${file.id}/download`)">{{ file.filename }}</a><button v-if="admin" class="text-button" :disabled="busy" @click="removeMaterial(row, file)">删除</button></div>
      <button v-if="!admin" class="button secondary compact" :disabled="busy" @click="copy(row)">覆盖保存最新资料到工作区</button>
      </component>
      <div class="team-actions" v-if="admin">
        <label class="button secondary compact">上传附件<input type="file" multiple :disabled="busy" @change="upload(row, $event)"></label>
        <button class="button primary compact" :disabled="busy || !row.published" @click="distribute(row)">发放给队员</button>
        <a class="button secondary compact" :href="scoped(`${base()}/${row.id}/download`)">下载各队最新提交 ZIP</a>
      </div>
      <div v-if="distribution[row.id]" class="assignment-results" aria-live="polite"><p v-for="item in distribution[row.id]" :key="item.id">{{ item.name }}：{{ item.ok ? '已发放' : item.error }}</p><button v-if="distribution[row.id].some(item => !item.ok)" class="button secondary compact" :disabled="busy" @click="distribute(row, true)">重试失败成员</button><p v-if="!distribution[row.id].length">没有可发放的当前成员。</p></div>
      <template v-if="!admin">
        <div v-if="captain" class="assignment-submit"><label>提交备注<input v-model="notes[row.id]" maxlength="500" placeholder="选填，最多 500 字"></label><button class="button primary" :disabled="busy" @click="submit(row)">提交团队作业</button></div>
        <p v-else class="muted">由队长提交；全队均可查看提交记录与评语。</p>
        <p v-if="!row.submissions.length">本队尚未提交。</p>
        <div v-for="item in row.submissions.slice(0, expandedHistory[row.id] ? undefined : 1)" :key="item.id" class="team-history"><a :href="scoped(`${base()}/${row.id}/submissions/${item.id}/download`)">v{{ item.version }} · {{ item.commit_sha.slice(0, 8) }} · 下载快照</a><span>{{ item.submitter_name }} · {{ formatTime(item.created_at) }}{{ item.late ? ' · 晚交' : '' }}</span><p v-if="item.note">提交备注：{{ item.note }}</p><p v-if="item.admin_note" class="team-prose">教师评语：{{ item.admin_note }}</p></div>
        <button v-if="row.submissions.length > 1" class="text-button assignment-history-toggle" :aria-expanded="Boolean(expandedHistory[row.id])" @click="expandedHistory[row.id] = !expandedHistory[row.id]">{{ expandedHistory[row.id] ? '收起历史提交' : `展开其余 ${row.submissions.length - 1} 次提交` }}</button>
      </template>
      <details v-else class="assignment-targets" aria-label="各队提交情况">
        <summary class="assignment-targets-heading"><strong>各队提交情况</strong><span>已提交 {{ row.targets.filter(target => target.submissions.length).length }} / {{ row.targets.length }} 队</span></summary>
        <div class="assignment-target-columns" aria-hidden="true"><span>队伍</span><span>截止时间</span><span>提交状态</span><span>操作</span></div>
        <div v-for="target in row.targets" :key="target.team_id" class="assignment-target">
          <div class="assignment-target-name"><strong>{{ target.name }}</strong><small v-if="target.archived">已归档</small></div>
          <div class="assignment-target-deadline"><span class="assignment-mobile-label">截止：</span>{{ target.deadline_at || row.deadline_at ? formatTime(target.deadline_at || row.deadline_at) : '不限' }}<small v-if="target.late_allowed">允许晚交</small></div>
          <div class="assignment-target-status">
            <span class="assignment-status" :class="{ submitted: target.submissions.length }">{{ target.submissions.length ? '已提交' : '未提交' }}</span>
            <button v-if="target.submissions.length" class="text-button assignment-target-toggle" :aria-expanded="Boolean(expandedTargets[`${row.id}-${target.team_id}`])" :aria-controls="`target-history-${row.id}-${target.team_id}`" @click="expandedTargets[`${row.id}-${target.team_id}`] = !expandedTargets[`${row.id}-${target.team_id}`]">
              <span>{{ target.submissions.length }} 次提交 · 最新 v{{ target.submissions[0].version }}</span><span aria-hidden="true">{{ expandedTargets[`${row.id}-${target.team_id}`] ? ' ▴' : ' ▾' }}</span>
            </button>
          </div>
          <button class="text-button assignment-target-settings" :disabled="busy" @click="editDeadline(row, target)">截止与晚交设置</button>
          <div v-if="target.submissions.length" v-show="expandedTargets[`${row.id}-${target.team_id}`]" :id="`target-history-${row.id}-${target.team_id}`" class="assignment-target-history">
            <div v-for="item in target.submissions" :key="item.id" class="team-history">
              <div class="assignment-submission-meta"><a :href="scoped(`${base()}/${row.id}/submissions/${item.id}/download`)">v{{ item.version }} · {{ item.commit_sha.slice(0, 8) }} · 下载</a><span>{{ item.submitter_name }} · {{ formatTime(item.created_at) }}{{ item.late ? ' · 晚交' : '' }}</span><button class="text-button" :disabled="busy" @click="review = { ...item }">{{ item.admin_note ? '修改评语' : '添加评语' }}</button></div>
              <p v-if="item.note">提交备注：{{ item.note }}</p><p v-if="item.admin_note" class="team-prose">教师评语：{{ item.admin_note }}</p>
            </div>
          </div>
        </div>
      </details>
    </article>
    <div v-if="confirmation" class="modal-backdrop"><section class="modal-card team-form" role="dialog" aria-modal="true" aria-labelledby="team-submit-title"><h2 id="team-submit-title">确认提交的团队版本</h2><p v-for="warning in confirmation.warnings" :key="warning">{{ warning }}</p><p>本次仅提交到 commit <strong>{{ confirmation.commit }}</strong></p><p>{{ confirmation.message }} · {{ formatTime(confirmation.time) }}</p><p>尚未分享的内容不会包含在本次作业中。</p><div class="team-actions"><button class="button secondary" :disabled="busy" @click="confirmation = null">返回同步</button><button class="button primary" :disabled="busy" @click="confirmSubmit">仍提交该版本</button></div></section></div>
    <div v-if="review" class="modal-backdrop"><form class="modal-card team-form" role="dialog" aria-modal="true" aria-label="教师评语" @submit.prevent="saveReview"><h2>教师评语 · v{{ review.version }}</h2><textarea v-model="review.admin_note" maxlength="5000" rows="5"></textarea><div class="team-actions"><button class="button primary" :disabled="busy">保存</button><button type="button" class="button secondary" @click="review = null">取消</button></div></form></div>
    <div v-if="deadlineEditor" class="modal-backdrop"><form class="modal-card team-form" role="dialog" aria-modal="true" aria-label="截止与晚交设置" @submit.prevent="saveDeadline"><h2>{{ deadlineEditor.name }}</h2><label>单队截止时间（留空沿用统一截止）<input v-model="deadlineEditor.deadline" type="datetime-local"></label><label class="team-checkbox"><input v-model="deadlineEditor.lateAllowed" type="checkbox">允许截止后晚交</label><div class="team-actions"><button class="button primary" :disabled="busy">保存</button><button type="button" class="button secondary" @click="deadlineEditor = null">取消</button></div></form></div>
  </section>
</template>

<style scoped>
.assignment-card { border-top: 1px solid var(--line); padding: 16px 0; }
.assignment-editor, .assignment-results { padding: 14px; background: #f6f4ee; border: 1px solid var(--line); border-radius: 4px; margin: 12px 0; }
.assignment-targets { container: assignment-targets / inline-size; margin-top: 16px; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
.assignment-targets > .assignment-targets-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 16px; padding: 10px 12px; background: #f6f4ee; font-size: 13px; list-style: none; }
.assignment-targets-heading::-webkit-details-marker { display: none; }
.assignment-targets-heading strong::before { content: '▸'; display: inline-block; margin-right: 8px; }
.assignment-targets[open] > .assignment-targets-heading strong::before { transform: rotate(90deg); }
.assignment-targets-heading:focus-visible { outline: 2px solid var(--orange); outline-offset: -2px; }
.assignment-targets-heading > span { color: var(--muted); font-size: 12px; }
.assignment-target-columns, .assignment-target { display: grid; grid-template-columns: minmax(100px, 1fr) minmax(140px, 1fr) minmax(190px, 1.2fr) 100px; align-items: center; gap: 8px 16px; padding: 9px 12px; border-top: 1px solid var(--line); }
.assignment-target-columns { color: var(--muted); font-size: 11px; background: #faf9f5; }
.assignment-target-columns > :last-child { text-align: right; }
.assignment-target { font-size: 13px; }
.assignment-target > div { min-width: 0; }
.assignment-target-name small, .assignment-target-deadline small { display: block; margin-top: 3px; font-size: 11px; color: var(--muted); }
.assignment-target-deadline { color: var(--muted); font-size: 12px; }
.assignment-target-status { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
.assignment-target .assignment-status { padding: 3px 6px; font-size: 11px; white-space: nowrap; }
.assignment-target-toggle, .assignment-target-settings { padding: 4px 0; font-size: 12px; text-align: left; }
.assignment-target-settings { justify-self: end; white-space: nowrap; }
.assignment-target-history { grid-column: 1 / -1; padding: 0 10px; background: #f6f4ee; border-radius: 3px; }
.assignment-target-history .team-history { padding: 9px 0; gap: 4px; }
.assignment-target-history .team-history:last-child { border-bottom: 0; }
.assignment-target-history p { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.assignment-submission-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 16px; }
.assignment-submission-meta span, .assignment-submission-meta button { font-size: 12px; }
.assignment-submission-meta button { margin-left: auto; padding: 4px 0; }
.assignment-mobile-label { display: none; }
@container assignment-targets (max-width: 640px) {
  .assignment-target-columns { display: none; }
  .assignment-target { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; }
  .assignment-target-name { grid-column: 1; grid-row: 1; }
  .assignment-target-status { grid-column: 1; grid-row: 2; }
  .assignment-target-deadline { grid-column: 1; grid-row: 3; }
  .assignment-target-settings { grid-column: 2; grid-row: 1; }
  .assignment-mobile-label { display: inline; }
  .assignment-target-deadline small { display: inline; margin-left: 8px; }
}
.assignment-submit { display: flex; align-items: end; gap: 12px; margin: 12px 0; flex-wrap: wrap; }
.assignment-submit label { flex: 1; min-width: min(200px, 100%); }
input[type=file] { display: block; max-width: 220px; margin-top: .5rem; }
.team-assignments code, .team-assignments strong { overflow-wrap: anywhere; }
.modal-card { max-height: 85vh; overflow: auto; }
.student-team-assignments .assignment-card { padding: 16px 0; }
.student-team-assignments .assignment-card:last-of-type { padding-bottom: 0; }
.student-team-assignments .assignment-card > .team-heading { margin-bottom: 6px; }
.student-team-assignments .assignment-deadline { margin: 6px 0 10px; font-size: 13px; color: #6c634d; }
.assignment-status { padding: 4px 8px; border-radius: 4px; background: #fbebd5; color: #865519; font-size: 12px; }
.assignment-status.submitted { background: #eaf0d8; color: #456327; }
.student-team-assignments .assignment-requirements { padding: 0 12px; background: #f1f0e8; border-radius: 5px; }
.student-team-assignments .assignment-requirements[open] { padding-bottom: 12px; }
.student-team-assignments .assignment-requirements > .button { margin-top: 10px; }
.student-team-assignments .assignment-submit { margin: 12px 0; gap: 12px; }
.student-team-assignments .assignment-submit label { margin: 0; }
.student-team-assignments .team-history p { margin: 4px 0; }
.assignment-history-toggle { margin-top: 12px; font-size: 12px; }
</style>
