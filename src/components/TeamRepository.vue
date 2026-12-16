<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, formatTime } from '../api.js'

const emit = defineEmits(['notify', 'revoked'])
const state = ref(null)
const busy = ref(false)
const error = ref('')
const selected = ref([])
const message = ref('')
const preview = ref(null)
const commitPreview = ref(null)
const mergedText = ref('')
const backupPath = ref('')
const allSelected = computed(() => state.value?.changes?.length && selected.value.length === state.value.changes.length)
const remoteHeadShort = computed(() => state.value?.remoteHead?.slice(0, 8) || '暂无')
const pushDisabledReason = computed(() => {
  if (busy.value) return '正在处理上一项操作，请稍候…'
  if (state.value?.behind) return '队友有新版本：先点击“获取队友更新（pull）”，处理完冲突后再分享'
  if (!state.value?.ahead) return '保存版本后，即可分享给队友。'
  return ''
})
function isUnpushed(commit) {
  return state.value?.unpushed?.includes(commit.id)
}
function isRemoteHead(commit) {
  return commit.id === state.value?.remoteHead
}

function accept(result) {
  state.value = result
  selected.value = (result.changes || []).map((file) => file.path)
  preview.value = null
  commitPreview.value = null
  if (result.backupPath) backupPath.value = result.backupPath
}
async function refresh() {
  busy.value = true
  error.value = ''
  try { accept(await api('/lab-api/teamwork/git/status')) }
  catch (failure) {
    error.value = failure.message
    if (failure.code === 'TEAMWORK_DISABLED') emit('revoked')
  } finally { busy.value = false }
}
async function operate(action, extra = {}) {
  if (action === 'abort' && !window.confirm('取消本次合并？当前文件会先备份，再恢复到合并前。')) return
  busy.value = true
  error.value = ''
  try {
    accept(await api(`/lab-api/teamwork/git/${action}`, { method: 'POST', body: { token: state.value?.token, ...extra } }))
    if (action === 'commit') message.value = ''
    const copy = { prepare: '团队目录准备好了', commit: '已保存在你的工作区，尚未分享', push: '已分享给全队', pull: state.value.merging ? '有内容需要你确认，请处理下方冲突' : '已获取队友更新', resolve: '已保存这个文件的处理结果', finish: '合并版本已保存，点击“分享给队友”完成同步', abort: '已取消合并，当前文件副本已保留' }
    emit('notify', copy[action])
  } catch (failure) {
    error.value = failure.message
    if (failure.code === 'TEAMWORK_DISABLED') emit('revoked')
    // Keep the error visible while reconciling the actual result of a failed/uncertain write.
    try { accept(await api('/lab-api/teamwork/git/status')) } catch {}
  } finally { busy.value = false }
}
async function inspect(path) {
  busy.value = true
  try {
    preview.value = await api(`/lab-api/teamwork/git/diff?path=${encodeURIComponent(path)}`)
    mergedText.value = preview.value.current?.text || ''
  } catch (failure) { error.value = failure.message }
  finally { busy.value = false }
}
async function inspectCommit(commit) {
  busy.value = true
  error.value = ''
  try {
    commitPreview.value = await api(`/lab-api/teamwork/git/commit/${commit.id}`)
    preview.value = null
  } catch (failure) { error.value = failure.message }
  finally { busy.value = false }
}
function resolve(choice) {
  operate('resolve', { path: preview.value.path, choice, text: mergedText.value, token: preview.value.token })
}
function closeCommitPreview() {
  commitPreview.value = null
}
function handleKeydown(event) {
  if (event.key === 'Escape' && commitPreview.value) closeCommitPreview()
}
onMounted(() => {
  refresh()
  window.addEventListener('keydown', handleKeydown)
})
onBeforeUnmount(() => window.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <section class="team-card team-repository">
    <div class="team-heading"><div><h2>一起开发</h2><p class="team-workspace-path">工作目录 <code>/workspace/course/group-work/homework</code></p></div><button class="button secondary compact" :disabled="busy" @click="refresh">{{ busy ? '处理中…' : '刷新状态' }}</button></div>
    <p v-if="!state && !error" class="muted">正在读取工作区状态…</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="backupPath" class="team-notice">旧文件已保留在 <code>{{ backupPath }}</code></p>
    <template v-if="state && !state.ready">
      <div class="team-prepare"><h3>先准备你的团队工作目录</h3><p>每个人都有独立副本。准备后在编辑器中修改，保存版本并分享，队友才能获取你的成果。</p><div class="team-actions"><button class="button primary" :disabled="busy" @click="operate('prepare')">准备团队目录</button><button class="button secondary" :disabled="busy" @click="operate('prepare', { backupPrevious: true })">换队了？保留旧目录并准备</button></div></div>
    </template>
    <template v-if="state?.ready">
      <div class="team-repository-stats" aria-label="同步状态"><span><strong>{{ state.changes.length }}</strong> 待保存文件</span><span><strong>{{ state.ahead }}</strong> 待分享版本</span><span><strong>{{ state.behind }}</strong> 待获取版本</span><span v-if="!state.ahead && !state.behind && !state.changes.length && !state.merging" class="is-synced">已与团队同步</span><span v-if="state.merging" class="is-merging">正在合并</span></div>
      <template v-if="!state.merging">
        <div v-if="state.changes.length" class="team-files">
          <div class="team-heading"><h3>保存本次修改</h3><label class="team-checkbox"><input type="checkbox" :checked="allSelected" @change="selected = $event.target.checked ? state.changes.map(file => file.path) : []">选择全部变化</label></div>
          <div class="team-changed-files">
          <div v-for="file in state.changes" :key="file.path" class="team-file-row"><label class="team-checkbox"><input v-model="selected" type="checkbox" :value="file.path"><span>{{ file.path }}</span></label><span>{{ file.status.includes('D') ? '删除' : file.status === '??' || file.status.includes('A') ? '新增' : '修改' }}</span><button class="text-button" :disabled="busy" @click="inspect(file.path)">查看变化</button></div>
          </div>
          <div class="team-commit-compose"><label>这次完成了什么？<input v-model="message" maxlength="200" placeholder="例如：完成首页和团队介绍"></label><button class="button primary" :disabled="busy || !selected.length || !message.trim()" @click="operate('commit', { paths: selected, message })">保存版本（commit）</button></div>
          <p class="muted">获取更新前，请先保存全部变化。保存版本不会自动分享。</p>
        </div>
        <div class="team-sync-actions"><div class="team-actions"><button class="button secondary" :disabled="busy || !!state.changes.length" @click="operate('pull')">获取队友更新（pull）</button><button class="button primary" :disabled="Boolean(pushDisabledReason)" :title="pushDisabledReason || '把已保存的版本分享给队友'" :aria-describedby="pushDisabledReason ? 'push-help' : undefined" @click="operate('push')">分享给队友（push）</button></div><p v-if="pushDisabledReason" id="push-help" class="team-action-hint">{{ pushDisabledReason }}</p></div>
      </template>
      <template v-else>
        <h3>确认如何合并队友的修改</h3><p>双方修改都已保留。逐个处理文件，全部完成后保存合并版本。</p>
        <div v-for="path in state.conflicts" :key="path" class="team-file-row"><code>{{ path }}</code><button class="button secondary compact" :disabled="busy" @click="inspect(path)">处理冲突</button></div>
        <div class="team-actions"><button class="button primary" :disabled="busy || !!state.conflicts.length" @click="operate('finish')">保存合并版本</button><button class="button secondary" :disabled="busy" @click="operate('abort')">取消本次合并</button></div>
      </template>
      <section v-if="preview" class="team-preview">
        <div class="team-heading"><h3>{{ preview.path }}</h3><button class="text-button" @click="preview = null">关闭预览</button></div>
        <template v-if="preview.ours">
          <div class="team-columns"><article><h4>你的版本</h4><p v-if="preview.ours.missing">你删除了这个文件</p><p v-else-if="preview.ours.binary">二进制或大文件，不能显示文本</p><pre v-else>{{ preview.ours.text }}</pre><button class="button secondary" :disabled="busy" @click="resolve('ours')">{{ preview.ours.missing ? '采用你的删除' : '保留你的版本' }}</button></article><article><h4>队友的版本</h4><p v-if="preview.theirs.missing">队友删除了这个文件</p><p v-else-if="preview.theirs.binary">二进制或大文件，不能显示文本</p><pre v-else>{{ preview.theirs.text }}</pre><button class="button secondary" :disabled="busy" @click="resolve('theirs')">{{ preview.theirs.missing ? '采用队友的删除' : '保留队友的版本' }}</button></article></div>
          <label v-if="!preview.ours.binary && !preview.theirs.binary">或者编辑最终内容<span class="muted">结合上面两侧的内容修改，删除 &lt;&lt;&lt;&lt;&lt;&lt;&lt;、=======、&gt;&gt;&gt;&gt;&gt;&gt;&gt; 分隔标记。</span><textarea v-model="mergedText" rows="12" spellcheck="false"></textarea><button class="button primary" :disabled="busy" @click="resolve('edit')">使用编辑后的内容</button></label>
        </template>
        <template v-else><p v-if="preview.binary">此文件是二进制或较大文件，请在编辑器中查看。</p><pre v-else>{{ preview.text || '文件没有文本差异' }}</pre></template>
      </section>
      <details class="team-help"><summary>协作流程与目录说明</summary><ol class="team-guide"><li>在编辑器里完成修改</li><li>保存版本：留下一次完成记录</li><li>获取队友更新，再分享给队友</li></ol><p class="muted">每人使用独立副本，分享后队友才能获取。</p></details>
      <details><summary>我的版本记录 <span class="muted">{{ state.history.length }} 条</span></summary>
        <div class="team-history-list">
        <div class="team-history-summary"><span>远端 HEAD：<code>{{ remoteHeadShort }}</code></span><span v-if="state.unpushed?.length">有 {{ state.unpushed.length }} 个 commit 尚未分享</span><span v-else>本地版本已追上远端 HEAD</span></div>
        <div v-for="commit in state.history" :key="commit.id" class="team-history" :class="{ 'team-history-unpushed': isUnpushed(commit), 'team-history-remote-head': isRemoteHead(commit) }"><div class="team-history-title"><strong>{{ commit.message }}</strong><span v-if="isUnpushed(commit)" class="team-history-badge local">未分享</span></div><span class="team-history-meta">{{ commit.author }} · {{ formatTime(Number(commit.time) * 1000) }} · <button class="text-button team-history-hash" :disabled="busy" :title="`查看 ${commit.id.slice(0, 8)} 的 diff`" @click="inspectCommit(commit)">{{ commit.id.slice(0, 8) }}</button><span v-if="isRemoteHead(commit)" class="team-history-head-label">← 远端最新状态 HEAD</span></span></div>
        </div>
      </details>
      <Teleport to="body">
        <div v-if="commitPreview" class="team-modal-backdrop" role="presentation" @click.self="closeCommitPreview">
          <section class="team-commit-modal" role="dialog" aria-modal="true" aria-labelledby="team-commit-modal-title">
            <div class="team-heading"><div><h3 id="team-commit-modal-title">版本 {{ commitPreview.commit.slice(0, 8) }} 的 diff</h3><p class="muted">这是该 commit 保存时的版本变化。</p></div><button class="button secondary compact" @click="closeCommitPreview">关闭</button></div>
            <p v-if="commitPreview.binary" class="muted">这个版本包含二进制或较大的变化，无法完整显示文本。</p>
            <pre v-else>{{ commitPreview.text || '这个版本没有可显示的文件变化。' }}</pre>
          </section>
        </div>
      </Teleport>
    </template>
  </section>
</template>
