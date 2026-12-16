import fs from 'node:fs'
import path from 'node:path'

const dshModules = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules'
const tuiModules = '/opt/dsh-tui/lib/node_modules'
const tuiPackage = JSON.parse(fs.readFileSync(
  path.join(tuiModules, '@deepseek-harness-tui/dsh-tui/package.json'),
  'utf8'
))

const peerDependencies = Object.keys(tuiPackage.peerDependencies || {})
for (const dependency of peerDependencies) {
  const source = path.join(dshModules, dependency)
  if (!fs.existsSync(source)) throw new Error(`DSH does not provide TUI peer dependency ${dependency}`)
}

const deepseekScope = path.join(dshModules, '@deepseek-ai')
let linked = 0
for (const packageName of fs.readdirSync(deepseekScope)) {
  const dependency = `@deepseek-ai/${packageName}`
  const source = path.join(deepseekScope, packageName)
  const destination = path.join(tuiModules, dependency)
  if (fs.existsSync(destination)) continue
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.symlinkSync(source, destination)
  linked += 1
}

console.log(`Linked ${linked} DSH host packages for the TUI profile (${peerDependencies.length} declared peers)`)
