<script setup>
import { inject,onMounted,ref,watch } from 'vue'
import { api,scoped } from '../api.js'
const props=defineProps({team:Number,admin:Boolean,usage:Boolean})
const emit=defineEmits(['notify'])
const archived=inject('archived')
const quota=ref(null)
const items=ref([]),dir=ref(''),busy=ref(false)
async function load(path='') {
  try {
    if (props.usage) {
      quota.value=await api('/lab-api/local/usage')
    } else if (props.team) {
      const result=await api(props.admin?'/lab-api/admin/teams/'+props.team+'/repository':'/lab-api/teamwork/git/status')
      items.value=result.files.map(name=>({name}))
    } else {
      items.value=(await api('/lab-api/course/workspace?path='+encodeURIComponent(path))).entries
      dir.value=path
    }
  } catch(e){emit('notify',e.message,'error')}
}
async function upload(e) {
  busy.value=true
  try {
    for(const file of e.target.files) {
      const r=await fetch(scoped('/lab-api/local/team?name='+encodeURIComponent(file.name)),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file})
      if (!r.ok) throw new Error((await r.json()).error)
    }
    await load()
    emit('notify','已更新团队共享文件')
  } catch(err){emit('notify',err.message,'error')} finally{busy.value=false;e.target.value=''}
}
onMounted(()=>load())
watch(()=>props.team,()=>load())
</script>
<template>
<main v-if="usage" class="dashboard school">
  <div class="school-head"><div><p class="eyebrow">MODEL USAGE</p><h1>模型与用量</h1></div><button class="button secondary compact" @click="load()">刷新</button></div>
  <section v-if="quota" class="sheet">
    <h2>本周额度 · 演示数据</h2>
    <p>本机没有连接模型服务。用量为预设示例，额度跟随学生账号。</p>
    <div class="meter-label"><span>已用 {{quota.used}} / {{quota.weekly}}</span><b>剩余 {{Math.max(0,quota.weekly-quota.used)}}</b></div>
    <div class="meter"><i :style="{width:Math.min(100,100*quota.used/(quota.weekly||1))+'%'}"></i></div>
  </section>
</main>
<main v-else :class="team?'sheet':'dashboard school'">
  <div class="school-head"><h2>{{team?'团队共享文件':'实验工作区'}}</h2>
    <label v-if="team&&!admin&&!archived" class="button primary compact">上传共享文件<input type="file" :disabled="busy" multiple hidden @change="upload"></label>
  </div>
  <p>{{team?'演示使用本地共享目录模拟 Git。队长提交时保存完整文件快照。':'本地演示 · 在课程资料中上传作业，在这里浏览和下载文件。在线编辑器、终端和模型服务仅在正式环境中提供。'}}</p>
  <div class="sheet">
    <div class="bar"><button v-if="dir" @click="load(dir.split('/').slice(0,-1).join('/'))">← 上一级</button>
      <code v-if="!team">/workspace/{{dir}}</code><button @click="load(dir)">刷新</button></div>
    <p v-if="!items.length" class="muted">暂时没有文件。</p>
    <div v-for="item in items" :key="item.name" class="local-entry">
      <button v-if="item.type==='directory'" @click="load(item.path)">▸ {{item.name}}</button>
      <a v-else :href="scoped(team?'/lab-api/local/team/'+team+'?name='+encodeURIComponent(item.name):'/lab-api/local/files?path='+encodeURIComponent(item.path))">{{item.name}}　↓</a>
    </div>
  </div>
</main>
</template>