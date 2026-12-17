export let sectionId = null
export function selectSection(id) { sectionId = id }
export function scoped(path) {
  if (!sectionId || !path || !/^\/lab-api\/(admin\/)?(course|teams|teamwork|team-assignments|local)(\/|\?|$)/.test(path)) return path
  return path + (path.includes('?') ? '&' : '?') + 'sectionId=' + sectionId
}
export async function api(path, options = {}) {
  const response = await fetch(scoped(path), {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`)
    error.status = response.status
    error.code = data.code
    throw error
  }
  return data
}

export function formatTime(timestamp) {
  if (!timestamp) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).format(new Date(timestamp))
}
