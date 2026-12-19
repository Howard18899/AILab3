<script setup>
import { computed, provide, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, selectSection } from './api.js'
const StudentDashboard=defineAsyncComponent(()=>import('./components/StudentDashboard.vue'))
const StudentModelUsage=defineAsyncComponent(()=>import('./components/StudentModelUsage.vue'))
const AdminDashboard=defineAsyncComponent(()=>import('./components/AdminDashboard.vue'))
const Administrators=defineAsyncComponent(()=>import('./components/Administrators.vue'))
const StudentCourse=defineAsyncComponent(()=>import('./components/StudentCourse.vue'))
const AdminCourse=defineAsyncComponent(()=>import('./components/AdminCourse.vue'))
import PasswordChange from './components/PasswordChange.vue'
import PublicResources from './components/PublicResources.vue'
import FeedbackPanel from './components/FeedbackPanel.vue'
import StudentAnnouncement from './components/StudentAnnouncement.vue'

import TeamHistory from './components/TeamHistory.vue'
import TeachingHome from './components/TeachingHome.vue'
import SectionManager from './components/SectionManager.vue'
import LocalFiles from './components/LocalFiles.vue'
import './sections.css'

const demo = ref(false)
const blankDemo = ref(false)
const initialSetup = ref(false)
const sampleAdmin = ref(null)
const sampleAccounts = computed(() => [
  ['admin','超级管理员'], ['teacher01','周一班教师'], ['student01','周一班学生'],
  [sampleAdmin.value,'普通管理员'], ['teacher03','双班教师'], ['student31','周三班学生']
])
const groups = ref([])
const currentId = ref(null)
const active = computed(()=>groups.value.find(g=>g.id===currentId.value))
const staff = computed(()=>user.value && user.value.role!=='student')
const admin = computed(()=>user.value?.role==='admin')
const loadingGroups = ref(false)
const archived = computed(()=>!!active.value?.archived)
provide('demo',demo)
provide('admin',admin)
provide('archived',archived)
provide('groups',groups)
provide('active',active)
let requestVersion = 0
function select(id) {
  currentId.value=id
  selectSection(id)
  if (user.value && id) sessionStorage.setItem('group:'+user.value.id,String(id))
}
function navigate(page,id) {
  if (id) select(id)
  section.value=page
  if (page==='home') refresh()
}
async function refresh(preferred) {
  if (!user.value || user.value.mustChangePassword) return
  const version=++requestVersion
  const uid=user.value.id
  if (!groups.value.length) loadingGroups.value=true
  try {
    const result=await api('/lab-api/sections')
    if (uid!==user.value?.id || version!==requestVersion) return
    groups.value=result.sections
    const id=preferred || currentId.value || Number(sessionStorage.getItem('group:'+uid))
    select(result.sections.find(g=>g.id===id)?.id ?? result.sections[0]?.id ?? null)
  } catch(e) { notify(e.message,'error') }
  finally { if(version===requestVersion) loadingGroups.value=false }
}
function sample(name) {
  credentials.value={username:name,password:'Demo2027!'}
  login()
}
const Teamwork = defineAsyncComponent(() => import('./components/Teamwork.vue'))
const user = ref(null)
const loading = ref(true)
const loginBusy = ref(false)
const loginError = ref('')
const credentials = ref({ username: '', password: '' })
const toast = ref(null)
const showPasswordChange = ref(false)
const sectionStorageKey = 'vibe-current-section'
const section = ref(localStorage.getItem(sectionStorageKey) || 'workspace')
let teamworkTimer
let toastTimer
watch(() => user.value?.teamworkEnabled, (enabled) => {
  clearInterval(teamworkTimer)
  if (enabled) teamworkTimer = setInterval(async () => {
    const accountId = user.value?.id
    try {
      const result = await api('/lab-api/auth/me')
      if (user.value?.id !== accountId) return
      user.value = result.user
      restoreSection(user.value)
    } catch {}
  }, 30_000)
})
onBeforeUnmount(() => { clearInterval(teamworkTimer); clearTimeout(toastTimer) })
function teamworkRevoked() {
  user.value = { ...user.value, teamworkEnabled: false }
  restoreSection(user.value)
  notify('团队协作权限已关闭', 'warning')
}

watch(section, (value) => localStorage.setItem(sectionStorageKey, value))

function defaultSection(userValue = user.value) {
  return userValue?.role === 'student' ? 'course' : 'home'
}

function restoreSection(userValue) {
  const allowed = userValue.role !== 'student'
    ? ['home','course','manage','teamwork','public-resources',...(userValue.role==='admin'&&!demo.value?['operations']:[]),
       ...(userValue.isSuperAdmin ? ['administrators'] : [])]
    : ['workspace','course','public-resources','model-usage',...(userValue.teamworkEnabled?['teamwork']:[])]
  if (!allowed.includes(section.value)) section.value = defaultSection(userValue)
}

function notify(message, type = 'success') {
  toast.value = { message, type }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = null }, 4200)
}

