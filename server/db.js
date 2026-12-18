import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { config } from './config.js'
import { hashPassword, randomPassword, tokenHash } from './security.js'
import { teamKeySeeds } from './team-key-seeds.js'

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })

export const db = new DatabaseSync(path.join(config.dataDir, 'platform.sqlite'))
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin', 'teacher')),
    disabled INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS containers (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    container_name TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'missing',
    last_activity INTEGER,
    created_at INTEGER,
    started_at INTEGER,
    stopped_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    target_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    details TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quota_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_number INTEGER NOT NULL CHECK (request_number >= 1),
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'pending', 'processing', 'approved', 'rejected', 'withdrawn')),
    requested_amount INTEGER,
    granted_amount INTEGER,
    due_at INTEGER,
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, request_number)
  );

  CREATE TABLE IF NOT EXISTS temporary_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    new_api_token_id INTEGER NOT NULL,
    key_encrypted TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS course_lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    position INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    lesson_date TEXT,
    description TEXT NOT NULL DEFAULT '',
    assignment_instructions TEXT NOT NULL DEFAULT '',
    courseware_path TEXT NOT NULL,
    assignment_path TEXT NOT NULL,
    deadline_at INTEGER,
    published INTEGER NOT NULL DEFAULT 0,
    max_bytes INTEGER NOT NULL DEFAULT 524288000,
    max_files INTEGER NOT NULL DEFAULT 5000,
    ignored_names TEXT NOT NULL DEFAULT '[".git","node_modules",".cache","__pycache__"]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS lesson_materials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lesson_id INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS lesson_extensions (
    lesson_id INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (lesson_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS assignment_extension_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lesson_id INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    requested_hours INTEGER NOT NULL CHECK (requested_hours BETWEEN 12 AND 168 AND requested_hours % 12 = 0),
    base_deadline_at INTEGER NOT NULL,
    requested_deadline_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
    response_note TEXT NOT NULL DEFAULT '',
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS assignment_deadline_overrides (
    lesson_id INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    deadline_at INTEGER NOT NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (lesson_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS assignment_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lesson_id INTEGER NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    source_path TEXT NOT NULL,
    standard_path INTEGER NOT NULL DEFAULT 0,
    stored_name TEXT NOT NULL,
    original_name TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_count INTEGER NOT NULL,
    late INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    admin_note TEXT NOT NULL DEFAULT '',
    admin_note_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    admin_note_at INTEGER,
    private_note TEXT NOT NULL DEFAULT '',
    private_note_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    private_note_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(lesson_id, user_id, version)
  );

  CREATE TABLE IF NOT EXISTS public_resources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    mailbox TEXT NOT NULL,
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    anonymous INTEGER NOT NULL CHECK (anonymous IN (0, 1) AND (anonymous = 0 OR author_id IS NULL)),
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','resolved')),
    version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_feedback_mailbox ON feedback(mailbox, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_feedback_time ON feedback(created_at DESC);
  CREATE TABLE IF NOT EXISTS feedback_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feedback_id TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_feedback_replies ON feedback_replies(feedback_id, id);
  INSERT OR IGNORE INTO platform_settings (key, value, updated_at)
    VALUES ('FEEDBACK_MAILBOX_KEY', hex(randomblob(32)), unixepoch() * 1000);

  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_quota_requests_status ON quota_requests(status, due_at);
  CREATE INDEX IF NOT EXISTS idx_temporary_keys_user ON temporary_keys(user_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_temporary_keys_one_active ON temporary_keys(user_id) WHERE status = 'active';
  CREATE INDEX IF NOT EXISTS idx_lessons_position ON course_lessons(position, id);
  CREATE INDEX IF NOT EXISTS idx_materials_lesson ON lesson_materials(lesson_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_submissions_lesson_user ON assignment_submissions(lesson_id, user_id, version DESC);
  CREATE INDEX IF NOT EXISTS idx_extension_requests_lesson_user ON assignment_extension_requests(lesson_id, user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_deadline_overrides_user ON assignment_deadline_overrides(user_id, lesson_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_extension_requests_one_pending ON assignment_extension_requests(lesson_id, user_id) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_public_resources_created ON public_resources(created_at DESC);
`)

const sessionColumns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((column) => column.name))
if (!sessionColumns.has('auth_method')) db.exec("ALTER TABLE sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password'")

const submissionColumns = new Set(db.prepare('PRAGMA table_info(assignment_submissions)').all().map((column) => column.name))
if (!submissionColumns.has('note')) db.exec("ALTER TABLE assignment_submissions ADD COLUMN note TEXT NOT NULL DEFAULT ''")
if (!submissionColumns.has('admin_note')) db.exec("ALTER TABLE assignment_submissions ADD COLUMN admin_note TEXT NOT NULL DEFAULT ''")
if (!submissionColumns.has('admin_note_by')) db.exec('ALTER TABLE assignment_submissions ADD COLUMN admin_note_by INTEGER REFERENCES users(id) ON DELETE SET NULL')
if (!submissionColumns.has('admin_note_at')) db.exec('ALTER TABLE assignment_submissions ADD COLUMN admin_note_at INTEGER')
if (!submissionColumns.has('private_note')) db.exec("ALTER TABLE assignment_submissions ADD COLUMN private_note TEXT NOT NULL DEFAULT ''")
if (!submissionColumns.has('private_note_by')) db.exec('ALTER TABLE assignment_submissions ADD COLUMN private_note_by INTEGER REFERENCES users(id) ON DELETE SET NULL')
if (!submissionColumns.has('private_note_at')) db.exec('ALTER TABLE assignment_submissions ADD COLUMN private_note_at INTEGER')

const extensionRequestColumns = new Set(db.prepare('PRAGMA table_info(assignment_extension_requests)').all().map((column) => column.name))
if (!extensionRequestColumns.has('approved_deadline_at')) db.exec('ALTER TABLE assignment_extension_requests ADD COLUMN approved_deadline_at INTEGER')

const lessonColumns = db.prepare('PRAGMA table_info(course_lessons)').all()
if (!lessonColumns.some(column => column.name === 'late_hours')) db.exec('ALTER TABLE course_lessons ADD COLUMN late_hours INTEGER')
const lessonExtensionColumns = new Set(db.prepare('PRAGMA table_info(lesson_extensions)').all().map((column) => column.name))
if (!lessonExtensionColumns.has('late_hours')) db.exec('ALTER TABLE lesson_extensions ADD COLUMN late_hours INTEGER')
if (!lessonExtensionColumns.has('updated_at')) db.exec('ALTER TABLE lesson_extensions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')

const quotaRequestSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quota_requests'").get()?.sql || ''
if (/request_number IN \('?(?:1)'?,\s*'?(?:2)'?\)/i.test(quotaRequestSchema)) {
  db.exec(`
    ALTER TABLE quota_requests RENAME TO quota_requests_limited;
    CREATE TABLE quota_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      request_number INTEGER NOT NULL CHECK (request_number >= 1),
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'pending', 'processing', 'approved', 'rejected')),
      requested_amount INTEGER,
      granted_amount INTEGER,
      due_at INTEGER,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(user_id, request_number)
    );
    INSERT INTO quota_requests SELECT * FROM quota_requests_limited;
    DROP TABLE quota_requests_limited;
    CREATE INDEX IF NOT EXISTS idx_quota_requests_status ON quota_requests(status, due_at);
  `)
}

// SQLite CHECK constraints require rebuilding the table to add a status.
// Keep existing columns, indexes, rows, and the AUTOINCREMENT high-water mark.
for (const table of ['quota_requests', 'assignment_extension_requests']) {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql
  if (schema.includes("'withdrawn'")) continue
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table)
  const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table)?.seq || 0
  const replacement = schema.replace(/CREATE TABLE\s+\S+/i, `CREATE TABLE ${table}_replacement`)
    .replace(/CHECK\s*\(status IN\s*\(([^)]+)\)\)/i, "CHECK (status IN ($1, 'withdrawn'))")
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`${replacement};
      INSERT INTO ${table}_replacement SELECT * FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE ${table}_replacement RENAME TO ${table};`)
    for (const index of indexes) db.exec(index.sql)
    db.prepare('UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?').run(sequence, table)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// Extend the original two-role CHECK without changing existing user IDs.
const userSchema = db.prepare("SELECT sql FROM sqlite_master WHERE name='users'").get().sql
if (userSchema.includes("role IN") && !userSchema.includes("'teacher'")) {
  const replacement = userSchema.replace(/CREATE TABLE\s+users/i, 'CREATE TABLE users_next')
    .replace(/role IN\s*\('student',\s*'admin'\)/, "role IN ('student','admin','teacher')")
  if (!replacement.includes("'teacher'")) throw new Error('无法识别账号表结构')
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='users' AND type IN ('index','trigger') AND sql IS NOT NULL").all()
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='users'").get()?.seq || 0
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE')
  try {
    db.exec(replacement + '; INSERT INTO users_next SELECT * FROM users; DROP TABLE users; ALTER TABLE users_next RENAME TO users;')
    for (const entry of indexes) db.exec(entry.sql)
    db.prepare("UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name='users'").run(sequence)
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('账号关联校验失败')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally { db.exec('PRAGMA foreign_keys=ON') }
}

// Keep the existing role so all teaching and operational permissions stay identical.
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'is_super_admin')) {
  db.exec(`ALTER TABLE users ADD COLUMN is_super_admin INTEGER NOT NULL DEFAULT 0
    CHECK (is_super_admin = 0 OR (is_super_admin = 1 AND role = 'admin' AND disabled = 0))`)
}
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS one_super_admin ON users(is_super_admin) WHERE is_super_admin = 1;
  CREATE TRIGGER IF NOT EXISTS protect_super_delete BEFORE DELETE ON users
    WHEN OLD.is_super_admin = 1 BEGIN SELECT RAISE(ABORT, '不能删除超级管理员'); END;
  CREATE TRIGGER IF NOT EXISTS protect_super_role BEFORE UPDATE OF is_super_admin ON users
    WHEN OLD.is_super_admin = 1 AND NEW.is_super_admin != 1 BEGIN SELECT RAISE(ABORT, '不能撤销超级管理员'); END;
`)

const runtimeSettingDefaults = {
  CLAUDE_CODE_ATTRIBUTION_HEADER: config.claudeCodeAttributionHeader,
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: config.claudeCodeDisableExperimentalBetas,
  ANTHROPIC_MODEL: config.anthropicModel,
  DSH_MODEL: config.dshModel,
  DSH_MODELS: config.dshModels,
  DSH_DISABLED_MODELS: config.dshDisabledModels,
  CONTAINER_HTTP_PROXY: config.containerHttpProxy,
  CONTAINER_NO_PROXY: config.containerNoProxy
}
const relaySettingDefaults = {
  NEW_API_INITIAL_QUOTA: String(config.newApiInitialQuota),
  NEW_API_WEEKLY_QUOTA: String(config.newApiInitialQuota),
  FIRST_QUOTA_BONUS_PERCENT: '5',
  FIRST_QUOTA_BONUS_DELAY_MINUTES: '15'
}
const temporaryKeySettingDefaults = {
  TEMPORARY_KEY_MAX_HOURS: '336'
}
const courseSettingDefaults = {
  COURSE_NAME: '课程',
  COURSE_LATE_ENABLED: '1',
  COURSE_LATE_HOURS: '168'
}
const announcementSettingDefaults = { ANNOUNCEMENT_HTML: '' }
const insertSetting = db.prepare('INSERT OR IGNORE INTO platform_settings (key, value, updated_at) VALUES (?, ?, ?)')
for (const [key, value] of Object.entries({ ...runtimeSettingDefaults, ...relaySettingDefaults, ...temporaryKeySettingDefaults, ...courseSettingDefaults })) {
  insertSetting.run(key, value, Date.now())
}

export function getCourseSettings() {
  return getSettings(courseSettingDefaults)
}

export function updateCourseSettings(settings) {
  return updateSettings(courseSettingDefaults, settings)
}

export function getAnnouncement() {
  return { html: getSettings(announcementSettingDefaults).ANNOUNCEMENT_HTML }
}

export function updateAnnouncement(html) {
  updateSettings(announcementSettingDefaults, { ANNOUNCEMENT_HTML: html })
  return getAnnouncement()
}

const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name))
const userColumnMigrations = [
  ['new_api_user_id', 'ALTER TABLE users ADD COLUMN new_api_user_id INTEGER'],
  ['new_api_username', 'ALTER TABLE users ADD COLUMN new_api_username TEXT'],
  ['new_api_token_id', 'ALTER TABLE users ADD COLUMN new_api_token_id INTEGER'],
  ['api_key_encrypted', 'ALTER TABLE users ADD COLUMN api_key_encrypted TEXT'],
  ['model_provisioned_at', 'ALTER TABLE users ADD COLUMN model_provisioned_at INTEGER'],
  ['image_channel', "ALTER TABLE users ADD COLUMN image_channel TEXT NOT NULL DEFAULT 'stable' CHECK (image_channel IN ('stable', 'canary'))"],
  ['image_version', "ALTER TABLE users ADD COLUMN image_version TEXT NOT NULL DEFAULT 'stable'"]
]
for (const [column, statement] of userColumnMigrations) {
  if (!userColumns.has(column)) db.exec(statement)
}
db.prepare("UPDATE users SET image_version = 'dsh-0.1.5-rc.1' WHERE image_channel = 'canary' AND image_version = 'stable'").run()
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_new_api_user
    ON users(new_api_user_id) WHERE new_api_user_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_new_api_token
    ON users(new_api_token_id) WHERE new_api_token_id IS NOT NULL;
`)

export function now() {
  return Date.now()
}

function getSettings(defaults) {
  const placeholders = Object.keys(defaults).map(() => '?').join(', ')
  const rows = db.prepare(`SELECT key, value FROM platform_settings WHERE key IN (${placeholders})`)
    .all(...Object.keys(defaults))
  return { ...defaults, ...Object.fromEntries(rows.map((row) => [row.key, row.value])) }
}

function updateSettings(defaults, settings) {
  const statement = db.prepare(`INSERT INTO platform_settings (key, value, updated_at)
    VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
  db.exec('BEGIN IMMEDIATE')
  try {
    const updatedAt = now()
    for (const key of Object.keys(defaults)) statement.run(key, settings[key], updatedAt)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getSettings(defaults)
}

export function getRuntimeSettings() {
  return getSettings(runtimeSettingDefaults)
}

export function updateRuntimeSettings(settings) {
  return updateSettings(runtimeSettingDefaults, settings)
}

export function getRelaySettings() {
  const settings = getSettings(relaySettingDefaults)
  return {
    weeklyQuota: Number.parseInt(settings.NEW_API_WEEKLY_QUOTA, 10),
    firstBonusPercent: Number.parseInt(settings.FIRST_QUOTA_BONUS_PERCENT, 10),
    firstBonusDelayMinutes: Number.parseInt(settings.FIRST_QUOTA_BONUS_DELAY_MINUTES, 10)
  }
}

export function updateRelaySettings(settings) {
  const updated = updateSettings(relaySettingDefaults, {
    NEW_API_INITIAL_QUOTA: String(settings.weeklyQuota),
    NEW_API_WEEKLY_QUOTA: String(settings.weeklyQuota),
    FIRST_QUOTA_BONUS_PERCENT: String(settings.firstBonusPercent),
    FIRST_QUOTA_BONUS_DELAY_MINUTES: String(settings.firstBonusDelayMinutes)
  })
  return {
    weeklyQuota: Number.parseInt(updated.NEW_API_WEEKLY_QUOTA, 10),
    firstBonusPercent: Number.parseInt(updated.FIRST_QUOTA_BONUS_PERCENT, 10),
    firstBonusDelayMinutes: Number.parseInt(updated.FIRST_QUOTA_BONUS_DELAY_MINUTES, 10)
  }
}

export function getTemporaryKeySettings() {
  const settings = getSettings(temporaryKeySettingDefaults)
  return { maxHours: Number.parseInt(settings.TEMPORARY_KEY_MAX_HOURS, 10) || 336 }
}

export function updateTemporaryKeySettings({ maxHours }) {
  const value = Number(maxHours)
  if (!Number.isInteger(value) || value < 1 || value > 336) throw new Error('临时 Key 最长有效期需为 1–336 小时')
  const updated = updateSettings(temporaryKeySettingDefaults, { TEMPORARY_KEY_MAX_HOURS: String(value) })
  return { maxHours: Number.parseInt(updated.TEMPORARY_KEY_MAX_HOURS, 10) }
}

// Teamwork is opt-in for both existing and newly created students.
if (!db.prepare('PRAGMA table_info(users)').all().some((column) => column.name === 'teamwork_enabled')) {
  db.exec('ALTER TABLE users ADD COLUMN teamwork_enabled INTEGER NOT NULL DEFAULT 0 CHECK (teamwork_enabled IN (0,1))')
}
db.exec(`
  CREATE TABLE IF NOT EXISTS teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '', project_description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0,
    repository_state TEXT NOT NULL DEFAULT 'pending', archived_members TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_members (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES teams(id),
    role TEXT NOT NULL CHECK (role IN ('captain','member')), joined_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_team_captain ON team_members(team_id) WHERE role='captain';
  CREATE TABLE IF NOT EXISTS team_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id INTEGER NOT NULL REFERENCES teams(id),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','approved','rejected','withdrawn','closed')),
    created_at INTEGER NOT NULL, reviewed_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_pending_team_request ON team_requests(team_id,user_id) WHERE status='pending';
`)

if (!db.prepare('PRAGMA table_info(teams)').all().some((column) => column.name === 'archived_members')) {
  db.exec("ALTER TABLE teams ADD COLUMN archived_members TEXT NOT NULL DEFAULT '[]'")
}

db.exec(`
  CREATE TABLE IF NOT EXISTS team_model_keys (
    team_id INTEGER PRIMARY KEY REFERENCES teams(id),
    label TEXT NOT NULL DEFAULT '',
    weekly_quota INTEGER NOT NULL DEFAULT 0 CHECK (weekly_quota >= 0),
    remaining_quota INTEGER NOT NULL DEFAULT 0 CHECK (remaining_quota >= 0),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
    new_api_user_id INTEGER UNIQUE,
    new_api_token_id INTEGER UNIQUE,
    key_encrypted TEXT,
    last_reset_at INTEGER,
    updated_at INTEGER NOT NULL
  );
`)

// This migration only records local policy. It never creates or enables relay keys.
if (!db.prepare("SELECT 1 FROM platform_settings WHERE key='TEAM_MODEL_KEYS_SEEDED_V1'").get()) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(`INSERT OR IGNORE INTO team_model_keys (team_id,updated_at) SELECT id,? FROM teams`).run(now())
    for (const seed of teamKeySeeds) {
      const names = seed.names.map(name => name.toLowerCase())
      const candidates = db.prepare(`SELECT DISTINCT t.id,t.name,t.project_name FROM teams t
        JOIN team_members m ON m.team_id=t.id JOIN users u ON u.id=m.user_id
        WHERE t.archived=0 AND u.display_name=?`).all(seed.member)
        .filter(team => names.includes(team.name.toLowerCase()) || names.includes(team.project_name.toLowerCase()))
      if (candidates.length !== 1) continue
      const quota = getRelaySettings().weeklyQuota * 4
      db.prepare(`UPDATE team_model_keys SET label=?,weekly_quota=?,remaining_quota=? WHERE team_id=?`)
        .run(seed.label, quota, quota, candidates[0].id)
    }
    insertSetting.run('TEAM_MODEL_KEYS_SEEDED_V1', '1', now())
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function publicUser(row) {
  if (!row) return null
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    isSuperAdmin: row.role === 'admin' && row.is_super_admin === 1,
    disabled: Boolean(row.disabled),
    teamworkEnabled: Boolean(row.teamwork_enabled),
    mustChangePassword: Boolean(row.must_change_password),
    modelProvisioned: Boolean(row.api_key_encrypted && row.new_api_user_id),
    imageVersion: row.image_version || (row.image_channel === 'canary' ? 'dsh-0.1.5-rc.1' : 'stable'),
    createdAt: row.created_at
  }
}

