import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { db } from './db.js'
import { runTeamGit } from './docker.js'
import { getTeam } from './teams.js'

export async function teamGit(teamId, user, action, input = {}) {
  getTeam(teamId)
  const root = path.join(config.dataDir, 'teamwork')
  const remoteDir = path.join(root, 'remotes', String(teamId))
  const stateDir = path.join(root, 'checkouts', String(teamId), user ? String(user.id) : 'admin')
  for (const directory of [remoteDir, stateDir]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const invoke = (operation) => runTeamGit({ userId: user?.id, remoteDir, stateDir,
    request: { ...input, action: operation, teamId, userId: user?.id, authorName: user?.display_name } })
  if (action === 'prepare') {
    try {
      await invoke('init')
      db.prepare("UPDATE teams SET repository_state='ready' WHERE id=?").run(teamId)
    } catch (error) {
      db.prepare("UPDATE teams SET repository_state='error' WHERE id=?").run(teamId)
      throw error
    }
  }
  return invoke(action)
}