async function loadUser() {
  try {
    const mode = await api('/lab-api/mode')
    demo.value = mode.demo
    blankDemo.value = mode.blankDemo
    initialSetup.value = mode.initialSetup
    sampleAdmin.value = mode.sampleAdmin
    if (demo.value && !blankDemo.value) document.title = 'AILab4 · 预设演示'
    if (blankDemo.value) document.title = '空白演示 · 课程实验室'
    user.value = (await api('/lab-api/auth/me')).user
    await refresh()
    restoreSection(user.value)
  } catch (error) {
    if (error.status !== 401) notify(error.message, 'error')
  } finally {
    loading.value = false
  }
}

async function login() {
  loginBusy.value = true
  loginError.value = ''
  try {
    user.value = (await api('/lab-api/auth/login', { method: 'POST', body: credentials.value })).user
    section.value = defaultSection(user.value)
    credentials.value.password = ''
    await refresh()
  } catch (error) {
    loginError.value = error.message
  } finally {
    loginBusy.value = false
  }
}

async function logout() {
  try { await api('/lab-api/auth/logout', { method: 'POST' }) } catch {}
  user.value = null
  requestVersion++
  groups.value=[]
  select(null)
  loadingGroups.value=false
  showPasswordChange.value = false
  if (demo.value) {
    section.value = defaultSection()
    if (!blankDemo.value) {
      try { sampleAdmin.value = (await api('/lab-api/mode')).sampleAdmin }
      catch { sampleAdmin.value = null }
    }
  }
}

function openPublicResources() {
  section.value = 'public-resources'
}

function closePublicResources() {
  section.value = defaultSection()
}

function passwordChanged(updatedUser) {
  user.value = updatedUser
  if (updatedUser.role === 'admin') initialSetup.value = false
  refresh()
  showPasswordChange.value = false
  notify('密码已更新，可以继续使用平台')
}

onMounted(() => {
  if (window.location.hash === '#public-resources') {
    section.value = 'public-resources'
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
  }
  loadUser()
})
</script>

