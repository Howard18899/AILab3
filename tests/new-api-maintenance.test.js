import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DOTENV_CONFIG_PATH = '/dev/null'
process.env.NEW_API_SERVICE_USER_ID = '987654'
process.env.NEW_API_CONTAINER = 'unused-maintenance-test-relay'
process.env.NEW_API_POSTGRES_CONTAINER = 'unused-maintenance-test-postgres'

const { deleteRelayStudentWithDatabase: remove } = await import('../server/new-api-maintenance.js')
const student = { role: 1, username: 'vc_test', authVersion: 3 }

function fixture(user = student, failure) {
  const events = []
  let exists = Boolean(user)
  return {
    events,
    postgres: async (sql) => {
      if (sql.startsWith('SELECT')) {
        events.push('read')
        return exists ? JSON.stringify(user) : ''
      }
      events.push('transaction')
      if (failure === 'transaction') throw new Error('transaction failed')
      exists = false
      return ''
    },
    cacheFactory: async () => {
      events.push('connect')
      if (failure === 'connect') throw new Error('cache unavailable')
      return async (phase, id, version) => {
        assert.equal(id, 123)
        assert.ok(version >= 2)
        events.push(phase)
        if (failure === phase) throw new Error('cache failed')
      }
    }
  }
}

test('deletion fences old credentials before the transaction and commits the tombstone afterwards', async () => {
  const f = fixture()
  assert.deepEqual(await remove(123, f.postgres, f.cacheFactory), { deleted: true, alreadyMissing: false })
  assert.deepEqual(f.events, ['read', 'connect', 'before', 'transaction', 'after'])
})

test('missing users still clean orphaned authentication data and caches', async () => {
  const f = fixture(null)
  assert.deepEqual(await remove(123, f.postgres, f.cacheFactory), { deleted: false, alreadyMissing: true })
  assert.ok(f.events.includes('transaction'))
  assert.equal(f.events.at(-1), 'after')
})

test('invalid IDs and the service administrator never reach the database', async () => {
  for (const id of [0, -1, 1.5, NaN, Infinity, '1; DELETE FROM users', 987654]) {
    const f = fixture()
    await assert.rejects(remove(id, f.postgres, f.cacheFactory), /无效/)
    assert.deepEqual(f.events, [])
  }
})

test('administrators and accounts not created by the platform are protected', async () => {
  for (const user of [{ ...student, role: 10 }, { ...student, role: 100 }, { ...student, username: 'unrelated' }]) {
    const f = fixture(user)
    await assert.rejects(remove(123, f.postgres, f.cacheFactory), /仅允许/)
    assert.deepEqual(f.events, ['read'])
  }
})

test('legacy platform usernames can also be deleted', async () => {
  const f = fixture({ ...student, username: 'vc0123456789abcdef' })
  assert.equal((await remove(123, f.postgres, f.cacheFactory)).deleted, true)
})

test('cache failures before deletion leave the database intact', async () => {
  for (const phase of ['connect', 'before']) {
    const f = fixture(student, phase)
    await assert.rejects(remove(123, f.postgres, f.cacheFactory), /cache/)
    assert.ok(!f.events.includes('transaction'))
  }
})

test('a rolled-back transaction never publishes a committed tombstone', async () => {
  const f = fixture(student, 'transaction')
  await assert.rejects(remove(123, f.postgres, f.cacheFactory), /transaction failed/)
  assert.ok(!f.events.includes('after'))
})

test('a post-commit cache failure reports failure and can recover on retry', async () => {
  const f = fixture(student, 'after')
  await assert.rejects(remove(123, f.postgres, f.cacheFactory), /cache failed/)
  const retry = fixture(null)
  assert.deepEqual(await remove(123, f.postgres, retry.cacheFactory), { deleted: false, alreadyMissing: true })
  assert.equal(retry.events.at(-1), 'after')
})
