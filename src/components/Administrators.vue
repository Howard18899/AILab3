<script setup>
import { computed, onMounted, ref } from 'vue'
import { api } from '../api.js'

const emit = defineEmits(['notify'])
const endpoint = '/lab-api/admin/administrators'
const accounts = ref([])
const loading = ref(true)
const busy = ref(false)
const loadError = ref('')
const problem = ref('')
const dialog = ref(null)
const target = ref(null)
const mode = ref('')
const form = ref({})
const titles = { create:'新增普通管理员', reset:'重置密码', disable:'禁用账号', enable:'启用账号', remove:'删除账号' }
const hasPassword = computed(() => ['create','reset'].includes(mode.value))
const date = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit'})

async function load() {
  loadError.value = ''
  loading.value = true
  try { accounts.value = (await api(endpoint)).accounts }
  catch (e) { loadError.value = e.message }
  finally { loading.value = false }
}
onMounted(load)

function open(action, row = null) {
  target.value = row
  mode.value = action
  problem.value = ''
  form.value = { displayName:'', username:'', password:'', repeat:'', confirm:'' }
  dialog.value.showModal()
}
function close() {
  dialog.value.close()
  form.value = {}
  problem.value = ''
}
async function submit() {
  if (busy.value) return
  const data = form.value
  if (hasPassword.value && data.password !== data.repeat) {
    problem.value = '两次输入的密码不一致'
    return
  }
  const action = mode.value
  const url = target.value ? endpoint + '/' + target.value.id : endpoint
  busy.value = true
  problem.value = ''
  try {
    if (action === 'create') {
      await api(url,{method:'POST',body:{displayName:data.displayName,username:data.username,password:data.password}})
    } else if (action === 'reset') {
      await api(url+'/reset-password',{method:'POST',body:{password:data.password}})
    } else if (action === 'remove') {
      await api(url,{method:'DELETE',body:{confirm:data.confirm}})
    } else {
      await api(url,{method:'PATCH',body:{disabled:action === 'disable'}})
    }
    emit('notify', {create:'管理员已创建，首次登录需改密', reset:'密码已重置，原登录已失效',
      disable:'账号已禁用', enable:'账号已启用', remove:'管理员账号已删除'}[action])
    close()
    await load()
  } catch (e) { problem.value = e.message }
  finally { busy.value = false }
}
</script>

<template>
  <main class="school dashboard accounts">
    <header class="school-head">
      <div><p class="eyebrow">平台管理</p><h1>管理员账号</h1></div>
      <button class="button primary" @click="open('create')">＋ 新增普通管理员</button>
    </header>
    <p class="hint">普通管理员拥有全部教学和运行管理权限。只有超级管理员可以管理其他管理员账号。</p>
    <section class="sheet" aria-label="管理员列表">
      <p v-if="loading" role="status">正在读取账号…</p>
      <div v-else-if="loadError" class="bar" role="alert">{{loadError}} <button @click="load">重新加载</button></div>
      <template v-else>
        <div class="row columns" aria-hidden="true">
          <span>姓名与账号</span><span>角色</span><span>状态</span><span>创建日期</span><span>操作</span>
        </div>
        <article v-for="row in accounts" :key="row.id" class="row">
          <div><strong>{{row.displayName}}</strong><small class="login">@{{row.username}}</small></div>
          <span>{{row.isSuperAdmin?'超级管理员':'普通管理员'}}</span>
          <span class="state" :class="{off:row.disabled,pending:!row.disabled && row.mustChangePassword}">
            {{row.disabled?'已禁用':row.mustChangePassword?'待改密':'正常'}}
          </span>
          <small>{{date.format(row.createdAt)}}</small>
          <small v-if="row.isSuperAdmin">当前账号 · 受保护</small>
          <div v-else class="bar">
            <button @click="open('reset',row)">重置密码</button>
            <button @click="open(row.disabled?'enable':'disable',row)">{{row.disabled?'启用':'禁用'}}</button>
            <button class="remove" @click="open('remove',row)">删除</button>
          </div>
        </article>
      </template>
    </section>
    <dialog ref="dialog" aria-labelledby="account-action" @cancel.prevent="!busy && close()">
      <form @submit.prevent="submit">
        <h2 id="account-action">{{titles[mode]}}</h2>
        <strong v-if="target">{{target.displayName}} · @{{target.username}}</strong>
        <template v-if="mode==='create'">
          <label>姓名<input v-model.trim="form.displayName" maxlength="50" required autocomplete="off"></label>
          <label>登录账号<input v-model.trim="form.username" required minlength="3" maxlength="32" autocomplete="off">
            <small>3–32 位，以字母或数字开头，可包含点、下划线和短横线。</small></label>
        </template>
        <template v-if="hasPassword">
          <label>初始密码<input v-model="form.password" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="8–128 个字符"></label>
          <label>确认初始密码<input v-model="form.repeat" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
          <small>{{mode==='reset'?'重置会立即退出该账号的所有登录。':''}}请私下交付初始密码，登录后必须修改。</small>
        </template>
        <template v-if="mode==='remove'">
          <p>删除后无法恢复此账号，已有登录会立即失效。如需暂时停用，请选择禁用。</p>
          <label>输入登录账号 {{target.username}} 确认删除<input v-model="form.confirm" required autocomplete="off"></label>
        </template>
        <p v-if="mode==='disable'">该管理员会立即退出，重新启用后才能登录。</p>
        <p v-if="mode==='enable'">启用后，该账号可以重新登录并管理平台业务。</p>
        <div v-if="problem" class="form-error" role="alert">{{problem}}</div>
        <footer class="bar">
          <button type="button" class="button secondary" :disabled="busy" @click="close">取消</button>
          <button class="button primary" :class="{danger:mode==='remove'}" :disabled="busy || (mode==='remove' && form.confirm!==target.username)">
            {{busy?'正在保存…':mode==='create'?'创建账号':'确认'+titles[mode]}}
          </button>
        </footer>
      </form>
    </dialog>
  </main>
</template>

<style scoped>
.hint {color:#5c6055;line-height:1.7;margin:14px 0 24px}
.row {display:grid;grid-template-columns:minmax(150px,1.5fr) 1fr .8fr 1fr minmax(240px,1.4fr);align-items:center;gap:14px;padding:18px 0}
.row + .row {border-top:1px solid var(--line)}
.columns {color:var(--muted);font-size:12px;padding:0 0 12px}
.row:last-child {padding-bottom:0}
.login {display:block;margin-top:4px}
.state {justify-self:start;font-size:12px;font-weight:600;border-radius:18px;background:#e9f0c9;color:#48602a;padding:5px 10px}
.off {background:#ece9e2;color:#665f55}
.pending {background:#fbead1;color:#8b4a15}
.bar .remove {color:#ac341f}
dialog {border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow);background:var(--card);color:var(--ink);width:min(430px,94vw);padding:24px;overflow-wrap:anywhere}
dialog::backdrop {background:#14180f66}
form,label {display:grid;gap:16px}
label {gap:7px;font-weight:600}
form p {margin:0;line-height:1.65}
small {line-height:1.6}
footer {justify-content:flex-end;margin-top:4px}
.danger {background:#ac341f;color:white}
@media(max-width:920px){
  .columns {display:none}
  article.row {grid-template-columns:1fr auto;gap:8px}
  article:first-of-type {border:0;padding-top:0}
  .row .bar {grid-column:1/-1}
}
</style>
