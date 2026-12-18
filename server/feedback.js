import { createHmac, randomBytes } from 'node:crypto'
import express from 'express'
import { db, now } from './db.js'
import { check } from './sections.js'
import { transaction } from './teams.js'

const states = ['pending', 'processing', 'resolved']
const pageSize = 10
const mailboxKey = db.prepare("SELECT value FROM platform_settings WHERE key = 'FEEDBACK_MAILBOX_KEY'").get().value

// This private routing value stays server-side. Anonymous submissions contain
// no author ID and never enter a user-linked activity log.
function submitter(req, _res, next) {
  check(['student', 'teacher'].includes(req.user.role), '仅学生和任课教师可提交反馈')
  check(!req.user.must_change_password, '请先修改初始密码')
  req.mailbox = createHmac('sha256', mailboxKey).update(String(req.user.id)).digest('hex')
  next()
}

function inbox(req, admin) {
  const page = Number(req.query.page ?? 1)
  check(Number.isSafeInteger(page) && page > 0 && page <= 1000000, '页码无效', 400)
  const state = req.query.status
  check(state === undefined || states.includes(state), '反馈状态无效', 400)
  const where = admin ? (state ? 'WHERE f.status = ?' : '') : 'WHERE f.mailbox = ?'
  const params = admin ? (state ? [state] : []) : [req.mailbox]
  const { total } = db.prepare('SELECT count(*) total FROM feedback f ' + where).get(...params)
  const offset = (page - 1) * pageSize
  // Only the admin query selects the original text and the signed author's identity.
  const fields = admin ? ', f.content, f.version, u.username, u.display_name AS displayName' : ''
  const join = admin ? 'LEFT JOIN users u ON u.id=f.author_id AND f.anonymous=0' : ''
  const items = db.prepare(`SELECT f.id, f.status, f.created_at AS createdAt, f.anonymous ${fields}
    FROM feedback f ${join} ${where} ORDER BY f.created_at DESC, f.id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset)
  const replies = db.prepare('SELECT content, created_at AS createdAt FROM feedback_replies WHERE feedback_id=? ORDER BY id')
  for (const item of items) {
    item.anonymous = Boolean(item.anonymous)
    item.replies = replies.all(item.id)
  }
  return { items, total, pageSize }
}

export function feedbackRouter({ auth, adminOnly, audit }) {
  const router = express.Router()

  router.post('/feedback', auth, submitter, (req, res) => {
    const { content, anonymous = false } = req.body || {}
    check(typeof content === 'string' && content.trim() && content.length <= 2000, '请填写 1–2000 字的反馈', 400)
    check(typeof anonymous === 'boolean', '请选择是否匿名', 400)
    const createdAt = now()
    const recent = db.prepare('SELECT count(*) n FROM feedback WHERE mailbox=? AND created_at>?')
      .get(req.mailbox, createdAt - 60_000)
    check(recent.n < 5, '提交过于频繁，请稍后重试', 429)
    const id = randomBytes(6).toString('hex').toUpperCase()
    db.prepare('INSERT INTO feedback (id, mailbox, author_id, anonymous, content, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, req.mailbox, anonymous ? null : req.user.id, Number(anonymous), content.trim(), createdAt)
    res.status(201).json({ id })
  })

  router.get('/feedback/mine', auth, submitter, (req, res) => res.json(inbox(req, false)))
  router.get('/admin/feedback', auth, adminOnly, (req, res) => res.json(inbox(req, true)))

  router.patch('/admin/feedback/:id', auth, adminOnly, (req, res) => {
    const { status, version, reply = '' } = req.body || {}
    const { id } = req.params
    check(states.includes(status), '反馈状态无效', 400)
    check(Number.isSafeInteger(version) && version >= 0, '版本无效，请刷新', 400)
    check(typeof reply === 'string' && reply.length <= 2000, '回复请控制在 2000 字以内', 400)
    const message = reply.trim()
    transaction(() => {
      const current = db.prepare('SELECT status, version FROM feedback WHERE id=?').get(id)
      check(current, '反馈不存在', 404)
      check(current.version === version, '其他管理员刚刚更新了这条反馈，请刷新后再处理', 409)
      check(current.status !== status || message, '请修改处理状态或填写回复', 400)
      db.prepare('UPDATE feedback SET status=?, version=version+1 WHERE id=?').run(status, id)
      if (message) {
        db.prepare('INSERT INTO feedback_replies (feedback_id, content, created_at) VALUES (?,?,?)')
          .run(id, message, now())
      }
      audit(req.user.id, 'admin.feedback_updated', null, { feedbackId: id, status, replied: Boolean(message) })
    })
    res.json({ ok: true })
  })
  return router
}
