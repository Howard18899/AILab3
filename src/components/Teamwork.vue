<script setup>
import { inject } from 'vue'
import LocalFiles from './LocalFiles.vue'
const demo=inject('demo'),platformAdmin=inject('admin'),archived=inject('archived')
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { api, formatTime } from '../api.js'
import TeamRepository from './TeamRepository.vue'
import TeamAssignments from './TeamAssignments.vue'
import TeamModelKey from './TeamModelKey.vue'

const props = defineProps({ user: Object, admin: Boolean })
const emit = defineEmits(['notify', 'revoked'])
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const teams = ref([])
const current = ref(null)
const students = ref([])
const requests = ref([])
const pending = ref([])
const editing = ref(false)
const form = ref({ name: '', description: '', projectName: '', projectDescription: '' })
const applyMessage = ref('')
const selectedStudent = ref('')
const repository = ref(null)
const remoteFile = ref(null)
const revision = ref('')
const selectedAccounts = ref([])
const search = ref('')
const teamSearch = ref('')
const teamFilter = ref('active')
const teamDialog = ref(null)
const teamForm = ref(null)
const studentTab = ref('repository')
const assignmentCount = ref(null)
const teamKeyEnabled = computed(() => current.value?.modelKey?.enabled === true)
const studentTabs = computed(() => [
  { id: 'repository', label: '协作开发' },
  { id: 'assignments', label: '小组作业' },
  ...(teamKeyEnabled.value ? [{ id: 'model-key', label: '团队 Key 与用量' }] : [])
])
watch(teamKeyEnabled, enabled => {
  if (!enabled && studentTab.value === 'model-key') studentTab.value = 'repository'
})
const activeTeams = computed(() => teams.value.filter(team => !team.archived))
const enabledAccounts = computed(() => students.value.filter(student => student.teamworkEnabled).length)
const memberCount = computed(() => activeTeams.value.reduce((total, team) => total + team.members.length, 0))
const visibleTeams = computed(() => {
  const query = teamSearch.value.trim().toLowerCase()
  return teams.value.filter(team => {
    if (teamFilter.value === 'active' && team.archived) return false
    if (teamFilter.value === 'archived' && !team.archived) return false
    return [team.name, team.projectName, ...team.members.flatMap(person => [person.displayName, person.username])]
      .join(' ').toLowerCase().includes(query)
  })
})
const repositoryLabel = { pending: '尚未准备', ready: '已准备', error: '准备失败' }
const captain = computed(() => current.value?.members.some(member => member.id === props.user.id && member.role === 'captain'))
const candidates = computed(() => students.value.filter(student => student.teamworkEnabled && !student.disabled && student.teamId !== current.value?.id))
const visibleStudents = computed(() => students.value.filter(student => `${student.displayName} ${student.username}`.toLowerCase().includes(search.value.toLowerCase())))
const requestLabel = { pending: '等待队长审核', approved: '已通过', rejected: '未通过', closed: '已结束', withdrawn: '已撤回' }

