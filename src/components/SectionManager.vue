<script setup>
import { computed, inject, onMounted, ref, watch } from 'vue'
import { api,formatTime } from '../api.js'
import { parseStudentList } from '../student-list.js'
import AdminAnnouncement from './AdminAnnouncement.vue'
const emit=defineEmits(['notify','refresh','navigate'])
const group=inject('active'),groups=inject('groups'),admin=inject('admin'),demo=inject('demo')
const loading=ref(true)
const tab=ref('roster'),modal=ref(''),form=ref({}),error=ref(''),busy=ref(false),search=ref('')
const students=ref([]),users=ref([]),members=ref([]),exemptions=ref([]),logs=ref([])
const selected=ref([]),batch=ref(''),created=ref([]),notice=ref('')
const teachers=computed(()=>users.value.filter(u=>u.role==='teacher'))
const available=computed(()=>users.value.filter(u=>u.role==='student'&&!members.value.some(m=>m.user_id===u.id && m.term===group.value?.term)))
const targets=computed(()=>groups.value.filter(g=>!g.archived && g.term===group.value?.term && g.id!==group.value?.id))
const filtered=computed(()=>students.value.filter(u=>!u.leftAt && (u.username+u.displayName).toLowerCase().includes(search.value.trim().toLowerCase())))
const sid=()=>group.value?.id
async function load(){
  try {
    if (admin.value) {
      const result=await api('/lab-api/sections/accounts')
      users.value=result.users
      members.value=result.enrollments
      if (demo.value) logs.value=(await api('/lab-api/local/audit')).logs
    }
    if (sid()) {
      const result=await api('/lab-api/sections/'+sid()+'/roster')
      students.value=result.students
      exemptions.value=result.exemptions
      notice.value=group.value.announcement
    }
  } catch(e){emit('notify',e.message,'error')} finally{loading.value=false}
}
onMounted(load)
watch(modal, value=>{ if (value!=='账号已创建') created.value=[] })
watch(()=>group.value?.announcement,v=>{notice.value=v||''})
function open(mode,row={}){
  error.value=''
  form.value={...row,disabled:!!row.disabled}
  if (mode==='学生账号') {
    api('/lab-api/local/students/'+row.id+'/usage').then(q=>{
      if (form.value.id===row.id && modal.value===mode) form.value.weekly=q.weekly
    }).catch(e=>{error.value=e.message})
  }
  if(mode==='班级设置') form.value.staff=(row.staff||[]).map(t=>t.id)
  if(mode==='转班') form.value.target=targets.value[0]?.id
  selected.value=[]
  batch.value=''
  modal.value=mode
}
async function send(action,success='已保存'){
  if (busy.value) return
  error.value=''
  busy.value=true
  const before=modal.value
  try {
    const newId=await action()
    if(modal.value===before) modal.value=''
    if (before!=='教师账号' || groups.value.length) emit('refresh',typeof newId==='number'?newId:undefined)
    if(action!==deleteSection) await load()
    emit('notify',success)
  } catch(e){
    error.value=e.message
    if (!modal.value) emit('notify',e.message,'error')
  } finally {busy.value=false}
}
const post=(path,body)=>api('/lab-api/sections'+path,{method:'POST',body})
async function importBatch() {
  const input=parseStudentList(batch.value)
  const r=await fetch('/lab-api/admin/users/batch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sectionId:sid(),users:input})})
  const messages=(await r.text()).trim().split('\n').map(line=>JSON.parse(line))
  const last=messages.at(-1)
  if (!r.ok || last.type!=='complete') throw new Error(last.error||'创建中断，请刷新后核对名单')
  batch.value=''
  created.value=last.users
  modal.value='账号已创建'
}
function download(){
  const rows=[['账号','姓名','初始密码'],...created.value.map(u=>[u.username,u.displayName,u.password])]
  const csv=rows.map(row=>row.map(x=>'"'+String(x).replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"').join(',')).join('\r\n')
  const a=document.createElement('a')
  a.href=URL.createObjectURL(new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'}))
  a.download='初始账号.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)
}
async function submit(){
  const f=form.value
  switch(modal.value){
    case '班级设置': return (await post('',f)).id
    case '教师账号': await post('/teachers',f);break
    case '创建学生': return importBatch()
    case '加入已有账号': await post('/'+sid()+'/enroll',{userIds:selected.value});break
    case '转班': await post('/'+f.target+'/enroll',{userIds:[f.id],from:sid()});break
    case '安排补交': await post('/'+sid()+'/makeup',{userId:f.user_id,lessonId:f.id,deadline:new Date(f.date).getTime()});break
    case '学生账号':
      await api('/lab-api/local/students/'+f.id,{method:'PATCH',body:f})
      if (f.password) await api('/lab-api/admin/users/'+f.id+'/reset-password',{method:'POST',body:{password:f.password}})
      break
  }
}
function removeSection(){
  const {term,name}=group.value
  if(confirm(`永久删除「${term} · ${name}」？\n本班名单、公告、课件、个人及团队作业、提交和批改记录将被删除，无法恢复。\n师生账号及个人工作区保留，班内团队将归档并停用团队密钥。`))
    send(deleteSection,'已删除班级')
}
async function deleteSection(){
  const {id,term,name}=group.value
  await api('/lab-api/sections/'+id,{method:'DELETE',body:{term,name}})
}
function archive(){
  const archived=!group.value.archived
  if(!confirm(archived?'确认归档班级？课件和作业将只读，班内团队将归档并停止使用团队密钥。':'恢复教学和随班归档的团队？团队密钥不会自动重新启用。')) return
  send(()=>post('/'+sid()+'/archive',{archived}),archived?'已归档':'已恢复教学')
}
function removeStudent(){
  if(!confirm('永久删除演示账号、工作区及提交记录？')) return
  send(()=>api('/lab-api/local/students/'+form.value.id,{method:'DELETE'}),'已删除')
}
</script>
<template>
<main class="dashboard school">
  <div class="school-head">
    <div><p class="eyebrow">TEACHING SECTIONS</p><h1>{{admin?'教学班管理':'班级成员'}}</h1></div>
    <div class="bar">
      <AdminAnnouncement v-if="admin" @notify="(...args)=>emit('notify',...args)"/>
      <button v-if="admin" class="button primary compact" @click="open('班级设置',{term:group?.term||''})">＋ 新建班级</button>
    </div>
  </div>
  <div class="switch-tabs">
    <button :class="{on:tab==='roster'}" @click="tab='roster'">班级与学生</button>
    <button v-if="admin" :class="{on:tab==='teachers'}" @click="tab='teachers'">教师账号</button>
    <button v-if="admin && demo" :class="{on:tab==='logs'}" @click="tab='logs';load()">操作记录</button>
  </div>
  <section v-if="tab==='teachers'" class="sheet">
    <div class="school-head"><h2>任课教师</h2><button class="button primary compact" @click="open('教师账号')">＋ 新建教师</button></div>
    <p class="muted">在班级设置中勾选任课教师。同班教师拥有相同的教学权限。</p>
    <div v-for="u in teachers" :key="u.id" class="person"><strong>{{u.displayName}}</strong><span>{{u.username}}</span>
      <span>{{groups.filter(g=>g.staff.some(t=>t.id===u.id)).map(g=>g.name).join('、')||'未分配'}}</span>
      <span>{{u.disabled?'已停用':'正常'}}</span><button @click="open('教师账号',u)">管理账号</button>
    </div>
  </section>
  <section v-else-if="tab==='logs'" class="sheet"><h2>最近操作</h2>
    <details v-for="(log,i) in logs" :key="i" class="school-log"><summary>{{formatTime(log.created_at)}}　{{log.display_name}}　{{log.action}}</summary>{{log.details}}</details>
  </section>
  <template v-else-if="group">
    <section class="sheet">
      <div class="school-head"><h2>{{group.name}} <small>{{group.term}}</small></h2>
        <div class="bar">
          <button v-if="admin && !group.archived" @click="open('班级设置',group)">班级设置</button>
          <button v-if="admin" :disabled="busy" @click="archive">{{group.archived?'恢复教学':'归档班级'}}</button>
          <button @click="emit('navigate','course',group.id)">进入课程 →</button>
        </div>
      </div>
      <p>{{group.description}}</p>
      <div v-if="!group.archived" class="bar"><input v-model="notice" maxlength="3000" placeholder="输入本班公告，清空后保存可撤下" aria-label="班级公告" style="flex:1">
        <button class="button secondary compact" :disabled="busy" @click="send(()=>post('/'+sid()+'/announcement',{text:notice}))">保存公告</button>
      </div>
    </section>
    <p v-if="loading" class="muted">正在读取学生名单…</p>
    <section v-else class="sheet">
      <div class="school-head"><h2>学生名单 <small>{{filtered.length}} 人</small></h2>
        <div class="bar">
          <input v-model="search" type="search" placeholder="搜索姓名或账号" aria-label="搜索学生">
          <template v-if="admin && !group.archived">
            <button class="button secondary compact" @click="open('加入已有账号')">加入已有账号</button>
            <button class="button primary compact" @click="open('创建学生')">＋ 创建学生</button>
          </template>
        </div>
      </div>
      <div v-for="u in filtered" :key="u.id" class="person">
        <strong>{{u.displayName}}</strong><span>{{u.username}}</span><span>{{u.team||'未组队'}}</span><span>{{u.disabled?'已停用':'正常'}}</span>
        <div class="bar" v-if="admin && !group.archived"><button v-if="demo" @click="open('学生账号',u)">账号</button><button @click="open('转班',u)">转班</button></div>
        <div class="makeups" v-if="exemptions.some(e=>e.user_id===u.id)">
          转入前免交任务
          <button v-for="e in exemptions.filter(e=>e.user_id===u.id)" :key="e.id" :disabled="!!group.archived" @click="open('安排补交',e)">{{e.title}} · 安排补交</button>
        </div>
      </div>
      <p v-if="!filtered.length" class="muted">没有符合条件的学生。</p>
      <details v-if="students.some(u=>u.leftAt)"><summary>查看转出记录</summary><p v-for="u in students.filter(u=>u.leftAt)" :key="u.leftAt+':'+u.id">{{u.displayName}} · {{u.username}} · {{formatTime(u.leftAt)}} 转出</p></details>
    </section>
  </template>
  <section v-else-if="admin && !loading" class="sheet">
    <h2>{{teachers.length ? '为任课教师创建班级' : '创建第一位任课教师'}}</h2>
    <p v-if="teachers.length">已有 {{teachers.length}} 位教师。新建班级时可勾选任课教师，之后就能为本班创建学生账号。</p>
    <p v-else>教师可以负责多个班级。你也可以先建班，在「班级设置」中补充任课教师。</p>
    <button v-if="!teachers.length" class="button primary compact" @click="open('教师账号')">＋ 新建教师</button>
    <button v-else class="button secondary compact" @click="tab='teachers'">查看教师账号</button>
  </section>
  <p v-else-if="!admin" class="sheet">暂未分配班级。</p>
  <div v-if="modal" class="modal-backdrop">
    <form role="dialog" :aria-label="modal" class="modal-card class-form" @submit.prevent="send(submit)">
      <button class="modal-close" type="button" :disabled="busy" @click="modal=''">×</button>
      <h2>{{modal}}</h2>
      <template v-if="modal==='班级设置'">
        <label>学期<input required v-model.trim="form.term" maxlength="40" list="terms" placeholder="例如 2027春季"></label>
        <datalist id="terms"><option v-for="term in Array.from(new Set(groups.map(g=>g.term)))" :key="term">{{term}}</option></datalist>
        <label>班级名称<input v-model.trim="form.name" required maxlength="60"></label>
        <label>上课时间<input v-model.trim="form.schedule" maxlength="120"></label>
        <label>上课地点<input v-model.trim="form.location" maxlength="120"></label>
        <label>班级简介<textarea v-model="form.description" maxlength="1000"></textarea></label>
        <strong>任课教师 · 可多选</strong>
        <p v-if="!teachers.length">可先建班，添加教师账号后再分配。</p>
        <label v-for="t in teachers" :key="t.id" class="pick"><input v-model="form.staff" type="checkbox" :value="t.id">{{t.displayName}} · {{t.username}} {{t.disabled?'已停用':''}}</label>
      </template>
      <template v-else-if="modal==='教师账号' || modal==='学生账号'">
        <label>账号<input v-model.trim="form.username" :disabled="!!form.id" required></label>
        <label>姓名<input v-model.trim="form.displayName" maxlength="50" required></label>
        <label>{{form.id?'重置密码（留空不改）':'初始密码'}}<input type="password" autocomplete="new-password" :required="!form.id" minlength="8" maxlength="128" v-model="form.password"></label>
        <label v-if="modal==='学生账号'">模型周额度（演示）<input type="number" v-model.number="form.weekly" min="0" required></label>
        <label v-if="form.id" class="pick"><input type="checkbox" v-model="form.disabled">停用账号</label>
        <button v-if="modal==='学生账号'" type="button" class="danger-text" @click="removeStudent">删除演示账号</button>
      </template>
      <template v-else-if="modal==='创建学生'">
        <p>将直接加入 {{group.term}} · {{group.name}}。粘贴 Excel 名单或导入 CSV，每行填写账号、姓名、可选密码，留空自动生成密码。每批最多 200 人。</p>
        <input type="file" accept=".csv,.txt,.tsv" @change="async e=>{if(e.target.files[0])batch=await e.target.files[0].text()}">
        <textarea v-model="batch" required rows="7" placeholder="20270001,张三&#10;20270002,李四"></textarea>
      </template>
      <template v-else-if="modal==='账号已创建'">
        <p>请及时保存初始密码。关闭后将不再显示。</p>
        <div v-for="u in created" :key="u.id">{{u.displayName}} · {{u.username}} · <code>{{u.password}}</code></div>
        <button type="button" class="button primary" @click="download">下载账号 CSV</button>
      </template>
      <template v-else-if="modal==='加入已有账号'">
        <p>仅显示 {{group.term}} 尚未分班的学生。已入班学生请从原班转入。</p>
        <label v-for="u in available" :key="u.id" class="pick"><input type="checkbox" v-model="selected" :value="u.id">{{u.displayName}} · {{u.username}}</label>
      </template>
      <template v-else-if="modal==='转班'">
        <p>将 {{form.displayName}} 转出 {{group.name}}，原班提交记录保留。转入前已发布的作业默认免交，教师可另行安排补交。</p>
        <p v-if="form.team" class="form-error">请先在团队管理中将该同学移出 {{form.team}}。</p>
        <p v-if="!targets.length">本学期没有其他可转入的教学班。</p>
        <select required v-model="form.target"><option v-for="g in targets" :key="g.id" :value="g.id">{{g.name}}</option></select>
      </template>
      <label v-else-if="modal==='安排补交'">{{form.title}} · 补交截止时间<input type="datetime-local" required v-model="form.date"></label>
      <p v-if="error" class="form-error" role="alert">{{error}}</p>
      <div class="bar">
        <button v-if="admin && modal==='班级设置' && form.id && form.id===group?.id" type="button" class="button secondary danger-text" style="margin-right:auto" :disabled="busy" @click="removeSection">删除班级</button>
        <button type="button" class="button secondary" :disabled="busy" @click="modal=''">关闭</button>
        <button v-if="modal!=='账号已创建'" class="button primary" :disabled="busy || (modal==='转班' && (!!form.team || !form.target)) || (modal==='加入已有账号'&&!selected.length)">{{busy?'正在处理…':'确认保存'}}</button></div>
    </form>
  </div>
</main>
</template>
