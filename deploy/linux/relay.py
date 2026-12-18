"""Provision only the release's own loopback New API. No upstream requests."""
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

os.umask(0o077)
root = Path(__file__).resolve().parents[2]
state = root / '.runtime' / 'stack'
config = root / '.env'
mode = sys.argv[1]
if mode not in ('prepare', 'connect', 'channel', 'check'):
    raise SystemExit('unknown action')
project = os.getenv('AILAB_PROJECT','ailab3')
port = int(os.getenv('AILAB_API_PORT','7070'))
if not re.fullmatch('ailab3[a-z0-9]{0,16}',project) or not 1024 <= port <= 65535:
    raise SystemExit('invalid deployment name or port')
address = 'http://127.0.0.1:'+str(port)
secretfile = state / 'relay.json'
profile = sys.argv[2] if len(sys.argv)>2 else 'generic'
if profile not in ('generic','deepseek'):
    raise SystemExit('invalid profile')

def write(filename,text):
    with tempfile.NamedTemporaryFile('w',dir=filename.parent,delete=False) as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,filename)

def require(ok,message):
    if not ok:
        raise SystemExit(message)

if mode=='prepare':
    state.mkdir(exist_ok=True,parents=True,mode=0o700)
    require(not state.is_symlink() and not secretfile.is_symlink(),'拒绝链接目录')
    if not secretfile.exists():
        require(not (state/'.env').exists(),'缺少已有中转凭据，请恢复备份')
        with secretfile.open('x') as f:
            json.dump(dict(project=project,port=port,profile=profile,root=secrets.token_urlsafe(18)+'Aa7!',
                token=secrets.token_hex(16),pg=secrets.token_hex(32),session=secrets.token_hex(32),
                crypto=secrets.token_hex(32)),f)
d = json.loads(secretfile.read_text())
require(d['project']==project and d['port']==port,'中转实例与本目录记录不一致')
if mode=='prepare':
    require(d['profile']==profile,'安装模式不匹配')
    settings = dict(PG_SECRET=d['pg'],SESSION_SECRET=d['session'],CRYPTO_SECRET=d['crypto'],
                    NEW_API_IMAGE='ailab3-new-api:rc44',AILAB_PROJECT=project,AILAB_API_PORT=port)
    text=''.join(k+'='+str(v)+'\n' for k,v in settings.items())
    require(not (state/'.env').exists() or (state/'.env').read_text()==text,'原中转配置有变化，停止覆盖')
    write(state/'.env',text)
    (state/'api-data').mkdir(exist_ok=True,mode=0o700)
    raise SystemExit(0)

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
def api(route,body=None,token=None,proof=None,method=None):
    headers={'Content-Type':'application/json'}
    if token:
        headers['Authorization']='Bearer '+token
    if proof:
        headers['X-Security-Proof']=proof
    req=urllib.request.Request(address+'/api/'+route,headers=headers,
        data=json.dumps(body).encode() if body is not None else None,method=method)
    try:
        with opener.open(req,timeout=12) as r:
            reply=json.load(r)
    except urllib.error.HTTPError as e:
        raise SystemExit('New API '+route.split('?')[0]+' HTTP '+str(e.code)) from None
    require(reply.get('success') is True, 'New API 操作失败 '+route.split('?')[0])
    return reply.get('data')

def verify_service():
    user=api('user/self',token=d['token'])
    require(user['role']==10 and user['username']=='lab-console' and user['status']==1,'服务账号校验未通过')
    return int(user['id'])

if mode=='check':
    verify_service()
    print('专用中转服务身份验证通过')
    raise SystemExit(0)

docker = ['docker'] if os.access('/var/run/docker.sock',os.W_OK) else ['sudo','docker']
def inspect(container,fmt):
    return subprocess.check_output(docker+['inspect','--format',fmt,project+'-'+container],text=True).strip()
for name in ['new-api','postgres']:
    require(inspect(name,'{{index .Config.Labels "com.docker.compose.project"}}')==project,'不是本项目容器')
    require(Path(inspect(name,'{{index .Config.Labels "com.docker.compose.project.working_dir"}}')).resolve()==state.resolve(),
            '不是本目录的 Compose 实例')
bindings=json.loads(inspect('new-api','{{json .NetworkSettings.Ports}}'))
require(bindings.get('3000/tcp')==[{'HostIp':'127.0.0.1','HostPort':str(port)}],'中转端口未限制为本机')
for attempt in range(60):
    try:
        setup=api('setup')
        break
    except (OSError,ValueError):
        time.sleep(1)
else:
    raise SystemExit('New API 未就绪')
if not setup['status']:
    require(mode=='connect' and not d.get('installed'),'不能重新初始化已有服务')
    api('setup',dict(username='labroot',password=d['root'],confirmPassword=d['root'],
                     SelfUseModeEnabled=True,DemoSiteEnabled=False))
    require(api('setup')['status'],'New API 初始化失败')

