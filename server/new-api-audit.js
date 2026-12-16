import { Worker } from 'node:worker_threads'

let queue = Promise.resolve()
let foregroundPending = 0
let backgroundWorker = null

function runWorker(windows, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./new-api-audit-worker.js', import.meta.url), {
      workerData: { windows, background: Boolean(options.background) }
    })
    if (options.background) backgroundWorker = worker
    let result
    let failure
    worker.on('message', (message) => {
      if (message.progress) options.onProgress?.(message.progress)
      if (message.result) result = message.result
      if (message.error) failure = new Error(message.error)
    })
    worker.once('error', (error) => { failure = error })
    worker.once('exit', (code) => {
      if (backgroundWorker === worker) backgroundWorker = null
      if (failure || code !== 0 || !result) reject(failure || new Error('对话整理工作线程异常退出'))
      else resolve({ ...result, counts: new Map(result.counts), studentRevisions: new Map(result.studentRevisions || []) })
    })
  })
}

export function exportNewApiAuditArchives(windows, outputRoot, options = {}) {
  // Serialize index writers; parsing and SQLite stay off the HTTP thread.
  options.onProgress?.({ stage: 'queued', completed: 0, total: 0 })
  if (!options.background) {
    foregroundPending += 1
    backgroundWorker?.postMessage('yield')
  }
  const task = queue.then(() => runWorker(windows, options))
  queue = task.catch(() => {})
  return task.finally(() => { if (!options.background) foregroundPending -= 1 })
}

export function startNewApiAuditWarmup(getWindows) {
  let stopped = false
  let timer
  const tick = async () => {
    try {
      if (!foregroundPending) {
        const windows = getWindows()
        if (windows.length) await exportNewApiAuditArchives(windows, null, { background: true })
      }
    } catch {
      console.warn('对话索引后台更新未完成，将自动重试')
    } finally {
      if (!stopped) timer = setTimeout(tick, 60_000).unref()
    }
  }
  timer = setTimeout(tick, 15_000).unref()
  return () => { stopped = true; clearTimeout(timer) }
}
