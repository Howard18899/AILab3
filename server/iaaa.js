import crypto from 'node:crypto'
import net from 'node:net'
import express from 'express'
import { config } from './config.js'
import { audit, createSession, findUserByUsername, now } from './db.js'
import { randomToken, tokenHash } from './security.js'

const loginUrl = process.env.IAAA_LOGIN_URL || ''
const validationUrl = process.env.IAAA_VALIDATE_URL || ''
const flowCookie = 'vibe_iaaa_flow'
const flowLifetime = 10 * 60 * 1000

function redactProviderMessage(value, secrets) {
  if (typeof value !== 'string') return ''
  let message = value
  for (const secret of secrets.filter(Boolean)) {
    for (const variant of new Set([secret, encodeURIComponent(secret), new URLSearchParams({ v: secret }).toString().slice(2)])) {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
      message = message.replace(new RegExp(escaped, 'giu'), '[已隐藏]')
    }
  }
  return message
    .replace(/https?:\/\/[^\s<>"']+/giu, '[链接已隐藏]')
    .replace(/[A-Za-z0-9_%+/=.-]{24,}/gu, '[已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().slice(0, 240)
}

function validationFailure(result, secrets) {
  // The guide documents errMsg, but does not define a numeric error-code table.
  // Preserve that explanation after redacting credentials, signatures and URLs.
  const rawCode = String(result?.errCode ?? '')
  const code = /^(?:E)?\d{1,6}$/u.test(rawCode) ? rawCode : 'unknown'
  const message = redactProviderMessage(result?.errMsg, secrets)
  let reason = '认证服务拒绝了票据验证'
  if (typeof result?.success !== 'boolean') reason = '认证服务返回的结果格式异常'
  else if (/摘要|签名|鉴别码|校验码|msgAbs|md5|digest|signature/iu.test(message)) reason = '应用签名校验失败'
  else if (/\bIP\b|地址|remoteAddr/iu.test(message)) reason = '认证服务拒绝了请求地址'
  else if (/appId|应用|application/iu.test(message)) reason = '应用标识或授权校验失败'
  else if (/过期|失效|无效|token|票据|expired|invalid/iu.test(message)) reason = '票据无效或已过期'
  return { code, reason, providerMessage: message }
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/gu, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character])
}

function page(res, status, title, message) {
  // Render all messages as text, including the redacted provider explanation.
  res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  return res.status(status).type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · 课程实验室</title></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/auth/iaaa/jump">重新进行统一认证</a></p><p><a href="/">返回 课程实验室</a></p></main></body></html>`)
}

export function iaaaRouter({ cookieOptions, fetchImpl = fetch }) {
  const router = express.Router()
  const pending = new Map()
  const flowOptions = () => ({
    httpOnly: true,
    secure: config.iaaaCallbackUrl.startsWith('https://'),
    sameSite: 'lax',
    path: '/auth/iaaa',
    maxAge: flowLifetime
  })
  const prune = () => {
    for (const [key, flow] of pending) {
      if (flow.expiresAt <= now()) pending.delete(key)
    }
  }

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (!config.iaaaAppId || !config.iaaaAppKey || !config.iaaaCallbackUrl || !loginUrl || !validationUrl) {
      return page(res, 503, '统一认证暂未启用', '请联系平台管理员完成统一认证配置。')
    }
    next()
  })

  router.get('/jump', (req, res) => {
    prune()
    if (pending.size >= 5000) {
      return page(res, 503, '登录请求较多', '请稍后重试。')
    }
    const nonce = randomToken()
    pending.set(tokenHash(nonce), { expiresAt: now() + flowLifetime })
    res.cookie(flowCookie, nonce, flowOptions())

    const target = new URL(loginUrl)
    target.searchParams.set('appID', config.iaaaAppId)
    // Keep the registered callback exact: dynamic parameters require IAAA registration.
    target.searchParams.set('redirectUrl', config.iaaaCallbackUrl)
    return res.redirect(302, target.href)
  })

  router.get('/callback', async (req, res) => {
    const nonce = (req.headers.cookie || '').split(';')
      .map((part) => part.trim()).find((part) => part.startsWith(`${flowCookie}=`))
      ?.slice(flowCookie.length + 1)
    const key = typeof nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(nonce) ? tokenHash(nonce) : ''
    const flow = pending.get(key)
    pending.delete(key) // Consume before awaiting validation to prevent concurrent replay.
    res.clearCookie(flowCookie, flowOptions())
    if (!flow || flow.expiresAt <= now()) {
      return page(res, 400, '登录请求已失效', '请从统一认证入口重新登录，并允许浏览器使用 Cookie。')
    }

    const token = req.query.token
    if (typeof token !== 'string' || !token || token.length > 4096 || /[\x00-\x20\x7f]/u.test(token)) {
      return page(res, 400, '认证票据无效', '统一认证未返回有效票据，请重新登录。')
    }
    // Express only accepts forwarding headers from the configured trusted proxy.
    const remoteAddr = req.ip?.replace(/^::ffff:/u, '')
    if (!net.isIP(remoteAddr || '')) {
      return page(res, 400, '无法确认客户端地址', '请联系平台管理员检查代理配置。')
    }

    // IAAA §3.4.1: sort raw parameter values by name, append Key, then MD5.
    // Encode values only when building the HTTP request, not before signing.
    const parameters = { appId: config.iaaaAppId, remoteAddr, token }
    const parameterString = Object.entries(parameters).map(([name, value]) => `${name}=${value}`).join('&')
    const msgAbs = crypto.createHash('md5').update(parameterString + config.iaaaAppKey, 'utf8').digest('hex')
    const target = new URL(validationUrl)
    target.search = new URLSearchParams({ ...parameters, msgAbs }).toString()

    let result
    try {
      const response = await fetchImpl(target, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error'
      })
      if (!response.ok) throw new Error('IAAA unavailable')
      result = await response.json()
    } catch {
      // fetch errors may embed the URL (and ticket), so never log the error object.
      return page(res, 502, '统一认证服务暂时不可用', '认证服务连接失败或返回异常，请稍后重试。')
    }
    if (result?.success !== true) {
      const failure = validationFailure(result, [token, config.iaaaAppKey, msgAbs])
      console.warn('[iaaa validation rejected]', JSON.stringify({ ...failure, remoteAddr }))
      return page(res, 401, '统一认证未通过',
        `${failure.reason}（IAAA 错误码：${failure.code}）。${failure.providerMessage ? `认证服务说明：${failure.providerMessage}。` : ''}请从统一认证入口重新登录；若仍失败，请将此提示提供给管理员。`)
    }
    const identityId = result.userInfo?.identityId
    if (typeof identityId !== 'string' || !identityId || identityId !== identityId.trim() || identityId.length > 32) {
      return page(res, 502, '统一认证信息不完整', '认证服务没有返回有效学号，请联系管理员。')
    }
    // Only the identity returned by server-side validation can select an account.
    const user = findUserByUsername(identityId)
    if (user?.role === 'admin') return page(res, 403, '请使用管理账号登录', '管理员请使用平台账号和密码登录。')
    if (!user || user.disabled) {
      return page(res, 403, '账号尚未开通或已停用', '请联系课程老师确认该学号对应的平台账号已开通。')
    }
    try {
      const session = randomToken()
      createSession(user.id, session, now() + config.sessionDays * 24 * 60 * 60 * 1000, 'iaaa')
      audit(user.id, 'auth.iaaa_login', user.id)
      // Lax allows the landing request after the cross-site IAAA redirect.
      res.cookie('vibe_session', session, { ...cookieOptions(), sameSite: 'lax' })
      return res.redirect(303, '/')
    } catch {
      return page(res, 500, '登录暂时失败', '平台未能完成登录，请稍后重试。')
    }
  })

  return router
}
