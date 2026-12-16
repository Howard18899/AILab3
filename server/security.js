import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { config } from './config.js'

const scrypt = promisify(crypto.scrypt)

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = await scrypt(password, salt, 64)
  return `scrypt:${salt}:${derived.toString('hex')}`
}

export async function verifyPassword(password, encoded) {
  const [algorithm, salt, expectedHex] = String(encoded).split(':')
  if (algorithm !== 'scrypt' || !salt || !expectedHex) return false
  const actual = await scrypt(password, salt, 64)
  const expected = Buffer.from(expectedHex, 'hex')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

export function randomPassword(length = 14) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = crypto.randomBytes(length)
  return Array.from(bytes, (byte) => chars[byte % chars.length]).join('')
}

export function randomToken() {
  return crypto.randomBytes(32).toString('base64url')
}

export function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function secretEncryptionKey() {
  const key = Buffer.from(config.tokenEncryptionKey, 'base64')
  if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY 必须是 32 字节的 Base64 密钥')
  return key
}

export function encryptSecret(value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', secretEncryptionKey(), iv)
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return ['v1', iv, tag, encrypted]
    .map((part) => Buffer.isBuffer(part) ? part.toString('base64url') : part)
    .join(':')
}

export function decryptSecret(encoded) {
  const [version, iv, tag, encrypted] = String(encoded || '').split(':')
  if (version !== 'v1' || !iv || !tag || !encrypted) throw new Error('学生模型凭据格式无效')
  const decipher = crypto.createDecipheriv('aes-256-gcm', secretEncryptionKey(), Buffer.from(iv, 'base64url'))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted, 'base64url')),
    decipher.final()
  ]).toString('utf8')
}

export function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => {
    const index = part.indexOf('=')
    if (index < 0) return ['', '']
    return [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]
  }).filter(([key]) => key))
}

export function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase()
}

export function validUsername(value) {
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(value)
}
