"""Create two separate portable Windows kits. Only public server identity is read."""
import argparse,base64,hashlib,ipaddress,json,re,zipfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
SRC=ROOT/'deploy'/'member-access'

def command(script,action):
    # Keep cmd source ASCII so double-click works with any Windows console code page.
    return ('@echo off\nsetlocal\n'
            '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0'
            +script+'.ps1" '+action+'\nset "ret=%ERRORLEVEL%"\npause\nexit /b %ret%\n').replace('\n','\r\n').encode('ascii')

def windows(text):
    return text.replace('\r\n','\n').replace('\n','\r\n').encode('utf-8-sig')

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--host',required=True,help='IPv4 or DNS name')
    p.add_argument('--host-key',required=True,type=Path,help='Verified Ed25519 host public key or one pinned known_hosts entry')
    p.add_argument('--port',default=22,type=int)
    p.add_argument('--operator',default='ecs-user')
    p.add_argument('--out',required=True,type=Path)
    a=p.parse_args()
    if not 0<a.port<65536 or not re.fullmatch('[a-z_][a-z0-9_-]{0,30}',a.operator):
        p.error('Invalid SSH port or operator')
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}',a.host):
        p.error('Invalid server address')
    if re.fullmatch('[0-9.]+',a.host):
        ipaddress.IPv4Address(a.host)
    host=a.host if a.port==22 else '[%s]:%s'%(a.host,a.port)
    parts=a.host_key.read_text(encoding='utf-8-sig').strip().splitlines()
    if len(parts)!=1:
        p.error('Expected one public host key')
    fields=parts[0].split()
    if fields and fields[0]==host:
        fields=fields[1:]
    if len(fields)<2 or fields[0]!='ssh-ed25519':
        p.error('Host key type or name mismatch')
    raw=base64.b64decode(fields[1],validate=True)
    if len(raw)!=51 or raw[:19]!=b'\0\0\0\x0bssh-ed25519\0\0\0\x20':
        p.error('Invalid host public key')
    config=dict(address=a.host,port=a.port,site=hashlib.sha256(raw).hexdigest()[:16])
    out=a.out.resolve()
    if out==ROOT or ROOT in out.parents:
        p.error('Choose a separate output directory outside the project')
    out.mkdir(parents=True,exist_ok=True)
    member=out/'AILab4-组员访问工具包.zip'
    admin=out/'AILab4-负责人授权工具.zip'
    if member.exists() or admin.exists():
        p.error('Choose an unused output directory. Existing archives are preserved.')
    for archive,role,actions in [
        (member,'member',{'首次配置':'setup','打开正式平台':'formal','打开空白演示':'blank','打开预设演示':'sample'}),
        (admin,'admin',{'检查服务器':'check','授权正式平台':'grant','授权正式和空白':'both','授权两个演示':'demos','授权正式和两个演示':'all','查询授权':'list','撤销组员':'revoke'})]:
        prefix=archive.stem+'/'
        with zipfile.ZipFile(archive,'x',zipfile.ZIP_DEFLATED) as z:
            for name,action in actions.items():
                z.writestr(prefix+name+'.cmd',command(role,action))
            for name in ['common.ps1',role+'.ps1']:
                z.writestr(prefix+name,windows((SRC/name).read_text(encoding='utf-8-sig')))
            z.writestr(prefix+'使用说明.txt',windows((SRC/(role+'.txt')).read_text(encoding='utf-8-sig')))
            z.writestr(prefix+'known_hosts',(host+' ssh-ed25519 '+fields[1]+'\n').encode('ascii'))
            cfg=config.copy()
            if role=='admin':
                cfg['operator']=a.operator
                z.writestr(prefix+'manage.py',(SRC/'manage.py').read_text(encoding='utf-8-sig'))
            z.writestr(prefix+'server.json',json.dumps(cfg,indent=2))
        print(archive)
if __name__=='__main__':
    main()
