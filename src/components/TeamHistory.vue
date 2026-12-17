<script setup>
import {inject,onMounted,ref} from 'vue'
import {api,formatTime} from '../api.js'
const emit=defineEmits(['notify'])
const active=inject('active')
const history=ref(null)
const prefix='/lab-api/sections/'+active.value.id+'/team-history'
onMounted(async()=>{
  try {history.value=await api(prefix)}
  catch(e){emit('notify',e.message,'error')}
})
</script>
<template>
  <main class="dashboard school" v-if="history">
    <h1>{{history.name || '团队记录'}}</h1>
    <p>本班已归档，可查看归档时所在团队的小组作业和历史评语。</p>
    <p class="sheet" v-if="!history.assignments.length">暂无小组作业记录。</p>
    <article class="sheet" v-for="task in history.assignments" :key="task.id">
      <h2>{{task.title}}</h2><p>{{task.instructions}}</p>
      <p v-if="!task.submissions.length">无提交记录</p>
      <p v-for="s in task.submissions" :key="s.id"><a :href="prefix+'/'+s.id">下载 v{{s.version}} · {{formatTime(s.created_at)}}</a>　{{s.admin_note}}</p>
    </article>
  </main>
</template>