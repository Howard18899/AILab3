import { db, now } from './db.js'
import { config } from './config.js'
import { decryptSecret, encryptSecret } from './security.js'
import { getTeam, member, teamError } from './teams.js'
import {
  createNewApiTeamToken, getNewApiStudentQuota, getNewApiStudentUsage,
  provisionNewApiTeam, revokeNewApiTeamToken, setNewApiUserQuota
} from './new-api.js'

const emptyUsage = () => ({ total: 0, promptTokens: 0, completionTokens: 0, items: [] })

// Call mutations under withTeamLock, shared with membership and account changes.
export function createTeamKeys(relay = {
  provision: provisionNewApiTeam, createToken: createNewApiTeamToken,
  revoke: revokeNewApiTeamToken, quota: getNewApiStudentQuota,
  usage: getNewApiStudentUsage, setQuota: setNewApiUserQuota
}) {
  function row(teamId) {
    getTeam(teamId)
    db.prepare('INSERT OR IGNORE INTO team_model_keys (team_id,updated_at) VALUES (?,?)').run(Number(teamId), now())
    return db.prepare('SELECT * FROM team_model_keys WHERE team_id=?').get(Number(teamId))
  }

  function summary(teamId) {
    const key = row(teamId)
    return {
      label: key.label, enabled: Boolean(key.enabled), provisioned: Boolean(key.new_api_user_id),
      weeklyQuota: key.weekly_quota, lastResetAt: key.last_reset_at
    }
  }

  async function view(teamId, { page = 1 } = {}) {
    const key = row(teamId)
    const [remaining, usage] = key.new_api_user_id
      ? await Promise.all([relay.quota(key.new_api_user_id), relay.usage(key.new_api_user_id, { page, pageSize: 20 })])
      : [key.remaining_quota, emptyUsage()]
    return {
      ...summary(teamId), remaining, usage,
      remainingPercentage: key.weekly_quota > 0 && Number.isFinite(remaining) ? remaining / key.weekly_quota * 100 : null,
      openaiBaseUrl: config.newApiOpenaiBaseUrl, anthropicBaseUrl: config.newApiAnthropicBaseUrl
    }
  }

  function reveal(teamId) {
    const key = row(teamId)
    if (!key.enabled || getTeam(teamId).archived || !key.key_encrypted) throw teamError('团队 Key 尚未启用', 409)
    return { key: decryptSecret(key.key_encrypted) }
  }

  async function disable(teamId) {
    const key = row(teamId)
    // Retain the token ID until revocation succeeds so a failure can be retried.
    if (key.new_api_token_id) await relay.revoke(key.new_api_user_id, key.new_api_token_id, decryptSecret(key.key_encrypted))
    db.prepare('UPDATE team_model_keys SET enabled=0,key_encrypted=NULL,new_api_token_id=NULL,updated_at=? WHERE team_id=?').run(now(), Number(teamId))
  }

  async function setEnabled(teamId, enabled) {
    if (typeof enabled !== 'boolean') throw teamError('请选择有效的启用状态')
    const key = row(teamId)
    if (!enabled) return disable(teamId)
    if (getTeam(teamId).archived) throw teamError('已归档团队不能启用 Key', 409)
    if (key.enabled) return
    encryptSecret('validate encryption configuration before creating a key')
    if (!key.new_api_user_id) {
      // A fresh random namespace avoids collisions with personal relay accounts.
      const account = await relay.provision(teamId, key.remaining_quota)
      db.prepare(`UPDATE team_model_keys SET new_api_user_id=?,new_api_token_id=?,key_encrypted=?,enabled=1,updated_at=? WHERE team_id=?`)
        .run(account.newApiUserId, account.newApiTokenId, encryptSecret(account.apiKey), now(), Number(teamId))
    } else {
      // Re-enabling never refills the balance; the old key remains revoked.
      const token = await relay.createToken(key.new_api_user_id)
      db.prepare('UPDATE team_model_keys SET new_api_token_id=?,key_encrypted=?,enabled=1,updated_at=? WHERE team_id=?')
        .run(token.id, encryptSecret(token.key), now(), Number(teamId))
    }
  }

  function setPolicy(teamId, weeklyQuota) {
    row(teamId)
    if (!Number.isSafeInteger(weeklyQuota) || weeklyQuota < 0 || weeklyQuota > 2147483647) throw teamError('周额度必须是 0–2147483647 的整数')
    db.prepare('UPDATE team_model_keys SET weekly_quota=?,updated_at=? WHERE team_id=?').run(weeklyQuota, now(), Number(teamId))
  }

  async function reset(teamId) {
    const key = row(teamId)
    if (key.new_api_user_id) await relay.setQuota(key.new_api_user_id, key.weekly_quota)
    db.prepare('UPDATE team_model_keys SET remaining_quota=weekly_quota,last_reset_at=?,updated_at=? WHERE team_id=?')
      .run(now(), now(), Number(teamId))
  }

  async function disableForUser(userId) {
    const membership = member(userId)
    if (membership) await disable(membership.team_id)
  }

  return { summary, view, reveal, setEnabled, setPolicy, reset, disable, disableForUser }
}

export const teamKeys = createTeamKeys()