async function refresh() {
  try {
    if (props.admin) {
      const result = await api('/lab-api/admin/teams')
      teams.value = result.teams
      students.value = result.students
      requests.value = result.requests
      if (current.value) {
        current.value = teams.value.find(team => team.id === current.value.id) || null
        if (!current.value) closeTeam()
      }
    } else {
      const [result, list] = await Promise.all([api('/lab-api/teamwork'), api('/lab-api/teams')])
      current.value = result.team
      requests.value = result.requests
      pending.value = result.pending
      teams.value = list.teams
    }
  } catch (failure) {
    error.value = failure.message
    if (failure.code === 'TEAMWORK_DISABLED') emit('revoked')
  } finally { loading.value = false }
}
async function mutate(url, body = {}, method = 'POST', success = '已保存') {
  busy.value = true
  error.value = ''
  try {
    await api(url, { method, body })
    editing.value = false
    selectedStudent.value = ''
    await refresh()
    emit('notify', success)
  } catch (failure) {
    error.value = failure.message
    if (failure.code === 'TEAMWORK_DISABLED') emit('revoked')
  } finally { busy.value = false }
}
async function edit(team = null) {
  form.value = team ? { ...team } : { name: '', description: '', projectName: '', projectDescription: '' }
  editing.value = true
  await nextTick()
  teamForm.value?.scrollIntoView({ block: 'nearest' })
  teamForm.value?.querySelector('input')?.focus({ preventScroll: true })
}
function save() {
  mutate(form.value.id ? `${props.admin ? '/lab-api/admin' : '/lab-api'}/teams/${form.value.id}` : '/lab-api/teams', form.value, form.value.id ? 'PATCH' : 'POST')
}
function teamAction(action, body = {}, method = 'POST') {
  return mutate(`${props.admin ? '/lab-api/admin' : '/lab-api'}/teams/${current.value.id}/${action}`, body, method)
}
function remove(person) {
  if (!window.confirm(`将 ${person.displayName} 移出团队？文件和历史会保留。${props.admin && person.role === 'captain' ? '队长将自动转交给最早加入的剩余成员。' : ''}`)) return
  teamAction(`members/${person.id}`, {}, 'DELETE')
}
function transfer(person) {
  if (window.confirm(`将队长转让给 ${person.displayName}？`)) teamAction('captain', { userId: person.id })
}
function addStudent() {
  const student = students.value.find(person => person.id === Number(selectedStudent.value))
  if (student?.teamId && !window.confirm('这位学生已在其他团队，继续会移出原团队，旧文件仍会保留。确定调组？')) return
  teamAction('members', { userId: Number(selectedStudent.value) })
}
function leave() {
  if (window.confirm('退出团队？本地文件和团队历史会保留，最后一位成员退出后团队将归档。')) teamAction('leave')
}
function archive() {
  if (window.confirm('归档团队并解除成员关系？远端仓库将保留为只读，成员可以加入其他团队。')) teamAction('archive')
}
async function chooseTeam(team) {
  current.value = team
  repository.value = null
  remoteFile.value = null
  editing.value = false
  revision.value = ''
  selectedStudent.value = ''
  error.value = ''
  await nextTick()
  teamDialog.value.showModal()
}
function closeTeam() {
  if (busy.value) return
  teamDialog.value?.close()
}
function resetTeam() {
  if (!props.admin) return
  current.value = null
  editing.value = false
  error.value = ''
}
function handleDialogKeydown(event) {
  if (!props.admin || event.key !== 'Tab') return
  const controls = [...teamDialog.value.querySelectorAll('button, input, textarea, select, a[href], summary, [tabindex]')]
    .filter(element => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length)
  const first = controls[0]
  const last = controls.at(-1)
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first?.focus()
  }
}
function changeStudentTab(event, index) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
  if (!keys.includes(event.key)) return
  event.preventDefault()
  const tabs = studentTabs.value
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
  studentTab.value = tabs[next].id
  document.getElementById(`team-tab-${studentTab.value}`)?.focus()
}
async function browseRemote(path = '') {
  busy.value = true
  error.value = ''
  try {
    const query = new URLSearchParams({ revision: revision.value || 'main', ...(path ? { path } : {}) })
    const result = await api(`/lab-api/admin/teams/${current.value.id}/repository?${query}`)
    if (path) remoteFile.value = result.file
    else { repository.value = result; remoteFile.value = null }
  } catch (failure) { error.value = failure.message }
  finally { busy.value = false }
}
onMounted(refresh)
</script>

