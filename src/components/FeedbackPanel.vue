<script setup>
import { computed, ref } from 'vue'
import { api, formatTime } from '../api.js'

const props = defineProps({ admin: Boolean, guest: Boolean, shortcut: Boolean })
const emit = defineEmits(['login'])
const states = { pending: '待处理', processing: '处理中', resolved: '已处理' }
const dialog = ref(null)
const pane = ref('write')
const text = ref('')
const anonymous = ref(false)
const saving = ref(false)
const loading = ref(false)
const error = ref('')
const notice = ref('')
const filter = ref('')
const page = ref(1)
const total = ref(0)
const pages = ref(1)
const items = ref([])
const drafts = ref({})
const editing = ref('')
const canSubmit = computed(() => text.value.trim() && !saving.value)
let request = 0

function open() {
  pane.value = props.admin ? 'list' : 'write'
  dialog.value.showModal()
  if (props.admin) load(1)
}

function reset() {
  request++
  text.value = error.value = notice.value = filter.value = editing.value = ''
  anonymous.value = loading.value = false
  items.value = []
  drafts.value = {}
  total.value = 0
  page.value = pages.value = 1
}

function show(paneName) {
  request++
  pane.value = paneName
  error.value = notice.value = ''
  if (paneName === 'list') load(1)
}

async function load(target, message = '') {
  const current = ++request
  loading.value = true
  error.value = ''
  notice.value = message
  editing.value = ''
  items.value = []
  const query = new URLSearchParams({page: target})
  if (props.admin && filter.value) query.set('status', filter.value)
  const url = props.admin ? '/lab-api/admin/feedback' : '/lab-api/feedback/mine'
  try {
    const data = await api(url + '?' + query)
    if (current !== request) return
    total.value = data.total
    pages.value = Math.max(1, Math.ceil(data.total / data.pageSize))
    if (target > pages.value) return load(pages.value, message)
    page.value = target
    items.value = data.items
  } catch (e) {
    if (current === request) error.value = e.message
  } finally {
    if (current === request) loading.value = false
  }
}

async function send() {
  if (!canSubmit.value) return
  saving.value = true
  error.value = ''
  try {
    const { id } = await api('/lab-api/feedback', {
      method: 'POST', body: { content: text.value.trim(), anonymous: anonymous.value }
    })
    text.value = ''
    anonymous.value = false
    pane.value = 'list'
    await load(1, '已提交反馈 #' + id + '，可在这里查看处理进度和回复。')
  } catch (e) { error.value = e.message }
  finally { saving.value = false }
}

function edit(item) {
  error.value = notice.value = ''
  const old = drafts.value[item.id]
  if (old?.version !== item.version) {
    drafts.value[item.id] = { status: item.status, version: item.version, reply: old?.reply || '' }
  }
  editing.value = editing.value === item.id ? '' : item.id
}

async function save(item) {
  if (saving.value) return
  const draft = drafts.value[item.id]
  saving.value = true
  error.value = ''
  try {
    await api('/lab-api/admin/feedback/' + item.id, { method: 'PATCH', body: draft })
    delete drafts.value[item.id]
    await load(page.value, draft.reply.trim() ? '回复已发送，处理状态已保存。' : '处理状态已保存。')
  } catch (e) {
    error.value = e.message
  } finally { saving.value = false }
}
</script>

