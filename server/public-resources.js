import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import { config } from './config.js'
import { db, now } from './db.js'
import { safeName, streamUpload } from './course.js'

const publicResourceDir = path.join(config.dataDir, 'public-resources')
const maxUploadBytes = 100 * 1024 * 1024
fs.mkdirSync(publicResourceDir, { recursive: true, mode: 0o700 })

function view(row) {
  return { id: row.id, filename: row.filename, size: row.size, createdAt: row.created_at }
}

function resource(id) {
  return db.prepare('SELECT * FROM public_resources WHERE id = ?').get(Number(id))
}

function uploadName(req) {
  const raw = String(req.headers['x-file-name'] || '')
  try { return safeName(decodeURIComponent(raw), '') } catch { return '' }
}

export function publicResourceRouter({ auth, adminOnly, audit }) {
  const router = express.Router()

  router.get('/public-resources', (_req, res) => {
    const rows = db.prepare('SELECT * FROM public_resources ORDER BY created_at DESC, id DESC').all()
    res.json({ resources: rows.map(view), maxUploadBytes })
  })

  router.get('/public-resources/:id/download', (req, res) => {
    const row = resource(req.params.id)
    if (!row) return res.status(404).json({ error: '公共素材不存在' })
    const storedPath = path.join(publicResourceDir, row.stored_name)
    if (!fs.existsSync(storedPath)) return res.status(404).json({ error: '保存的文件已不存在' })
    res.download(storedPath, safeName(row.filename))
  })

  router.post('/admin/public-resources', auth, adminOnly, async (req, res) => {
    const filename = uploadName(req)
    if (!filename) return res.status(400).json({ error: '文件名无效' })
    const storedName = `${Date.now()}-${Math.random().toString(16).slice(2)}`
    const destination = path.join(publicResourceDir, storedName)
    const size = await streamUpload(req, destination, maxUploadBytes)
    try {
      const result = db.prepare(`INSERT INTO public_resources
        (filename, stored_name, size, created_by, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(filename, storedName, size, req.user.id, now())
      const row = resource(Number(result.lastInsertRowid))
      audit(req.user.id, 'admin.public_resource_uploaded', null, { resourceId: row.id, filename, size })
      res.status(201).json({ resource: view(row) })
    } catch (error) {
      fs.rmSync(destination, { force: true })
      throw error
    }
  })

  router.delete('/admin/public-resources/:id', auth, adminOnly, (req, res) => {
    const row = resource(req.params.id)
    if (!row) return res.status(404).json({ error: '公共素材不存在' })
    db.prepare('DELETE FROM public_resources WHERE id = ?').run(row.id)
    fs.rmSync(path.join(publicResourceDir, row.stored_name), { force: true })
    audit(req.user.id, 'admin.public_resource_deleted', null, { resourceId: row.id, filename: row.filename })
    res.json({ ok: true })
  })

  return router
}
