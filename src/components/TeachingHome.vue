<script setup>
import { computed, inject, ref } from 'vue'
import { formatTime } from '../api.js'
defineProps({user:Object})
const emit=defineEmits(['navigate','refresh'])
const groups=inject('groups'), admin=inject('admin')
const history=ref(false)
const term=ref('')
const terms=computed(()=>[...new Set(groups.value.map(s=>s.term))])
const rows=computed(()=>groups.value.filter(g=>!!g.archived===history.value && (!term.value || g.term===term.value)))
const total=key=>rows.value.reduce((sum,g)=>sum+g[key],0)
const due=computed(()=>rows.value.flatMap(s=>s.upcoming.map(item=>({...item,section:s}))).sort((a,b)=>a.deadline-b.deadline).slice(0,6))
function rate(g){return g.expected?Math.round(100*g.done/g.expected):0}
</script>
<template>
<main class="dashboard school">
  <div class="school-head">
    <div><p class="eyebrow">TEACHING OVERVIEW</p><h1>教学概览</h1></div>
    <div class="bar">
      <select v-model="term" aria-label="学期"><option value="">全部学期</option><option v-for="t in terms" :key="t">{{t}}</option></select>
      <button class="button secondary compact" @click="emit('refresh')">刷新</button>
      <button class="button primary compact" @click="emit('navigate','manage')">{{admin?'管理教学班':'查看成员'}}</button>
    </div>
  </div>
  <div class="totals">
    <div><span>{{ history?'归档班级':'在授班级' }}</span><strong>{{rows.length}}</strong></div>
    <div><span>在册学生</span><strong>{{total('count')}}</strong></div>
    <div><span>待审批延期</span><strong>{{total('pending')}}</strong></div>
    <div><span>待评阅作业</span><strong>{{total('reviews')}}</strong></div>
  </div>
  <div class="school-columns">
    <section>
      <div class="school-head"><h2>{{admin?'全部教学班':'我的教学班'}}</h2>
        <div class="switch-tabs"><button :class="{on:!history}" @click="history=false">教学中</button><button :class="{on:history}" @click="history=true">已归档</button></div>
      </div>
      <p v-if="!rows.length" class="sheet">暂无{{history?'已归档':'在授'}}班级。{{admin&&!history?'可从教学班管理新建班级。':''}}</p>
      <article v-for="g in rows" :key="g.id" class="sheet school-card">
        <div class="school-head"><div><small>{{g.term}} · {{g.count}} 人 · 已发布 {{g.lessons}} 课</small><h2>{{g.name}}</h2></div>
          <button class="button secondary compact" @click="emit('navigate','course',g.id)">进入课程 →</button>
        </div>
        <p>{{g.schedule || '时间待定'}}　{{g.location}}　{{g.staff.map(t=>t.displayName).join('、') || '未指定教师'}}</p>
        <p v-if="g.description" class="muted">{{g.description}}</p>
        <div class="meter-label"><span>个人作业提交率 · {{g.done}} / {{g.expected}}</span><b>{{g.expected?rate(g)+'%':'暂无作业'}}</b></div>
        <div class="meter"><i :style="{width:rate(g)+'%'}"></i></div>
        <div class="bar"><button @click="emit('navigate','manage',g.id)">班级成员</button><button @click="emit('navigate','teamwork',g.id)">班内团队</button><button v-if="g.pending" @click="emit('navigate','course',g.id)">{{g.pending}} 条延期申请</button></div>
      </article>
    </section>
    <aside>
      <h2>{{history?'历史记录':'近期截止'}}</h2>
      <div class="sheet upcoming">
        <p v-if="history">归档后仍可查阅课件、已交作业和评语。需要继续教学时，由管理员恢复班级。</p>
        <template v-else>
          <p v-if="!due.length">暂无即将截止的个人作业。</p>
          <button v-for="item in due" :key="item.id" @click="emit('navigate','course',item.section.id)">
            <small>{{formatTime(item.deadline)}}　{{item.section.name}}</small>
            <strong>{{item.title}} <span>↗</span></strong>
          </button>
        </template>
      </div>
      <p class="school-note">提交率按应交人次统计，免交任务不计入。待评阅统计最新版本还没有教师评语的作业。</p>
    </aside>
  </div>
</main>
</template>