<template>
  <button :class="shortcut ? 'feedback-shortcut' : 'button primary'" type="button" @click="open">
    <svg v-if="!shortcut" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
      <path d="M20 4H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h4v4l5-4h7a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1Z"/><path d="M8 9h8m-8 4h5"/>
    </svg>
    {{ admin ? '反馈管理' : '反馈' }}
  </button>
  <Teleport to="body">
    <dialog ref="dialog" class="feedback-panel" :class="{wide: admin}" aria-labelledby="feedback-title"
      @close="reset" @cancel="saving && $event.preventDefault()">
      <header>
        <h2 id="feedback-title">{{ admin ? '反馈管理' : '意见反馈' }}</h2>
        <button class="close" type="button" aria-label="关闭反馈" :disabled="saving" @click="dialog.close()">×</button>
      </header>
      <div v-if="guest" class="body">
        <p>请先使用学生或教师账号登录，再到「公共素材」提交反馈或查看回复。</p>
        <div class="actions">
          <button class="button secondary" @click="dialog.close()">继续浏览</button>
          <button class="button primary" @click="dialog.close(); emit('login')">前往登录</button>
        </div>
      </div>
      <template v-else>
        <nav v-if="!admin" aria-label="反馈选项">
          <button :aria-pressed="pane === 'write'" :disabled="saving" @click="show('write')">提交反馈</button>
          <button :aria-pressed="pane === 'list'" :disabled="saving" @click="show('list')">进度与回复</button>
        </nav>
        <form v-if="pane === 'write'" class="body" @submit.prevent="send">
          <label>
            <span class="row">反馈内容 <small>{{ text.length }} / 2000</small></span>
            <textarea v-model="text" required rows="6" maxlength="2000" :disabled="saving"
              placeholder="请描述遇到的问题或改进建议。请勿填写密码、密钥等敏感信息。"></textarea>
          </label>
          <label class="check"><input type="checkbox" v-model="anonymous" :disabled="saving">匿名提交</label>
          <p class="hint">仅超级管理员和普通管理员可查看原文。{{ anonymous ? '管理员看不到你的姓名和账号，你仍可收到回复。' : '本次反馈将显示你的姓名和账号。' }}</p>
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <div class="actions">
            <button type="button" class="button secondary" :disabled="saving" @click="dialog.close()">取消</button>
            <button type="submit" class="button primary" :disabled="!canSubmit">{{ saving ? '提交中…' : '确认提交' }}</button>
          </div>
        </form>
        <div v-else class="body">
          <div class="row tools">
            <select v-if="admin" v-model="filter" :disabled="saving" aria-label="筛选反馈状态" @change="load(1)">
              <option value="">全部状态</option>
              <option v-for="(name, key) in states" :key="key" :value="key">{{ name }}</option>
            </select>
            <span v-else class="hint">仅显示本账号的处理进度和回复。</span>
            <small v-if="admin && !loading">共 {{ total }} 条</small>
            <button class="button secondary compact" :disabled="saving || loading" @click="load(page)">刷新</button>
          </div>
          <p v-if="notice" class="success" role="status">{{ notice }}</p>
          <p v-if="error && !editing" class="error" role="alert">{{ error }}</p>
          <p v-if="loading" class="empty">正在读取…</p>
          <p v-else-if="!items.length && !error" class="empty">{{ admin ? (filter ? '暂无符合条件的反馈' : '还没有反馈。学生或教师提交后，反馈会显示在这里。') : '你还没有提交过反馈' }}</p>
          <article v-for="item in items" :key="item.id">
            <div class="row">
              <strong v-if="admin">{{ item.anonymous ? '匿名反馈' : item.username ? item.displayName + ' · @' + item.username : '原账号已删除' }}</strong>
              <strong v-else>{{ item.anonymous ? '匿名反馈' : '署名反馈' }}</strong>
              <span class="state" :class="item.status">{{ states[item.status] }}</span>
            </div>
            <small>{{ formatTime(item.createdAt) }} · #{{ item.id }}</small>
            <p v-if="admin" class="content">{{ item.content }}</p>
            <section v-for="(reply, i) in item.replies" :key="i" class="reply">
              <small>管理员回复 · {{ formatTime(reply.createdAt) }}</small>
              <p class="content">{{ reply.content }}</p>
            </section>
            <p v-if="!admin && !item.replies.length" class="hint">暂无回复</p>
            <div v-if="admin" class="actions">
              <button class="button secondary compact" :disabled="saving" @click="edit(item)">{{ editing === item.id ? '收起' : '处理与回复' }}</button>
            </div>
            <form v-if="admin && editing === item.id" class="editor" @submit.prevent="save(item)">
              <label>处理状态
                <select v-model="drafts[item.id].status" :disabled="saving">
                  <option v-for="(name, key) in states" :key="key" :value="key">{{ name }}</option>
                </select>
              </label>
              <label>回复给提交人（选填）
                <textarea v-model="drafts[item.id].reply" :disabled="saving" rows="3" maxlength="2000" placeholder="留空可只更新状态，发送后提交人可查看回复。"></textarea>
              </label>
              <p v-if="error" class="error" role="alert">{{ error }}</p>
              <div class="actions">
                <button class="button primary" :disabled="saving || (drafts[item.id].status === item.status && !drafts[item.id].reply.trim())">
                  {{ saving ? '保存中…' : drafts[item.id].reply.trim() ? '保存并发送回复' : '保存状态' }}
                </button>
              </div>
            </form>
          </article>
          <div v-if="!loading && pages > 1" class="row">
            <button class="button secondary compact" :disabled="saving || page === 1" @click="load(page - 1)">上一页</button>
            <span>{{ page }} / {{ pages }}</span>
            <button class="button secondary compact" :disabled="saving || page === pages" @click="load(page + 1)">下一页</button>
          </div>
        </div>
      </template>
    </dialog>
  </Teleport>
