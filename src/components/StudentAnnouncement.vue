<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../api.js'
import AnnouncementBanner from './AnnouncementBanner.vue'

const html = ref('')
let pollTimer
const controller = new AbortController()

async function refresh() {
  try {
    const result = await api('/lab-api/announcement', { signal: controller.signal })
    html.value = result.announcement.html
  } catch (error) {
    if (error.status === 401) html.value = ''
  } finally {
    if (!controller.signal.aborted) pollTimer = setTimeout(refresh, 30_000)
  }
}

onMounted(refresh)
onBeforeUnmount(() => {
  controller.abort()
  clearTimeout(pollTimer)
})
</script>

<template>
  <AnnouncementBanner :html="html" />
</template>
