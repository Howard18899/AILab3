<script setup>
import { ref } from 'vue'
import { api } from '../api.js'

const props = defineProps({ user: Object, forced: Boolean })
const emit = defineEmits(['changed', 'cancel'])
const form = ref({ newPassword: '', confirmPassword: '' })
const error = ref('')
const busy = ref(false)

async function submit() {
  error.value = ''
  if (form.value.newPassword !== form.value.confirmPassword) {
    error.value = '两次输入的新密码不一致'
    return
  }
  busy.value = true
  try {
    const result = await api('/lab-api/auth/change-password', {
      method: 'POST',
      body: { newPassword: form.value.newPassword }
    })
    emit('changed', result.user)
  } catch (err) {
    error.value = err.message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="password-page">
    <form class="password-card" @submit.prevent="submit">
      <div class="step-number">{{ forced ? '01' : '↻' }}</div>
      <p class="overline">{{ forced ? '首次登录' : '账号安全' }}</p>
      <h1>{{ forced ? '先设置一个只有你知道的密码' : '修改我的密码' }}</h1>
      <p class="muted">{{ forced ? `请为 @${props.user.username} 设置新密码。保存后请用新密码登录。` : `正在修改 @${props.user.username} 的登录密码。保存后立即生效。` }}</p>
      <label><span>新密码</span><input v-model="form.newPassword" type="password" minlength="8" autocomplete="new-password" placeholder="至少 8 个字符" required></label>
      <label><span>再次输入新密码</span><input v-model="form.confirmPassword" type="password" minlength="8" autocomplete="new-password" required></label>
      <p v-if="error" class="form-error">{{ error }}</p>
      <div v-if="!forced" class="password-actions">
        <button type="button" class="button secondary" :disabled="busy" @click="emit('cancel')">取消</button>
        <button class="button primary" :disabled="busy">{{ busy ? '正在保存…' : '保存新密码' }}</button>
      </div>
      <button v-else class="button primary wide" :disabled="busy">{{ busy ? '正在保存…' : '保存并继续 →' }}</button>
    </form>
  </main>
</template>
