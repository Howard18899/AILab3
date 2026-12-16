import { config } from './config.js'

function textValue(value) {
  return String(value ?? '').replaceAll('<@', '＜@')
}

function limitText(value, maxBytes = 2048) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (const character of value) {
    bytes += Buffer.byteLength(character, 'utf8')
    if (bytes > maxBytes - 3) break
    result += character
  }
  return `${result}…`
}

function dateTime(value) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}

// One attempt per newly saved request. Never propagate webhook errors to students
// or log upstream error messages, which may contain the secret webhook URL.
export async function notifyStudentRequest(type, { user, request, lesson }) {
  if (!config.wecomWebhookUrl) return
  const context = `${type} request=${request.id}`
  try {
    const lines = [
      `【课程实验室 ${type === 'extension' ? '作业延期申请' : '额度申请'}】`,
      `申请编号：${request.id}`,
      `学生：${textValue(user.display_name)}（${textValue(user.username)}）`
    ]
    if (type === 'extension') {
      lines.push(
        `课次：${textValue(lesson.title)}`,
        `申请延期：${request.requested_hours} 小时`,
        `当前截止：${dateTime(request.base_deadline_at)}（北京时间）`,
        `申请截止：${dateTime(request.requested_deadline_at)}（北京时间）`,
        '状态：待人工审核'
      )
    } else {
      lines.push(`申请次数：第 ${request.request_number} 次`)
      if (request.status === 'scheduled') {
        lines.push(`申请额度：${request.requested_amount}`, `状态：系统预计于 ${dateTime(request.due_at)}（北京时间）自动处理`)
      } else {
        lines.push('状态：待人工审核')
      }
    }
    lines.push(`提交时间：${dateTime(request.created_at)}（北京时间）`)
    if (config.publicOrigin) lines.push(`管理入口：${config.publicOrigin.replace(/\/$/u, '')}/`)
    lines.push(`申请理由：${textValue(request.reason)}`)
    const response = await fetch(config.wecomWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: limitText(lines.join('\n')) } }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error'
    })
    if (!response.ok) {
      console.error(`[wecom notification] ${context} HTTP ${response.status}`)
      return
    }
    const result = await response.json()
    if (result?.errcode !== 0) {
      const code = Number.isSafeInteger(result?.errcode) ? result.errcode : 'invalid_response'
      console.error(`[wecom notification] ${context} errcode=${code}`)
    }
  } catch {
    console.error(`[wecom notification] ${context} 推送失败（网络、超时或响应异常）`)
  }
}
