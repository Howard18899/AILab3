import express from 'express'
import { audit, db, findUserById, findUserByUsername, now, sessionUser } from './db.js'
import { hashPassword, normalizeUsername, validUsername } from './security.js'
import { check } from './sections.js'
import { transaction } from './teams.js'

function requireOwner(user) {
  check(user?.role === 'admin' && user.is_super_admin === 1 && !user.disabled && !user.must_change_password,
    '仅超级管理员可以管理管理员账号')
}

function ordinary(id) {
  const target = Number.isSafeInteger(Number(id)) && findUserById(Number(id))
  check(target && target.role === 'admin', '找不到该管理员', 404)
  check(!target.is_super_admin, '不能通过此入口修改超级管理员')
  return target
}

function initialHash(password) {
  check(typeof password === 'string' && password.trim() && password.length >= 8 && password.length <= 128,
    '初始密码需为 8–128 个字符', 400)
  return hashPassword(password)
}

export function administratorRouter() {
  const router = express.Router()
  router.use((req, _res, next) => {
    requireOwner(req.user)
    next()
  })

  router.get('/', (_req, res) => {
    const accounts = db.prepare(`SELECT id,username,display_name AS displayName,disabled,
      is_super_admin AS isSuperAdmin,must_change_password AS mustChangePassword,created_at AS createdAt
      FROM users WHERE role='admin' ORDER BY is_super_admin DESC,id DESC`).all()
    res.json({ accounts: accounts.map(a => ({...a, disabled: !!a.disabled,
      isSuperAdmin: !!a.isSuperAdmin, mustChangePassword: !!a.mustChangePassword})) })
  })

  router.post('/', async (req, res) => {
    const body = req.body || {}
    const username = normalizeUsername(body.username)
    const name = typeof body.displayName === 'string' && body.displayName.trim()
    check(typeof body.username === 'string' && validUsername(username), '请输入有效登录账号', 400)
    check(name && name.length <= 50, '姓名需为 1–50 个字符', 400)
    const hash = await initialHash(body.password)
    const id = transaction(() => {
      requireOwner(sessionUser(req.sessionToken))
      check(!findUserByUsername(username), '该登录账号已被使用', 409)
      const uid = Number(db.prepare(`INSERT INTO users
        (username,display_name,password_hash,role,must_change_password,created_at)
        VALUES(?,?,?,'admin',1,?)`).run(username,name,hash,now()).lastInsertRowid)
      audit(req.user.id, 'admin.account_created', uid)
      return uid
    })
    res.status(201).json({id})
  })

  router.post('/:id/reset-password', async (req, res) => {
    const {id} = ordinary(req.params.id)
    const hash = await initialHash(req.body?.password)
    transaction(() => {
      requireOwner(sessionUser(req.sessionToken))
      ordinary(id)
      db.prepare('UPDATE users SET password_hash=?,must_change_password=1 WHERE id=?').run(hash,id)
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id)
      audit(req.user.id, 'admin.account_password_reset', id)
    })
    res.json({ok:true})
  })

  router.patch('/:id', (req, res) => {
    const {id} = ordinary(req.params.id)
    const disabled = req.body?.disabled
    check(typeof disabled === 'boolean', '请选择启用或禁用', 400)
    transaction(() => {
      db.prepare('UPDATE users SET disabled=? WHERE id=?').run(Number(disabled),id)
      if (disabled) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id)
      audit(req.user.id, disabled ? 'admin.account_disabled' : 'admin.account_enabled', id)
    })
    res.json({ok:true})
  })

  router.delete('/:id', (req, res) => {
    const {id,username} = ordinary(req.params.id)
    check(req.body?.confirm === username, '请输入完整登录账号以确认删除', 400)
    transaction(() => {
      db.prepare("DELETE FROM users WHERE id=? AND role='admin' AND is_super_admin=0").run(id)
      audit(req.user.id, 'admin.account_deleted', null, {id,username})
    })
    res.json({ok:true})
  })
  return router
}
