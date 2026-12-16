<script setup>
import { defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from './api.js'
import StudentDashboard from './components/StudentDashboard.vue'
import StudentModelUsage from './components/StudentModelUsage.vue'
import AdminDashboard from './components/AdminDashboard.vue'
import StudentCourse from './components/StudentCourse.vue'
import AdminCourse from './components/AdminCourse.vue'
import PasswordChange from './components/PasswordChange.vue'
import PublicResources from './components/PublicResources.vue'
import StudentAnnouncement from './components/StudentAnnouncement.vue'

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
  return userValue?.role === 'admin' ? 'course' : 'workspace'
}

function restoreSection(userValue) {
  const allowed = userValue.role === 'admin'
    ? ['course', 'operations', 'public-resources', 'teamwork']
    : ['workspace', 'model-usage', 'course', 'public-resources', ...(userValue.teamworkEnabled ? ['teamwork'] : [])]
  if (!allowed.includes(section.value)) section.value = defaultSection(userValue)
}

function notify(message, type = 'success') {
  toast.value = { message, type }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = null }, 4200)
}

async function loadUser() {
  try {
    user.value = (await api('/lab-api/auth/me')).user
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
  } catch (error) {
    loginError.value = error.message
  } finally {
    loginBusy.value = false
  }
}

async function logout() {
  try { await api('/lab-api/auth/logout', { method: 'POST' }) } catch {}
  user.value = null
  showPasswordChange.value = false
}

function openPublicResources() {
  section.value = 'public-resources'
}

function closePublicResources() {
  section.value = defaultSection()
}

function passwordChanged(updatedUser) {
  user.value = updatedUser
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
      <p>你的云端工作区已经准备就绪。</p>
      <div class="story-footer">
        <span class="pulse-dot"></span>
        <span>课程演示</span>
      </div>
    </section>
    <section class="login-panel">
      <form class="login-card" @submit.prevent="login">
        <img class="login-logo" src="/assets/branding/lab-logo.svg" alt="课程实验室 实验平台">
        <div>
          <p class="overline">WELCOME BACK</p>
          <h2>登录课程平台</h2>
          <p class="muted">使用老师分配给你的课程账号</p>
        </div>
        <label>
          <span>账号</span>
          <input v-model.trim="credentials.username" autocomplete="username" autofocus placeholder="例如 student01" required>
        </label>
        <label>
          <span>密码</span>
          <input v-model="credentials.password" type="password" autocomplete="current-password" placeholder="输入你的密码" required>
        </label>
        <p v-if="loginError" class="form-error">{{ loginError }}</p>
        <button class="button primary wide" :disabled="loginBusy">
          <span>{{ loginBusy ? '正在登录…' : '进入实验室' }}</span><span v-if="!loginBusy">→</span>
        </button>
        <button type="button" class="button secondary wide" @click="openPublicResources">免登录下载公共素材 →</button>
      </form>
    </section>
  </main>

  <div v-else class="app-shell">
    <header class="topbar">
      <div class="brand-lockup">
        <img class="topbar-logo" src="/assets/branding/lab-logo.svg" alt="课程实验室 实验平台">
      </div>
      <nav v-if="!user.mustChangePassword" class="topbar-nav">
        <template v-if="user.role === 'admin'"><button :class="{ active: section === 'operations' }" @click="section = 'operations'">运行管理</button><button :class="{ active: section === 'course' }" @click="section = 'course'">课程与作业</button></template>
        <template v-else><button :class="{ active: section === 'workspace' }" @click="section = 'workspace'">实验工作区</button><button :class="{ active: section === 'model-usage' }" @click="section = 'model-usage'">模型与用量</button><button :class="{ active: section === 'course' }" @click="section = 'course'">课程资料</button></template>
        <button v-if="user.role === 'admin' || user.teamworkEnabled" :class="{ active: section === 'teamwork' }" @click="section = 'teamwork'">{{ user.role === 'admin' ? '团队管理' : '团队协作' }}</button>
        <button :class="{ active: section === 'public-resources' }" @click="openPublicResources">公共素材</button>
      </nav>
      <div class="topbar-user">
        <span class="role-pill">{{ user.role === 'admin' ? 'TA 管理台' : '学生工作台' }}</span>
        <div class="user-copy"><strong>{{ user.displayName }}</strong><span>@{{ user.username }}</span></div>
        <button v-if="!user.mustChangePassword" class="topbar-password" @click="showPasswordChange = true">修改密码</button>
        <button class="icon-button" title="退出登录" @click="logout">↗</button>
      </div>
    </header>

    <StudentAnnouncement v-if="user.role === 'student'" :key="user.id" />

    <PasswordChange v-if="user.mustChangePassword || showPasswordChange" :user="user" :forced="user.mustChangePassword" @changed="passwordChanged" @cancel="showPasswordChange = false" />
    <PublicResources v-else-if="section === 'public-resources'" :admin="user.role === 'admin'" @notify="notify" />
    <Teamwork v-else-if="section === 'teamwork' && (user.role === 'admin' || user.teamworkEnabled)" :user="user" :admin="user.role === 'admin'" @notify="notify" @revoked="teamworkRevoked" />
    <AdminDashboard v-else-if="user.role === 'admin' && section === 'operations'" @notify="notify" />
    <AdminCourse v-else-if="user.role === 'admin'" @notify="notify" />
    <StudentDashboard v-else-if="section === 'workspace'" :user="user" @notify="notify" />
    <StudentModelUsage v-else-if="section === 'model-usage'" @notify="notify" />
    <StudentCourse v-else @notify="notify" />
  </div>

  <Transition name="toast">
    <div v-if="toast" class="toast" :class="toast.type">{{ toast.message }}</div>
  </Transition>
</template>