</template>

<style scoped>
.topbar-nav .feedback-shortcut { color: var(--orange-dark); }
.topbar-nav .feedback-shortcut:hover { border-bottom-color: var(--orange); }
.feedback-panel {
  padding: 0;
  width: min(540px, calc(100% - 28px));
  max-width: none;
  max-height: 85dvh;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--card);
  color: var(--ink);
  box-shadow: 0 28px 90px #191b1750;
  overscroll-behavior: contain;
}
.feedback-panel.wide { width: min(720px, calc(100% - 28px)); }
.feedback-panel::backdrop { background: rgb(25 27 23 / .62); backdrop-filter: blur(4px); }
header, .row, .actions, .check, nav { display: flex; align-items: center; gap: 10px; }
header, .row { justify-content: space-between; }
header { position: sticky; top: 0; z-index: 1; background: var(--card); padding: 16px 22px 12px; }
h2, p { margin: 0; }
h2 { font-size: 21px; letter-spacing: -.03em; }
p { line-height: 1.7; }
.close, nav button { background: transparent; border: none; color: #62655b; }
.close { width: 34px; height: 34px; font-size: 24px; border-radius: 50%; }
.close:hover { background: var(--paper); color: var(--ink); }
nav { padding: 0 22px; border-bottom: 1px solid var(--line); gap: 24px; }
nav button { padding: 10px 0; font-weight: 600; border-bottom: 3px solid transparent; }
nav button[aria-pressed=true] { border-color: var(--orange); color: var(--ink); }
.body { display: grid; gap: 15px; padding: 18px 22px 24px; }
.body > *, .row strong, label { min-width: 0; overflow-wrap: anywhere; }
textarea { font: inherit; font-weight: 400; line-height: 1.7; }
.check { width: fit-content; }
.check input { width: 16px; height: 16px; margin: 0; accent-color: var(--orange-dark); }
.hint, small { font-size: 12px; font-weight: 400; color: #64675e; }
.actions { justify-content: flex-end; flex-wrap: wrap; }
.tools select { max-width: 130px; }
.tools .button, .state { flex-shrink: 0; }
article { display: grid; gap: 9px; border: 1px solid var(--line); padding: 16px; border-radius: 6px; background: white; }
.state { padding: 3px 9px; border-radius: 4px; font-size: 12px; font-weight: 600; }
.pending { color: #804710; background: #fff1d9; }
.processing { color: #245884; background: #e7f2ff; }
.resolved, .success { color: #415f19; background: #edf5df; }
.success, .error { padding: 10px 12px; border-radius: 5px; font-size: 13px; }
.error { background: #ffebe7; color: #9d3526; }
.content { white-space: pre-wrap; overflow-wrap: anywhere; }
.reply { display: grid; gap: 5px; padding: 10px 14px; background: var(--paper); border-left: 3px solid #becba2; }
.empty { padding-block: 32px; text-align: center; color: var(--muted); }
.editor { display: grid; gap: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.feedback-panel button:disabled { cursor: default; }
@media (max-width: 540px) {
  header, nav, .body { padding-inline: 15px; }
  article { padding: 12px; }
  .tools { flex-wrap: wrap; }
  .tools .hint { flex: 1; }
}
</style>
