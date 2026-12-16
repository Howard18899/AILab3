import express from 'express'
import { getAnnouncement, updateAnnouncement } from './db.js'

export function announcementRouter({ auth, adminOnly, audit }) {
  const router = express.Router()

  router.get('/announcement', auth, (_req, res) => {
    res.json({ announcement: getAnnouncement() })
  })

  router.put('/admin/announcement', auth, adminOnly, (req, res) => {
    const html = req.body?.html
    if (typeof html !== 'string' || html.length > 10_000) {
      return res.status(400).json({ error: '公告内容必须是文本，且不能超过 10000 个字符' })
    }
    const announcement = updateAnnouncement(html.trim())
    audit(req.user.id, 'admin.announcement_updated', null, { length: announcement.html.length })
    res.json({ announcement })
  })

  return router
}
