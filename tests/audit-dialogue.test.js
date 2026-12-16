import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactMessages, parseResponse, dialogueDeduplicator } from '../server/audit-dialogue.js'

const stream = (events) => events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]\r\n'

test('many streamed text deltas become one exact answer and interleaved tools remain distinct', () => {
  const events = Array.from({ length: 2000 }, () => ({ choices: [{ delta: { content: '片段' } }] }))
  events.push({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'a', function: { name: 'read', arguments: '{"path":' } },
    { index: 1, id: 'b', function: { name: 'write', arguments: '{"text":' } }
  ] } }] })
  events.push({ choices: [{ delta: { tool_calls: [
    { index: 1, function: { arguments: '"hello"}' } }, { index: 0, function: { arguments: '"a.txt"}' } }
  ] } }] })
  const parsed = parseResponse(stream(events))
  assert.equal(parsed.parts.length, 3)
  assert.equal(parsed.parts[0].text, '片段'.repeat(2000))
  assert.deepEqual(parsed.parts.slice(1).map((part) => [part.id, part.name, JSON.parse(part.input)]), [
    ['a', 'read', { path: 'a.txt' }], ['b', 'write', { text: 'hello' }]
  ])
  assert.ok(JSON.stringify(parsed).length < stream(events).length / 10)
})

test('Anthropic tool blocks and Responses final snapshots do not duplicate streaming content', () => {
  const anthropic = parseResponse(stream([
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '开始' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '结束' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'a', name: 'read', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"x"}' } }
  ]))
  assert.deepEqual(anthropic.parts, [{ type: 'text', text: '开始结束' }, { type: 'tool', id: 'a', name: 'read', input: '{"path":"x"}' }])
  const responses = parseResponse(stream([
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '回答' },
    { type: 'response.completed', response: { output: [{ content: [{ type: 'output_text', text: '回答' }] }] } }
  ]))
  assert.deepEqual(responses.parts, [{ type: 'text', text: '回答' }])
  const failed = parseResponse(stream([{ type: 'response.failed', response: { error: { message: 'failed' } } }]))
  assert.equal(failed.error.message, 'failed')
})

test('request tools, results and string input survive while system and media bodies are omitted', () => {
  const messages = compactMessages({ messages: [
    { role: 'system', content: 'secret' },
    { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'file contents' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'result', is_error: true }, { type: 'image', source: { data: 'base64' } }] }
  ] })
  assert.equal(messages.length, 3)
  assert.equal(messages[0].tools[0].name, 'read')
  assert.equal(messages[1].content, 'file contents')
  assert.equal(messages[1].toolCallId, 'a')
  assert.equal(messages[2].content[0].content, 'result')
  assert.equal(JSON.stringify(messages).includes('base64'), false)
  assert.deepEqual(compactMessages({ input: 'hello' }), [{ role: 'user', content: 'hello' }])
})

test('history prefixes reconstruct exactly, including branching, retries and separate export boundaries', () => {
  const compact = dialogueDeduplicator()
  const u = (content) => ({ role: 'user', content })
  const a = (content) => ({ role: 'assistant', content })
  const inputs = [[u('a')], [u('a'), a('b'), u('c')], [u('a'), a('b'), u('d')], [u('a'), a('b'), u('d')], [u('new')]]
  const full = new Map()
  const outputs = inputs.map((messages) => compact({ messages, reply: [{ type: 'text', text: 'x' }] }))
  outputs.forEach((record, index) => {
    const restored = [...(record.historyRef ? full.get(record.historyRef.recordId).slice(0, record.historyRef.messageCount) : []), ...record.messages]
    assert.deepEqual(restored, inputs[index])
    full.set(record.recordId, restored)
  })
  assert.equal(outputs[2].historyRef.messageCount, 2)
  assert.equal(outputs[3].messages.length, 0)
  assert.equal(outputs[4].historyRef, undefined)
  assert.equal(dialogueDeduplicator()({ messages: inputs[1] }).historyRef, undefined)
})
