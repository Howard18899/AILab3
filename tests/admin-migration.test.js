import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

test('upgrade preserves the sole legacy administrator even when ADMIN_USERNAME changes', async t => {
  const root = fileURLToPath(new URL('../',import.meta.url))
  const dir = fs.mkdtempSync(path.join(root,'section-test-'))
  process.env.DOTENV_CONFIG_PATH = path.join(dir,'empty.env')
  process.env.DATA_DIR = dir
  process.env.ADMIN_USERNAME = 'other'
  const legacy = new DatabaseSync(path.join(dir,'platform.sqlite'))
  legacy.exec(`CREATE TABLE users(
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin', 'teacher')),
    disabled INTEGER NOT NULL DEFAULT 0, must_change_password INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
    INSERT INTO users VALUES(3,'student','学生','x','student',0,0,1),(42,'custom','管理员','original-hash','admin',0,0,1)`)
  legacy.close()
  const {db,ensureAdmin,findUserById} = await import('../server/db.js')
  t.after(() => {
    db.close()
    if (path.dirname(dir)===path.resolve(root) && path.basename(dir).startsWith('section-test-'))
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  await ensureAdmin()
  await ensureAdmin()
  const owner = findUserById(42)
  assert.equal(owner.username,'custom')
  assert.equal(owner.is_super_admin,1)
  assert.equal(owner.password_hash,'original-hash')
  assert.equal(owner.must_change_password,0)
  assert.equal(findUserById(3).is_super_admin,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,2)
  assert.ok(!fs.existsSync(path.join(dir,'bootstrap-admin.txt')))
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