export function findUserByUsername(username) {
  return db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username)
}

export function findUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id)
}

export async function ensureAdmin() {
  if (db.prepare('SELECT 1 FROM users WHERE is_super_admin=1').get()) return
  // Legacy installations have a single admin, possibly with a custom username.
  const existing = db.prepare("SELECT id,disabled FROM users WHERE role='admin' ORDER BY id LIMIT 2").all()
  if (existing.length) {
    if (existing.length !== 1 || existing[0].disabled) throw new Error('旧库管理员不唯一或已禁用，请核对账号后再升级')
    db.prepare("UPDATE users SET is_super_admin=1 WHERE id=? AND role='admin'").run(existing[0].id)
    return
  }

  const generated = !config.adminPassword
  const password = config.adminPassword || randomPassword(20)
  const passwordHash = await hashPassword(password)
  db.prepare(`INSERT INTO users
    (username, display_name, password_hash, role, disabled, must_change_password, created_at, is_super_admin)
    VALUES (?, ?, ?, 'admin', 0, ?, ?, 1)`)
    .run(config.adminUsername, '课程管理员', passwordHash, generated ? 1 : 0, now())

  if (generated) {
    const credentialFile = path.join(config.dataDir, 'bootstrap-admin.txt')
    fs.writeFileSync(credentialFile,
      `首次登录账号（登录后请立即改密）\n用户名: ${config.adminUsername}\n密码: ${password}\n`,
      { mode: 0o600 }
    )
    console.log(`[setup] 管理员初始凭据已写入 ${credentialFile}`)
  }
}