def admin(route,body=None,**kw):
    return api(route,body,token=auth,**kw)

if mode=='connect' and d.get('installed'):
    uid=verify_service()
else:
    auth=api('user/login',dict(username='labroot',password=d['root']))['access_token']
    if mode=='channel':
        require(d.get('installed') and d['profile']=='deepseek','仅适用于新装的 DeepSeek 模式')
        verify_service()
        entries=admin('channel/?p=1&page_size=50')['items']
        require(not any(c['name']=='Lab-DeepSeek' for c in entries),'已有同名渠道，保留现有密钥')
        require(sys.stdin.isatty(),'请在交互式终端执行')
        key=getpass.getpass('输入 DeepSeek 密钥（仅存入本机专用 New API，不发起推理） ')
        require(re.fullmatch('sk-[A-Za-z0-9_-]{16,190}',key),'密钥格式无效')
        models=['deepseek-flash','deepseek-v4-pro']
        opts={v['key']:v['value'] for v in admin('option/') if v['key'] in ('ModelRatio','CompletionRatio')}
        for name,values in [('ModelRatio',[0.1,0.5]),('CompletionRatio',[2,2])]:
            ratios=json.loads(opts[name])
            for model,value in zip(models,values):
                ratios.setdefault(model,value)
            admin('option/',{'key':name,'value':json.dumps(ratios,separators=(',',':'))},method='PUT')
        admin('channel/',dict(mode='single',channel=dict(name='Lab-DeepSeek',key=key,type=1,
            base_url='https://api.deepseek.com',models=','.join(models),group='default',status=1,
            priority=1,weight=1,test_model=models[0],model_mapping=json.dumps({'deepseek-flash':'deepseek-v4-flash'}))))
        print('渠道已创建。请核对实际模型映射，未进行付费测试。')
        raise SystemExit(0)

    def find():
        rows=admin('user/search?keyword=lab-console&p=1&page_size=20')['items']
        return next((u for u in rows if u['username']=='lab-console'),None)
    user=find()
    if not user:
        rules={r['resource']:{a['action']:False for a in r['actions']} for r in admin('authz/catalog')['resources']}
        proof=admin('verify',dict(method='password',scope='admin.user.create',password=d['root'],context={'role':10}))['proof_token']
        admin('user/',dict(username='lab-console',display_name='AILab Console',password=secrets.token_urlsafe(16)+'Ab7!',
              role=10,admin_permissions=rules),proof=proof)
        user=find()
    require(user and user['role']==10 and user['status']==1,'中转服务账号异常')
    uid=int(user['id'])
    require(re.fullmatch('[a-f0-9]{32}',d['token']),'invalid service token')
    # Only the newly created, dedicated operator may receive this token. Never touch root.
    sql=f"""UPDATE users SET access_token='{d['token']}' WHERE id={uid} AND username='lab-console'
        AND role=10 AND deleted_at IS NULL AND COALESCE(access_token,'') IN ('','{d['token']}') RETURNING id;"""
    change=subprocess.run(docker+['exec','-i',project+'-postgres','psql','-U','labdb','-d','labdb',
        '-X','-Atq','-v','ON_ERROR_STOP=1'],input=sql,text=True,capture_output=True)
    require(change.returncode==0 and change.stdout.strip()==str(uid),'拒绝替换已有中转凭据')
    require(verify_service()==uid,'服务账号不匹配')

gateway=os.getenv('AILAB_GATEWAY','172.17.0.1')
import ipaddress
require(ipaddress.IPv4Address(gateway).is_private,'网桥不在私网')
url='http://'+gateway+':17070'
options=dict(NEW_API_CONTAINER=project+'-new-api',NEW_API_POSTGRES_CONTAINER=project+'-postgres',
    NEW_API_POSTGRES_USER='labdb',NEW_API_POSTGRES_DB='labdb',NEW_API_INTERNAL_URL=address,
    NEW_API_ADMIN_TOKEN=d['token'],NEW_API_SERVICE_USERNAME='lab-console',NEW_API_SERVICE_USER_ID=str(uid),
    NEW_API_OPENAI_BASE_URL=url+'/v1',NEW_API_ANTHROPIC_BASE_URL=url+'/',DSH_SEARCH_RELAY_BASE_URL=url+'/dsh-relay/v1')
text=config.read_text()
current=re.search(r'^NEW_API_ADMIN_TOKEN=(.*)$',text,re.M)
require(current and current[1] in ('',d['token']),'拒绝替换现有 New API 令牌')
for k,v in options.items():
    text,n=re.subn('^'+k+'=.*$',lambda _:k+'='+v,text,flags=re.M)
    require(n==1,'请核对模板字段 '+k)
write(config,text)
d['installed']=True
write(secretfile,json.dumps(d))
print('New API 与 PostgreSQL 已关联，已校验服务账号。')
