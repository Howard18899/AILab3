import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../',import.meta.url))
const [profile, images] = process.argv.slice(2)
if (!['generic','deepseek'].includes(profile) || !['0','1'].includes(images)) throw Error('请通过 install.sh 初始化')
if (fs.existsSync(path.join(root,'data/platform.sqlite'))) throw Error('请保留原数据库对应的加密密钥')
const values = {
  TOKEN_ENCRYPTION_KEY:randomBytes(32).toString('base64'), CONTAINER_MEMORY:'1200m'
}
if (images === '1') {
  const image = 'ailab3-student:'+profile
  values.DOCKER_IMAGE = image
  values.DOCKER_IMAGE_CATALOG = JSON.stringify([{id:'stable',label:'稳定版',image}])
  values.TEAMWORK_GIT_IMAGE = 'ailab3-team:1'
}
if (profile === 'deepseek') Object.assign(values, {
  DSH_MODEL:'deepseek-flash', ANTHROPIC_MODEL:'deepseek-flash', DSH_MODELS:'deepseek-flash,deepseek-v4-pro',
  DSH_DISABLED_MODELS:'deepseek-v4-flash-vision-exp', NEW_API_INITIAL_QUOTA:'10000'
})
let content = fs.readFileSync(path.join(root,'.env.example'),'utf8')
for (const [name,value] of Object.entries(values)) {
  const field = new RegExp('^'+name+'=.*$','m')
  if (!field.test(content)) throw Error('配置模板缺少 '+name)
  content = content.replace(field, () => name+'='+value)
}
fs.writeFileSync(path.join(root,'.env'),content,{flag:'wx',mode:0o600})