export function createSession(userId, rawToken, expiresAt, authMethod = 'password') {
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at, auth_method) VALUES (?, ?, ?, ?, ?)')
    .run(tokenHash(rawToken), userId, expiresAt, now(), authMethod)
}

export function sessionUser(rawToken) {
  if (!rawToken) return null
  const user = db.prepare(`
    SELECT u.*, s.auth_method FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(tokenHash(rawToken), now())
  // IAAA proves identity without using the platform's initial password.
  // Keep the stored flag intact for subsequent password logins.
  if (user?.auth_method === 'iaaa') user.must_change_password = 0
  return user
}

export function deleteSession(rawToken) {
  if (rawToken) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(rawToken))
}

export function cleanupSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now())
}

export function audit(actorId, action, targetId = null, details = null) {
  if (details && !details.sectionId) {
    const owner = details.lessonId ? ['course_lessons',details.lessonId]
      : details.teamId ? ['teams',details.teamId] : details.assignmentId ? ['team_assignments',details.assignmentId] : null
    if (owner) {
      const sectionId=db.prepare('SELECT section_id FROM '+owner[0]+' WHERE id=?').get(owner[1])?.section_id
      if (sectionId) details={...details,sectionId}
    }
  }
  db.prepare('INSERT INTO audit_logs (actor_id, action, target_id, details, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(actorId ?? null, action, targetId, details ? JSON.stringify(details) : null, now())
}

// Team submissions belong to a team, independently of its current captain.
db.exec(`
  CREATE TABLE IF NOT EXISTS team_assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '',
    published INTEGER NOT NULL DEFAULT 0, all_teams INTEGER NOT NULL DEFAULT 0, deadline_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_assignment_targets (
    assignment_id INTEGER NOT NULL REFERENCES team_assignments(id),
    team_id INTEGER NOT NULL REFERENCES teams(id),
    deadline_at INTEGER, late_allowed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (assignment_id, team_id)
  );
  CREATE TABLE IF NOT EXISTS team_assignment_materials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES team_assignments(id),
    filename TEXT NOT NULL, stored_name TEXT NOT NULL UNIQUE, size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_assignment_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES team_assignments(id),
    team_id INTEGER NOT NULL REFERENCES teams(id),
    submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    submitter_name TEXT NOT NULL, team_snapshot TEXT NOT NULL,
    version INTEGER NOT NULL, commit_sha TEXT NOT NULL,
    stored_name TEXT NOT NULL UNIQUE, file_count INTEGER NOT NULL, size INTEGER NOT NULL,
    late INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
    admin_note TEXT NOT NULL DEFAULT '', reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at INTEGER, created_at INTEGER NOT NULL,
    UNIQUE (assignment_id, team_id, version)
  );
  CREATE INDEX IF NOT EXISTS idx_team_assignment_materials ON team_assignment_materials(assignment_id, id);
`)

if (!db.prepare('PRAGMA table_info(team_assignments)').all().some(column => column.name === 'all_teams')) {
  db.exec('ALTER TABLE team_assignments ADD COLUMN all_teams INTEGER NOT NULL DEFAULT 0')
}

db.exec(`
  CREATE TABLE IF NOT EXISTS sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, term TEXT NOT NULL,
    schedule TEXT DEFAULT '', location TEXT DEFAULT '', description TEXT DEFAULT '',
    announcement TEXT DEFAULT '', archived INTEGER NOT NULL DEFAULT 0,
    late_enabled INTEGER DEFAULT 1, late_hours INTEGER DEFAULT 168,
    UNIQUE(term,name)
  );
  CREATE TABLE IF NOT EXISTS section_staff (
    section_id INTEGER REFERENCES sections(id), user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(section_id,user_id)
  );
  CREATE TABLE IF NOT EXISTS enrollments (
    id INTEGER PRIMARY KEY, section_id INTEGER NOT NULL REFERENCES sections(id),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    term TEXT NOT NULL, joined_at INTEGER NOT NULL, left_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_section_per_term ON enrollments(user_id,term) WHERE left_at IS NULL;
  CREATE INDEX IF NOT EXISTS section_roster ON enrollments(section_id,left_at,user_id);
  CREATE TABLE IF NOT EXISTS section_archived_teams (
    section_id INTEGER NOT NULL REFERENCES sections(id), team_id INTEGER NOT NULL REFERENCES teams(id),
    PRIMARY KEY(section_id,team_id)
  );
  CREATE TABLE IF NOT EXISTS lesson_exemptions (
    lesson_id INTEGER REFERENCES course_lessons(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(lesson_id,user_id)
  );
`)
for (const table of ['course_lessons','teams','team_assignments']) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'section_id')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN section_id INTEGER REFERENCES sections(id)`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS ${table}_section ON ${table}(section_id)`)
}
