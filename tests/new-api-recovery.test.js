import assert from 'node:assert/strict'
import { test } from 'node:test'

// Isolate credentials from the real deployment. All HTTP calls below are mocked.
process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.NEW_API_INTERNAL_URL = 'http://relay.test'
process.env.NEW_API_ADMIN_TOKEN = 'test-only-relay-token'
process.env.NEW_API_SERVICE_USERNAME = 'lab-console'
process.env.NEW_API_SERVICE_USER_ID = '987654'
process.env.NEW_API_CONTAINER = 'unused-recovery-test-relay'
process.env.NEW_API_POSTGRES_CONTAINER = 'unused-recovery-test-postgres'

const operator = { id: 987654, role: 10, username: 'lab-console' }
const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' }
})
const verified = () => jsonResponse({ success: true, data: operator })
const quotaResponse = () => jsonResponse({ success: true, data: { quota: 250 } })

async function freshClient(scenario) {
  return import(`../server/new-api.js?test=${scenario}`)
}

test('concurrent callers share verification failure and recover on the next request', async (t) => {
  const client = await freshClient('network-recovery')
  let rejectVerification
  let verificationCalls = 0
  let quotaCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/api/user/self') {
      verificationCalls++
      if (verificationCalls === 1) {
        return new Promise((_resolve, reject) => { rejectVerification = reject })
      }
      return verified()
    }
    assert.equal(url.pathname, '/api/user/123')
    quotaCalls++
    return quotaResponse()
  })

  const failed = Promise.allSettled([
    client.getNewApiStudentQuota(123),
    client.getNewApiStudentQuota(123)
  ])
  assert.equal(verificationCalls, 1)
  rejectVerification(new DOMException('simulated timeout', 'TimeoutError'))
  const results = await failed
  assert.ok(results.every((result) => result.status === 'rejected' && /请求超时/.test(result.reason.message)))
  assert.equal(quotaCalls, 0)

  assert.deepEqual(await Promise.all([
    client.getNewApiStudentQuota(123),
    client.getNewApiStudentQuota(123)
  ]), [250, 250])
  assert.equal(verificationCalls, 2)
  assert.equal(quotaCalls, 2)

  assert.equal(await client.getNewApiStudentQuota(123), 250)
  assert.equal(verificationCalls, 2, 'Successful verification remains cached')
})

test('an HTTP failure during verification does not poison later requests', async (t) => {
  const client = await freshClient('http-recovery')
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname !== '/api/user/self') return quotaResponse()
    calls++
    return calls === 1
      ? jsonResponse({ success: false, message: 'temporarily unavailable' }, 503)
      : verified()
  })
  await assert.rejects(client.getNewApiStudentQuota(123), /temporarily unavailable/)
  assert.equal(await client.getNewApiStudentQuota(123), 250)
  assert.equal(calls, 2)
})

test('identity mismatch stays rejected and can recover only after valid verification', async (t) => {
  const client = await freshClient('identity-recovery')
  let validIdentity = false
  let quotaCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/api/user/self') {
      return validIdentity ? verified() : jsonResponse({ success: true, data: { ...operator, role: 1 } })
    }
    quotaCalls++
    return quotaResponse()
  })
  await assert.rejects(client.getNewApiStudentQuota(123), /不属于预期服务账号/)
  await assert.rejects(client.getNewApiStudentQuota(123), /不属于预期服务账号/)
  assert.equal(quotaCalls, 0)
  validIdentity = true
  assert.equal(await client.getNewApiStudentQuota(123), 250)
})

test('a failed quota request does not discard successful operator verification', async (t) => {
  const client = await freshClient('quota-recovery')
  let verificationCalls = 0
  let quotaCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.pathname === '/api/user/self') {
      verificationCalls++
      return verified()
    }
    quotaCalls++
    if (quotaCalls === 1) throw new TypeError('simulated connection failure')
    return quotaResponse()
  })
  await assert.rejects(client.getNewApiStudentQuota(123), /连接失败/)
  assert.equal(await client.getNewApiStudentQuota(123), 250)
  assert.equal(verificationCalls, 1)
})

test('successful deletion uses the upstream API', async (t) => {
  const client = await freshClient('delete-success')
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname === '/api/user/self') return verified()
    assert.equal(url.pathname, '/api/user/123')
    assert.equal(options.method, 'DELETE')
    return jsonResponse({ success: true })
  })
  assert.deepEqual(await client.deleteNewApiStudentResources(123, 456), { deleted: true, alreadyMissing: false })
})

test('ordinary authorization failures and server errors do not trigger database cleanup', async (t) => {
  for (const status of [401, 403, 500]) {
    const client = await freshClient(`delete-denied-${status}`)
    t.mock.method(globalThis, 'fetch', async (url) => url.pathname === '/api/user/self'
      ? verified()
      : jsonResponse({ success: false, code: 'AUTH_DENIED', message: 'permission denied; resource not found' }, status))
    await assert.rejects(client.deleteNewApiUser(123), (error) => {
      assert.equal(error.httpStatus, status)
      assert.equal(error.code, 'AUTH_DENIED')
      return true
    })
  }
})

test('security proof errors from operator verification never enter any mutation fallback', async (t) => {
  const client = await freshClient('operator-proof-denied')
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.pathname, '/api/user/self')
    return jsonResponse({ success: false, code: 'SECURITY_PROOF_INVALID', message: 'security verification required' }, 403)
  })
  await assert.rejects(client.deleteNewApiUser(123), (error) => error.code === 'SECURITY_PROOF_INVALID')
  await assert.rejects(client.setNewApiUserEnabled(123, false), (error) => error.code === 'SECURITY_PROOF_INVALID')
})

test('missing mappings are a no-op and invalid delete targets are rejected before HTTP', async (t) => {
  const client = await freshClient('delete-invalid')
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected HTTP call') })
  assert.deepEqual(await client.deleteNewApiUser(null), { deleted: false, alreadyMissing: true })
  for (const id of [-1, 1.5, Infinity, 'not-a-number', 987654]) {
    await assert.rejects(client.deleteNewApiUser(id), /无效/)
  }
})