<template>
  <main class="dashboard teamwork-dashboard" :class="{ 'team-admin-dashboard': admin, 'team-student-dashboard': !admin }">
    <header class="hero-row"><div><p class="overline">TEAMWORK · {{ admin ? '教学管理' : '团队协作' }}</p><h1>{{ admin ? '团队管理' : current?.name || '团队协作' }}</h1><p v-if="!admin && current">{{ current.members.length }} 名成员 · {{ captain ? '你是队长' : '你是团队成员' }}<span v-if="current.projectName && current.projectName !== current.name"> · {{ current.projectName }}</span></p><p v-else>{{ admin ? '查看分组、管理成员与团队成果。' : '找到队友，一起完成项目。你的修改由你决定何时分享。' }}</p></div><button class="button secondary compact" :disabled="busy" @click="refresh">刷新</button></header>
    <p v-if="loading">正在读取团队…</p><p v-if="error && (!admin || !current)" class="form-error" role="alert">{{ error }}</p>
    <div v-if="!admin && current" class="student-team-roster" aria-label="团队成员概览"><span v-for="person in current.members" :key="person.id" :class="{ 'is-captain': person.role === 'captain' }">{{ person.displayName }}<small v-if="person.role === 'captain'">队长</small><small v-if="person.id === user.id">我</small></span></div>
    <details v-if="platformAdmin && !archived" class="team-card team-access-settings">
      <summary><strong>团队功能开放设置</strong><span>{{ enabledAccounts ? `已开放 ${enabledAccounts} 人` : '所有账号均未开放' }}</span></summary>
      <p>关闭后保留成员与文件，学生无法继续访问团队功能。默认所有账号关闭。</p>
      <input v-model="search" aria-label="搜索学生" placeholder="搜索学生姓名或账号">
      <div class="team-account-list"><label v-for="student in visibleStudents" :key="student.id" class="team-checkbox"><input v-model="selectedAccounts" type="checkbox" :value="student.id"><span>{{ student.displayName }} @{{ student.username }}</span><strong>{{ student.teamworkEnabled ? '已开放' : '未开放' }}</strong></label></div>
      <div class="team-actions"><span>已选 {{ selectedAccounts.length }} 人</span><button class="button primary" :disabled="busy || !selectedAccounts.length" @click="mutate('/lab-api/admin/teamwork/accounts', { userIds: selectedAccounts, enabled: true }, 'PATCH', '已开放团队协作')">开放给选中账号</button><button class="button secondary" :disabled="busy || !selectedAccounts.length" @click="mutate('/lab-api/admin/teamwork/accounts', { userIds: selectedAccounts, enabled: false }, 'PATCH', '已关闭团队协作')">关闭选中账号</button></div>
    </details>
    <section v-if="admin" class="team-card team-directory" aria-label="团队列表">
      <div class="team-directory-toolbar">
        <div><h2>本班团队</h2><p>{{ activeTeams.length }} 个进行中团队 · {{ memberCount }} 名成员<span v-if="teams.length > activeTeams.length"> · {{ teams.length - activeTeams.length }} 个已归档</span></p></div>
        <div class="team-directory-filters">
          <input v-model="teamSearch" type="search" aria-label="搜索团队或成员" placeholder="搜索队名、项目或成员">
          <select v-model="teamFilter" aria-label="团队状态"><option value="active">进行中</option><option value="archived">已归档</option><option value="all">全部状态</option></select>
        </div>
      </div>
      <div class="team-directory-columns" aria-hidden="true"><span>团队 / 项目</span><span>团队成员</span><span>功能 / 仓库</span><span>操作</span></div>
      <div class="team-directory-rows">
        <article v-for="team in visibleTeams" :key="team.id" class="team-directory-row" :aria-label="team.name">
          <div class="team-directory-name">
            <h3>{{ team.name }}</h3>
            <p v-if="team.projectName && team.projectName !== team.name">{{ team.projectName }}</p>
            <span>{{ team.members.length }} 人<span v-if="team.archived"> · 已归档</span></span>
          </div>
          <div class="team-directory-members"><span v-for="person in team.members" :key="person.id" :class="{ 'is-captain': person.role === 'captain' }">{{ person.displayName }}<small v-if="person.role === 'captain'">队长</small></span></div>
          <div class="team-directory-status">
            <small v-if="!demo && team.modelKey">团队 Key · {{ team.modelKey.enabled ? '已启用' : '已禁用' }} · 周额度 {{ team.modelKey.weeklyQuota.toLocaleString('zh-CN') }}</small>
            <span>{{ team.archived ? '已归档 · 只读' : `已开放 ${team.members.filter(person => person.teamworkEnabled && !person.disabled).length}/${team.members.length} 人` }}</span>
            <small :class="{ 'team-repository-error': team.repositoryState === 'error' }">仓库{{ repositoryLabel[team.repositoryState] || '状态未知' }}</small>
            <template v-if="team.repositorySummary?.ready && team.repositorySummary.latest">
              <small class="team-repository-latest">最新提交：{{ team.repositorySummary.latest.author }} · {{ formatTime(Number(team.repositorySummary.latest.time) * 1000) }}</small>
              <small class="team-repository-commit" :title="team.repositorySummary.latest.message">{{ team.repositorySummary.latest.message }} · <code>{{ team.repositorySummary.latest.id.slice(0, 8) }}</code></small>
            </template>
            <small v-else-if="team.repositorySummary?.ready" class="team-repository-latest">暂无提交</small>
          </div>
          <button class="button secondary compact" :disabled="busy" aria-haspopup="dialog" :aria-label="`查看与管理 ${team.name}`" @click="chooseTeam(team)">查看与管理 <span aria-hidden="true">↗</span></button>
        </article>
      </div>
      <p v-if="!visibleTeams.length && !loading" class="team-directory-empty">{{ teams.length ? '没有匹配的团队，试试其他关键词或状态。' : '还没有团队。' }}</p>
      <p v-if="visibleTeams.length" class="team-directory-count">显示 {{ visibleTeams.length }} 个团队</p>
    </section>
    <section v-if="!admin && !current && !loading" class="team-card">
      <div class="team-heading"><h2>寻找你的团队</h2><button v-if="!archived" class="button primary" :disabled="busy" @click="edit()">创建团队</button></div>
      <label>向队长介绍一下自己（选填）<input v-model="applyMessage" maxlength="500" placeholder="例如：想负责网页设计，希望和大家一起学习"></label>
      <p v-if="!teams.length">还没有团队，可以由你来创建第一个。</p>
      <div class="team-list"><article v-for="team in teams" :key="team.id"><h3>{{ team.name }}</h3><p>{{ team.description || '尚未填写团队介绍' }}</p><p>{{ team.projectName || '项目待讨论' }} · {{ team.memberCount }} 人</p><button class="button secondary compact" :disabled="busy || requests.some(request => request.team_id === team.id && request.status === 'pending')" @click="mutate(`/lab-api/teams/${team.id}/requests`, { message: applyMessage }, 'POST', '申请已提交，请等待队长审核')">{{ requests.some(request => request.team_id === team.id && request.status === 'pending') ? '已申请，等待审核' : '申请加入' }}</button></article></div>
    </section>
    <component :is="admin ? 'dialog' : 'div'" ref="teamDialog" :class="{ 'team-management-dialog': admin }" :aria-labelledby="admin ? 'team-management-title' : undefined" @cancel.prevent="closeTeam" @close="resetTeam" @keydown="handleDialogKeydown">
      <header v-if="admin && current" class="team-management-header">
        <div><p>团队管理 · {{ current.members.length }} 人{{ current.archived ? ' · 已归档' : '' }}</p><h2 id="team-management-title">{{ current.name }}</h2></div>
        <button class="button secondary compact" :disabled="busy" autofocus @click="closeTeam">关闭</button>
      </header>
      <div :class="{ 'team-management-body': admin }">
      <p v-if="admin && current && error" class="form-error" role="alert">{{ error }}</p>
    <form v-if="editing" ref="teamForm" class="team-card team-form" @submit.prevent="save"><h2>{{ form.id ? '编辑团队信息' : '创建团队' }}</h2><label>团队名称<input v-model="form.name" required maxlength="80"></label><label>团队介绍<textarea v-model="form.description" maxlength="2000" rows="3"></textarea></label><label>项目名称<input v-model="form.projectName" maxlength="120"></label><label>项目说明<textarea v-model="form.projectDescription" maxlength="4000" rows="4"></textarea></label><div class="team-actions"><button class="button primary" :disabled="busy">保存</button><button type="button" class="button secondary" :disabled="busy" @click="editing = false">取消</button></div></form>
    <component :is="admin ? 'section' : 'details'" v-if="current" class="team-card" :class="{ 'student-team-details': !admin }">
      <summary v-if="!admin">{{ captain ? '团队信息与成员管理' : '团队信息与成员' }}<span>介绍、成员与团队设置</span></summary>
      <div class="team-heading"><div><h2>团队信息</h2><span v-if="current.archived">已归档 · 仓库只读</span></div><div v-if="!current.archived" class="team-actions"><button class="button secondary compact" :disabled="busy" @click="edit(current)">编辑团队信息</button><button v-if="admin" class="button secondary compact" :disabled="busy" @click="archive">归档团队</button><button v-else class="button secondary compact" :disabled="busy" @click="leave">退出团队</button></div></div>
      <p v-if="current.description" class="team-prose">{{ current.description }}</p><h3 v-if="current.projectName && current.projectName !== current.name">{{ current.projectName }}</h3><p v-if="current.projectDescription" class="team-prose">{{ current.projectDescription }}</p>
      <h3>团队成员</h3><div v-for="person in current.members" :key="person.id" class="team-file-row"><span>{{ person.displayName }} <small>@{{ person.username }}</small> · {{ person.role === 'captain' ? '队长' : '成员' }}<small v-if="admin && !person.teamworkEnabled">（团队权限关闭）</small></span><div v-if="(admin || captain) && !current.archived" class="team-actions"><button v-if="person.role !== 'captain'" class="text-button" :disabled="busy || !person.teamworkEnabled || !!person.disabled" @click="transfer(person)">设为队长</button><button v-if="admin || person.id !== user.id" class="text-button" :disabled="busy" @click="remove(person)">移出团队</button></div></div>
      <div v-if="admin && !current.archived" class="team-actions"><select v-model="selectedStudent" aria-label="选择加入团队的学生"><option value="">选择已开放的学生</option><option v-for="student in candidates" :key="student.id" :value="student.id">{{ student.displayName }} @{{ student.username }}{{ student.teamId ? '（从其他团队调入）' : '' }}</option></select><button class="button secondary" :disabled="busy || !selectedStudent" @click="addStudent">加入团队</button></div>
    </component>
    <section v-if="captain && !admin && pending.length" class="team-card student-team-pending"><h2>待审核的加入申请 · {{ pending.length }}</h2><article v-for="request in pending" :key="request.id" class="team-request"><p><strong>{{ request.displayName }}</strong> @{{ request.username }} · {{ request.message || '希望加入你的团队' }}</p><div class="team-actions"><button class="button primary compact" :disabled="busy" @click="mutate(`/lab-api/teams/requests/${request.id}/review`, { decision: 'approved' })">同意加入</button><button class="button secondary compact" :disabled="busy" @click="mutate(`/lab-api/teams/requests/${request.id}/review`, { decision: 'rejected' })">拒绝</button></div></article></section>
    <div v-if="current && !admin && !current.archived" :key="`workspace-${current.id}`" class="student-team-workspace">
      <div class="student-team-tabs" role="tablist" aria-label="团队工作区">
        <button v-for="(tab, index) in studentTabs" :id="`team-tab-${tab.id}`" :key="tab.id" type="button" role="tab" :aria-selected="studentTab === tab.id" :aria-controls="`team-panel-${tab.id}`" :tabindex="studentTab === tab.id ? 0 : -1" @click="studentTab = tab.id" @keydown="changeStudentTab($event, index)">{{ tab.label }}<span v-if="tab.id === 'assignments' && assignmentCount !== null">{{ assignmentCount }}</span></button>
      </div>
      <div v-show="studentTab === 'repository'" id="team-panel-repository" role="tabpanel" aria-labelledby="team-tab-repository" tabindex="0"><LocalFiles v-if="demo" :team="current.id" @notify="(...args)=>emit('notify',...args)" /><TeamRepository v-else @notify="(...args) => emit('notify', ...args)" @revoked="emit('revoked')" /></div>
      <div v-show="studentTab === 'assignments'" id="team-panel-assignments" role="tabpanel" aria-labelledby="team-tab-assignments" tabindex="0"><TeamAssignments :team="current" :captain="captain" @loaded="assignmentCount = $event" @notify="(...args) => emit('notify', ...args)" /></div>
      <div v-if="teamKeyEnabled && studentTab === 'model-key'" id="team-panel-model-key" role="tabpanel" aria-labelledby="team-tab-model-key" tabindex="0"><TeamModelKey :team="current" @enabled-change="current.modelKey.enabled = $event" @notify="(...args) => emit('notify', ...args)" /></div>
    </div>
    <TeamModelKey v-if="platformAdmin && current && !demo && !archived" :key="current.id" :team="current" admin @changed="refresh" @notify="(...args) => emit('notify', ...args)" />
    <LocalFiles v-if="admin && current && demo" :team="current.id" admin @notify="(...args)=>emit('notify',...args)" />
    <section v-if="admin && current && !demo" class="team-card">
      <div class="team-heading"><h2>团队远端仓库</h2><button class="button primary" :disabled="busy" @click="browseRemote()">{{ repository ? '刷新远端' : '查看远端成果' }}</button></div><p>这里展示已经分享的版本；学生尚未分享的本地修改不会出现。</p>
      <p v-if="repository && !repository.ready">仓库尚未准备。成员首次准备团队目录后会创建仓库。</p>
      <template v-if="repository?.ready"><label>查看版本<select v-model="revision" :disabled="busy" @change="browseRemote()"><option value="">最新版本（main）</option><option v-for="commit in repository.history" :key="commit.id" :value="commit.id">{{ commit.message }} · {{ commit.author }} · {{ commit.id.slice(0, 8) }}</option></select></label><p>远端版本 <code>{{ repository.head }}</code></p><div class="team-remote-files"><button v-for="file in repository.files" :key="file.path" class="text-button" :disabled="busy" @click="browseRemote(file.path)">{{ file.path }}</button></div><article v-if="remoteFile" class="team-preview"><h3>{{ remoteFile.path }}</h3><p v-if="remoteFile.binary">二进制或较大文件，不能显示文本。</p><pre v-else>{{ remoteFile.text }}</pre></article><details><summary>该版本的提交差异</summary><pre>{{ repository.diff }}</pre></details><div v-for="commit in repository.history" :key="commit.id" class="team-history"><strong>{{ commit.message }}</strong><span>{{ commit.author }} · {{ formatTime(Number(commit.time) * 1000) }} · {{ commit.id.slice(0, 8) }}</span></div></template>
    </section>
      </div>
    </component>
    <section v-if="requests.length" class="team-card"><h2>{{ admin ? '近期加入申请' : '我的加入申请' }}</h2><div v-for="request in requests" :key="request.id" class="team-file-row"><span>{{ admin ? `${request.displayName} → ` : '' }}{{ request.teamName }} · {{ requestLabel[request.status] }} · {{ formatTime(request.created_at) }}</span><button v-if="!admin && request.status === 'pending'" class="text-button" :disabled="busy" @click="mutate(`/lab-api/teams/requests/${request.id}/withdraw`)">撤回申请</button></div></section>
  </main>
</template>
