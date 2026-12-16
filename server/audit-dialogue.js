import { createHash } from 'node:crypto'

function toolPart(tool) {
  return { type: 'tool', id: tool.call_id || tool.id || null, name: tool.name || tool.function?.name || null,
    input: tool.input ?? tool.arguments ?? tool.function?.arguments ?? null }
}

function content(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return value == null ? '' : JSON.stringify(value)
  return value.map((part) => {
    if (typeof part === 'string') return part
    if (!part || typeof part !== 'object') return String(part ?? '')
    if (['text', 'input_text', 'output_text'].includes(part.type)) return { type: 'text', text: String(part.text || '') }
    if (['tool_use', 'tool_call', 'function_call'].includes(part.type)) return toolPart(part)
    if (part.type === 'tool_result') return { type: 'tool_result', id: part.tool_use_id || null, content: content(part.content), isError: Boolean(part.is_error) }
    if (['image', 'image_url', 'input_image'].includes(part.type)) return { type: 'image', mediaType: part.media_type || part.source?.media_type || null }
    return part.text ? { type: 'text', text: String(part.text) } : { type: String(part.type || 'part') }
  })
}

export function compactMessages(body) {
  const source = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input
    : typeof body?.input === 'string' ? [{ role: 'user', content: body.input }] : []
  return source.filter((message) => message && !['system', 'developer'].includes(message.role)).map((message) => {
    if (message.type === 'function_call') return { role: 'assistant', content: [toolPart(message)] }
    if (message.type === 'function_call_output') return { role: 'tool', toolCallId: message.call_id || null, content: content(message.output) }
    return {
      role: String(message.role || 'user'),
      ...(message.name ? { name: String(message.name) } : {}),
      ...(message.tool_call_id ? { toolCallId: message.tool_call_id } : {}),
      ...(message.tool_calls ? { tools: message.tool_calls.map(toolPart) } : {}),
      content: content(message.content ?? message.text)
    }
  })
}

// Also compacts previously indexed records without fetching their raw payloads.
export function mergeReplyParts(parts = []) {
  const result = []
  for (const part of parts) {
    const previous = result.at(-1)
    if (part.type === 'text' && previous?.type === 'text') previous.text += part.text || ''
    else if (part.type === 'tool' && !part.id && !part.name && previous?.type === 'tool' && typeof part.input === 'string' && (previous.input == null || typeof previous.input === 'string')) {
      previous.input = (previous.input || '') + part.input
    } else result.push({ ...part })
  }
  return result
}

function responseParts(body) {
  const parts = []
  const add = (value) => {
    if (typeof value === 'string' && value) parts.push({ type: 'text', text: value })
    else if (Array.isArray(value)) for (const part of value) {
      if (['text', 'output_text'].includes(part?.type)) parts.push({ type: 'text', text: part.text || '' })
      if (['tool_use', 'tool_call'].includes(part?.type)) parts.push(toolPart(part))
    }
  }
  for (const choice of body?.choices || []) {
    const message = choice.message || choice.delta || choice
    add(message.content)
    add(choice.text)
    for (const tool of message.tool_calls || []) parts.push(toolPart(tool))
  }
  add(body?.content)
  for (const item of body?.output || []) {
    add(item.content)
    if (['function_call', 'tool_call'].includes(item.type)) parts.push(toolPart(item))
  }
  return mergeReplyParts(parts)
}

export function parseResponse(text) {
  try {
    const body = JSON.parse(text)
    return { format: 'json', parts: responseParts(body), error: body?.error || null }
  } catch {}
  const blocks = new Map()
  let error = null
  let finalParts = null
  const block = (key, type) => {
    if (!blocks.has(key)) blocks.set(key, type === 'tool' ? { type, id: null, name: null, input: '' } : { type, text: '' })
    return blocks.get(key)
  }
  const tool = (key, data, append = true) => {
    const part = block(key, 'tool')
    if (data.call_id || data.id) part.id = data.call_id || data.id
    if (data.name || data.function?.name) part.name = data.name || data.function.name
    const input = data.arguments ?? data.function?.arguments ?? data.input
    if (input != null && !(typeof input === 'object' && !Object.keys(input).length)) {
      part.input = append && typeof input === 'string' ? (typeof part.input === 'string' ? part.input : '') + input : input
    }
  }
  for (const event of text.split(/\r?\n\r?\n/)) {
    // Some archived streams omit blank event separators. Each JSON data line
    // is still a complete event in those archives.
    for (const line of event.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      let body
      try { body = JSON.parse(payload) } catch { continue }
      if (body.error) error = body.error
      for (const choice of body.choices || []) {
        const key = `chat:${choice.index || 0}`
        const delta = choice.delta || choice.message || {}
        if (typeof delta.content === 'string') block(key, 'text').text += delta.content
        for (const item of delta.tool_calls || []) tool(`${key}:tool:${item.index || 0}`, item)
      }
      if (body.type === 'content_block_start') {
        const item = body.content_block || {}
        if (item.type === 'tool_use') tool(`anthropic:${body.index}`, item, false)
        if (item.type === 'text') block(`anthropic:${body.index}`, 'text').text += item.text || ''
      } else if (body.type === 'content_block_delta') {
        const delta = body.delta || {}
        if (delta.type === 'text_delta') block(`anthropic:${body.index}`, 'text').text += delta.text || ''
        if (delta.type === 'input_json_delta') tool(`anthropic:${body.index}`, { input: delta.partial_json || '' })
      } else if (body.type === 'response.output_text.delta') {
        block(`responses:${body.output_index}:${body.content_index}`, 'text').text += body.delta || ''
      } else if (body.type === 'response.output_item.added' && body.item?.type === 'function_call') {
        tool(`responses:tool:${body.output_index}`, body.item, false)
      } else if (body.type === 'response.function_call_arguments.delta') {
        tool(`responses:tool:${body.output_index}`, { input: body.delta || '' })
      } else if (body.type === 'response.output_item.done' && body.item?.type === 'function_call') {
        tool(`responses:tool:${body.output_index}`, body.item, false)
      } else if (['response.completed', 'response.incomplete', 'response.failed'].includes(body.type)) {
        const complete = responseParts(body.response)
        if (complete.length) finalParts = complete
        error ||= body.response?.error || null
      }
    }
  }
  return { format: 'sse', parts: finalParts || mergeReplyParts([...blocks.values()]), error }
}

// One deduplicator per student AND export window. References only point backward
// within this file, never to another student's file or an earlier export.
export function dialogueDeduplicator() {
  const prefixes = new Map()
  let sequence = 0
  return (record) => {
    const messages = record.messages || []
    const hashes = []
    let hash = ''
    let reference = null
    let prefixLength = 0
    for (const [index, message] of messages.entries()) {
      hash = createHash('sha256').update(hash).update(JSON.stringify(message)).digest('hex')
      hashes.push(hash)
      if (prefixes.has(hash)) { reference = prefixes.get(hash); prefixLength = index + 1 }
    }
    const recordId = ++sequence
    // Bound memory on very large exports. Eviction only reduces deduplication.
    if (prefixes.size + hashes.length > 100_000) prefixes.clear()
    for (const value of hashes) prefixes.set(value, recordId)
    return { ...record, formatVersion: 3, recordId,
      ...(reference ? { historyRef: { recordId: reference, messageCount: prefixLength } } : {}),
      messages: messages.slice(prefixLength), reply: mergeReplyParts(record.reply) }
  }
}
