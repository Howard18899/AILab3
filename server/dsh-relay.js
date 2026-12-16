import crypto from 'node:crypto'
import express from 'express'

function keyId(req) {
  const authorization = String(req.headers.authorization || '')
  const apiKey = String(req.headers['x-api-key'] || '')
  const credential = authorization || apiKey
  return credential ? crypto.createHash('sha256').update(credential).digest('hex') : ''
}

function createLimiter(maxConcurrent, maxQueued) {
  const states = new Map()

  const drain = (id) => {
    const state = states.get(id)
    if (!state) return
    while (state.active < maxConcurrent && state.queue.length) {
      state.active += 1
      state.queue.shift()()
    }
    if (!state.active && !state.queue.length) states.delete(id)
  }

  return async (id) => {
    let state = states.get(id)
    if (!state) {
      state = { active: 0, queue: [] }
      states.set(id, state)
    }
    if (state.active < maxConcurrent) {
      state.active += 1
    } else {
      if (state.queue.length >= maxQueued) {
        const error = new Error('搜索任务过多，请稍后重试')
        error.status = 429
        throw error
      }
      await new Promise((resolve) => state.queue.push(resolve))
    }

    let released = false
    return () => {
      if (released) return
      released = true
      state.active -= 1
      drain(id)
    }
  }
}

function normalizedResponsesStream(body) {
  if (/"type"\s*:\s*"response\.completed"/u.test(body)) return body
  if (!/"type"\s*:\s*"response\.output_text\.annotation\.added"/u.test(body)) return body

  const separator = body.endsWith('\n') ? '' : '\n'
  const completed = {
    type: 'response.completed',
    response: { object: 'response', status: 'completed', output: [] }
  }
  return `${body}${separator}event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`
}

export function dshRelayRouter({ upstreamBaseUrl, maxConcurrent = 3, maxQueued = 24 }) {
  const router = express.Router()
  const acquire = createLimiter(maxConcurrent, maxQueued)

  router.post('/responses', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const id = keyId(req)
    if (!id) return res.status(401).json({ error: { message: '缺少模型中转凭据' } })

    let release
    try {
      release = await acquire(id)
      if (req.aborted || res.destroyed) return
      const controller = new AbortController()
      const abort = () => controller.abort()
      req.once('aborted', abort)
      res.once('close', abort)

      const headers = {
        'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
        'content-type': req.headers['content-type'] || 'application/json',
        accept: req.headers.accept || 'text/event-stream'
      }
      if (req.headers.authorization) headers.authorization = req.headers.authorization
      if (req.headers['x-api-key']) headers['x-api-key'] = req.headers['x-api-key']

      const upstream = await fetch(`${upstreamBaseUrl}/responses`, {
        method: 'POST',
        headers,
        body: req.body,
        signal: controller.signal
      })
      req.off('aborted', abort)

      res.status(upstream.status)
      for (const header of ['content-type', 'cache-control', 'retry-after', 'x-request-id']) {
        const value = upstream.headers.get(header)
        if (value) res.setHeader(header, value)
      }

      const body = await upstream.text()
      const contentType = upstream.headers.get('content-type') || ''
      const output = upstream.ok && contentType.includes('text/event-stream')
        ? normalizedResponsesStream(body)
        : body
      res.send(output)
    } catch (error) {
      if (res.headersSent) return res.end()
      if (error.name === 'AbortError') return res.end()
      res.status(error.status || 502).json({ error: { message: error.message || '搜索中转暂时不可用' } })
    } finally {
      release?.()
    }
  })

  return router
}