<template>
  <div v-if="loading" class="splash">
    <img class="brand-icon brand-icon-large" src="/assets/branding/lab-icon.svg" alt="课程实验室">
    <span>正在连接实验室…</span>
  </div>

  <PublicResources v-else-if="section === 'public-resources' && !user" standalone @notify="notify" @back="closePublicResources" />

  <main v-else-if="!user" class="login-page">
    <section class="login-story">
      <div class="eyebrow">VIBE CODING · 课程实验室</div>
      <h1>在这里，<br><em>探索智能体。</em></h1>
      <p v-if="blankDemo">从第一个教学班开始，亲手搭建你的课程。<br>每次打开都能接着上次的进度继续。</p>
      <p v-else>{{ demo ? '在课程实验室里，体验从发布到提交的完整过程。' : '你的云端工作区已经准备就绪。' }}</p>
      <div class="story-footer">
        <span class="pulse-dot"></span>
        <span>{{ blankDemo ? '空白演示 · 数据保存在本机' : demo ? '本地演示 · 数据独立保存' : '课程实验室' }}</span>
      </div>
    </section>
    <section class="login-panel">
      <form class="login-card" @submit.prevent="login">
        <img class="login-logo" src="/assets/branding/lab-logo.svg" alt="课程实验室 实验平台">
        <div>
          <p class="overline">{{ blankDemo ? '空白演示 · 本机独立运行' : 'WELCOME BACK' }}</p>
          <h2>登录课程平台</h2>
          <p v-if="!initialSetup" class="muted">{{blankDemo ? '请输入管理员、教师或学生账号' : '使用老师分配给你的课程账号'}}</p>
        </div>
        <div v-if="initialSetup" class="first-login">
          <strong>首次登录 · 管理员账号 admin</strong>
          <p>请打开项目文件夹内的以下文件，复制初始密码。登录后按提示设置新密码。</p>
          <code>blank-demo-data\bootstrap-admin.txt</code>
        </div>
        <div v-else-if="demo && !blankDemo" class="sample-login">
          <strong>AILab4 · 预设演示 · 快速登录</strong>
          <div>
            <button v-for="[id,name] in sampleAccounts" :key="name" type="button"
              :disabled="loginBusy || !id" :title="id || '演示账号已停用、已删除或需要手动登录'"
              @click="sample(id)">{{ name }}</button>
          </div>
        </div>
        <label>
          <span>账号</span>
          <input v-model.trim="credentials.username" autocomplete="username" autofocus :placeholder="blankDemo ? '输入你的账号' : '例如 student01'" required>
        </label>
        <label>
          <span>密码</span>
          <input v-model="credentials.password" type="password" autocomplete="current-password" placeholder="输入你的密码" required>
        </label>
        <p v-if="loginError" class="form-error">{{ loginError }}</p>
        <button class="button primary wide" :disabled="loginBusy">
          <span>{{ loginBusy ? '正在登录…' : '进入实验室' }}</span><span v-if="!loginBusy">→</span>
        </button>
        <button type="button" class="button secondary wide" @click="openPublicResources">{{ demo ? '公共素材与反馈' : '免登录下载公共素材' }} →</button>
      </form>
    </section>
  </main>

  <div v-else class="app-shell">
    <header class="topbar">
      <div class="brand-lockup">
        <img class="topbar-logo" src="/assets/branding/lab-logo.svg" alt="课程实验室 实验平台">
      </div>
      <nav v-if="!user.mustChangePassword" class="topbar-nav">
        <template v-if="staff">
          <button :class="{active:section==='home'}" @click="navigate('home')">教学概览</button>
          <button :class="{active:section==='manage'}" @click="navigate('manage')">{{ admin?'教学班管理':'班级成员' }}</button>
          <button v-if="admin && !demo" :class="{active:section==='operations'}" @click="navigate('operations')">运行管理</button>
          <button v-if="user.isSuperAdmin" :class="{active:section==='administrators'}" @click="navigate('administrators')">管理员账号</button>
        </template>
        <template v-else>
          <button :class="{active:section==='workspace'}" @click="navigate('workspace')">实验工作区</button>
          <button :class="{active:section==='model-usage'}" @click="navigate('model-usage')">模型与用量</button>
        </template>
        <button :class="{active:section==='course'}" @click="navigate('course')">{{ staff?'课程与作业':'课程资料' }}</button>
        <button v-if="staff || user.teamworkEnabled" :class="{active:section==='teamwork'}" @click="navigate('teamwork')">{{ staff?'团队管理':'团队协作' }}</button>
        <button :class="{ active: section === 'public-resources' }" @click="openPublicResources">公共素材</button>
        <FeedbackPanel v-if="demo && section !== 'public-resources'" :admin="admin" shortcut />
      </nav>
      <div class="topbar-user">
        <span class="role-pill">{{ blankDemo?'空白演示 · ':demo?'演示 · ':'' }}{{ user.isSuperAdmin?'超级管理员':admin?'普通管理员':staff?'教师':'学生' }}</span>
        <div class="user-copy"><strong>{{ user.displayName }}</strong><span>@{{ user.username }}</span></div>
        <button v-if="!user.mustChangePassword" class="topbar-password" @click="showPasswordChange = true">修改密码</button>
        <button class="icon-button" title="退出登录" @click="logout">↗</button>
      </div>
    </header>

    <StudentAnnouncement v-if="user.role === 'student'" :key="user.id" />

    <PasswordChange v-if="user.mustChangePassword || showPasswordChange" :user="user" :forced="user.mustChangePassword" @changed="passwordChanged" @cancel="showPasswordChange = false" />
    <PublicResources v-else-if="section === 'public-resources'" :admin="user.role === 'admin'" @notify="notify" />
    <AdminDashboard v-else-if="admin && !demo && section==='operations'" @notify="notify" />
    <Administrators v-else-if="user.isSuperAdmin && section==='administrators'" @notify="notify" />
    <StudentDashboard v-else-if="!staff && !demo && section==='workspace'" :user="user" @notify="notify" />
    <LocalFiles v-else-if="!staff && demo && section==='model-usage'" usage @notify="notify" />
    <StudentModelUsage v-else-if="!staff && !demo && section==='model-usage'" @notify="notify" />
    <p v-else-if="loadingGroups" class="dashboard">正在加载班级…</p>
    <TeachingHome v-else-if="staff && section==='home'" :user="user" @navigate="navigate" @refresh="refresh" />
    <template v-else>
      <div v-if="active" class="class-strip">
        <select :value="currentId" aria-label="当前教学班" @change="select(Number($event.target.value))">
          <option v-for="g in groups" :key="g.id" :value="g.id">{{g.archived?'[已归档] ':''}}{{g.term}} · {{g.name}}</option>
        </select>
        <span>{{ active.schedule }}　{{ active.location }}</span>
        <span>{{ active.staff.map(t=>t.displayName).join('、') || '暂无任课教师' }}</span>
        <strong v-if="archived">已归档 · 仅可查看</strong>
        <button class="button secondary compact" @click="refresh()">刷新班级</button>
        <div v-if="active.announcement" class="class-notice"><b>班级公告</b> {{ active.announcement }}</div>
      </div>
      <SectionManager v-if="staff && section==='manage'" :key="currentId" @notify="notify" @refresh="refresh" @navigate="navigate"/>
      <div v-else-if="!active" class="dashboard course-empty">{{ admin?'请先到教学班管理创建班级。':'暂无可查看的教学班，请联系管理员分班。' }}</div>
      <div v-else :key="currentId" :class="{'past-class':archived}">
        <TeamHistory v-if="section==='teamwork' && archived && !staff" @notify="notify" />
        <Teamwork v-else-if="section==='teamwork' && (staff || user.teamworkEnabled)" :user="user" :admin="staff" @notify="notify" @revoked="teamworkRevoked" />
        <AdminCourse v-else-if="staff" @notify="notify" />
        <LocalFiles v-else-if="demo && section==='workspace'" @notify="notify" />
        <StudentCourse v-else @notify="notify" />
      </div>
    </template>
  </div>

  <Transition name="toast">
    <div v-if="toast" class="toast" :class="toast.type">{{ toast.message }}</div>
  </Transition>
</template>
