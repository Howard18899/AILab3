<script setup>
import { computed } from 'vue'
import DOMPurify from 'dompurify'

const props = defineProps({ html: { type: String, default: '' } })
// Both the student banner and admin preview use this same rendering boundary.
const content = computed(() => {
  const fragment = DOMPurify.sanitize(props.html, {
    ALLOWED_TAGS: ['a', 'b', 'strong', 'i', 'em', 'u', 's', 'br', 'p', 'span', 'code', 'mark', 'small', 'sub', 'sup'],
    ALLOWED_ATTR: ['href', 'title', 'target', 'rel'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true
  })
  if (!fragment.textContent.trim()) return ''
  for (const link of fragment.querySelectorAll('a[target="_blank"]')) {
    link.rel = 'noopener noreferrer'
  }
  const container = document.createElement('div')
  container.append(fragment)
  return container.innerHTML
})
</script>

<template>
  <aside v-if="content" class="announcement-banner" aria-label="课程公告" role="status">
    <strong class="announcement-label">公告</strong>
    <div class="announcement-content" v-html="content"></div>
  </aside>
</template>

<style scoped>
.announcement-banner { display: flex; align-items: baseline; gap: 10px; padding: 9px max(24px, calc((100vw - 1240px) / 2)); color: #654719; background: #fff3d7; border-bottom: 1px solid #ead7ac; font-size: 13px; line-height: 1.6; }
.announcement-label { flex: 0 0 auto; font-size: 12px; }
.announcement-content { min-width: 0; overflow-wrap: anywhere; }
.announcement-content :deep(p) { display: inline; margin: 0; }
.announcement-content :deep(p + p)::before { content: ' '; white-space: pre-wrap; }
.announcement-content :deep(a) { color: #a8441e; text-decoration: underline; text-underline-offset: 3px; }
.announcement-content :deep(code) { padding: 1px 4px; background: #f5e5c3; border-radius: 3px; }
</style>
