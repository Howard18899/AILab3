"""Ubuntu: run from a trusted administrator session. No keys are accepted by default."""
import base64, hashlib, json, os, pwd, re, subprocess, sys, tempfile, urllib.request
from pathlib import Path

CONF = Path('/etc/ssh/sshd_config.d/00-ailab3-members.conf')
KEYS = Path('/etc/ssh/ailab3-members')
MARK = 'AILab3 tunnel only'
SSH = '/usr/sbin/sshd'
RULES = """# AILab3 restricted tunnel accounts
Match User ailabm-*
    AuthorizedKeysFile /etc/ssh/ailab3-members/%u
    AuthenticationMethods publickey
    PubkeyAuthentication yes
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding local
    AllowStreamLocalForwarding no
    PermitOpen 127.0.0.1:6767 127.0.0.1:6768 127.0.0.1:6769
    PermitListen none
    PermitTTY no
    X11Forwarding no
    AllowAgentForwarding no
    PermitUserRC no
    PermitTunnel no
    MaxSessions 0
    ForceCommand /usr/sbin/nologin
Match all
"""

def require(value, message):
    if not value:
        raise ValueError(message)

def run(*args):
    return subprocess.run(args, text=True, stdout=subprocess.PIPE, check=True).stdout

def public(blob):
    raw = base64.b64decode(blob, validate=True)
    require(len(raw)==51 and raw[:19]==b'\0\0\0\x0bssh-ed25519\0\0\0\x20' and
            base64.b64encode(raw).decode()==blob, 'Invalid Ed25519 public key')
    digest=hashlib.sha256(raw).digest()
    return digest.hex()[:16], 'SHA256:'+base64.b64encode(digest).decode().rstrip('=')

def policy_check(extra=(), name='ailabm-0000000000000000'):
    run(SSH,'-t',*extra)
    result=run(SSH,'-T',*extra,'-C','user='+name+',host=localhost,addr=127.0.0.1')
    actual=dict(line.split(' ',1) for line in result.splitlines() if ' ' in line)
    for line in RULES.splitlines():
        if line.startswith('    '):
            key,val=line.strip().split(' ',1)
            require(actual.get(key.lower())==val, 'SSH policy mismatch: '+key+' = '+str(actual.get(key.lower())))
    require(actual.get('disableforwarding')=='no' and actual.get('usepam')=='yes',
            'Expected Ubuntu OpenSSH with PAM and local forwarding enabled')
    require(not set(actual).intersection({'allowusers','denyusers','allowgroups','denygroups'}),
            'Existing SSH user/group restrictions require administrator review')

def managed(name):
    try:
        user=pwd.getpwnam(name)
    except KeyError:
        return False
    require(user.pw_gecos==MARK and user.pw_uid>0 and user.pw_shell=='/usr/sbin/nologin'
            and user.pw_dir=='/nonexistent' and len([u for u in pwd.getpwall() if u.pw_uid==user.pw_uid])==1,
            'Not an AILab3 tunnel identity')
    return True

def prepare(apply=False):
    require(Path('/usr/sbin/nologin').is_file() and CONF.parent.is_dir(), 'Unsupported SSH layout')
    run('systemctl','is-active','ssh')
    if CONF.exists():
        require(not CONF.is_symlink() and CONF.read_text()==RULES,'SSH policy file differs, refusing overwrite')
        policy_check()
        return
    require(not any(u.pw_name.startswith('ailabm-') for u in pwd.getpwall()),'Account prefix in use')
    main=Path('/etc/ssh/sshd_config').read_text()
    require(re.search(r'(?mi)^\s*Include\s+/etc/ssh/sshd_config\.d/\*\.conf\s*$',main),'Missing Ubuntu SSH Include')
    with tempfile.TemporaryDirectory() as tmp:
        fragment=Path(tmp)/'policy'
        fragment.write_text(RULES)
        trial=Path(tmp)/'sshd_config'
        trial.write_text('Include '+str(fragment)+'\n'+main)
        policy_check(('-f',str(trial)))
        require(run(SSH,'-T')==run(SSH,'-T','-f',str(trial)), 'Global SSH settings would change')
    if not apply:
        return
    before=run(SSH,'-T')
    with CONF.open('x') as f:
        f.write(RULES)
    try:
        policy_check()
        require(before==run(SSH,'-T'),'Unexpected global SSH configuration change')
        run('systemctl','reload','ssh')
    except Exception:
        CONF.unlink()
        run(SSH,'-t')
        run('systemctl','reload','ssh')
        raise

SCOPES={'formal':(6767,), 'both':(6767,6769), 'demos':(6768,6769), 'all':(6767,6768,6769)}

def read_entry(path):
    name=path.name
    require(re.fullmatch(r'ailabm-[0-9a-f]{16}',name) and managed(name) and
            not path.is_symlink() and path.stat().st_uid==0,'Unexpected key entry')
    parts=path.read_text().split()
    ident,fp=public(parts[2])
    require(name=='ailabm-'+ident and parts[1]=='ssh-ed25519','Key mismatch')
    ports=tuple(int(v) for v in re.findall(r'permitopen="127[.]0[.]0[.]1:(\d+)"',parts[0]))
    for scope,allowed in SCOPES.items():
        if ports==allowed:
            return ident,fp,scope
    raise ValueError('Unknown tunnel scope')

def grant(blob,scope):
    ident,fp=public(blob)
    name='ailabm-'+ident
    path=KEYS/name
    ports=SCOPES[scope]
    req=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for port in ports:
        if port==6767:
            continue
        with req.open(f'http://127.0.0.1:{port}/lab-api/mode',timeout=4) as r:
            mode=json.load(r)
            require(r.headers.get('X-AILab-Version')=='3' and mode.get('demo') is True
                    and mode.get('blankDemo') is (port==6769),'Unexpected demo mode')
            require(mode.get('initialSetup') is False,'Change blank demo admin password before granting access')
    existing=managed(name)
    if path.exists():
        require(read_entry(path)[1]==fp,'Key collision')
        require(set(SCOPES[read_entry(path)[2]]).issubset(ports),'Revoke before removing existing access')
    prepare(True)
    KEYS.mkdir(mode=0o755,exist_ok=True)
    require(not KEYS.is_symlink() and KEYS.stat().st_uid==0 and KEYS.stat().st_mode & 0o022==0,'Unsafe key directory')
    if not existing:
        run('useradd','--system','--no-create-home','--home-dir','/nonexistent','--shell',
            '/usr/sbin/nologin','--comment',MARK,'--gid','nogroup',name)
    require(managed(name),'Missing managed account')
    policy_check(name=name)
    limits='restrict,port-forwarding,command="/usr/sbin/nologin"'
    for port in ports:
        limits+=f',permitopen="127.0.0.1:{port}"'
    with tempfile.NamedTemporaryFile(mode='w',dir=KEYS,delete=False) as f:
        f.write(limits+' ssh-ed25519 '+blob+'\n')
    os.chmod(f.name,0o644)
    os.replace(f.name,path)
    print('GRANTED',*read_entry(path))

def main(args):
    require(os.geteuid()==0,'Use sudo with a trusted administrator account')
    os.environ['PATH']='/usr/sbin:/usr/bin:/sbin:/bin'
    os.umask(0o022)
    import fcntl
    with open('/run/ailab3-member-admin.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if args==['check']:
            prepare()
            print('OK: restricted tunnel policy validated. No grants made.')
        elif args==['list']:
            entries=sorted(KEYS.glob('ailabm-*'))
            for p in entries:
                print(*read_entry(p))
            print('ACTIVE KEYS:',len(entries))
        elif len(args)==2 and args[0] in ('grant','both','demos','all'):
            grant(args[1],'formal' if args[0]=='grant' else args[0])
        elif len(args)==2 and args[0]=='revoke':
            require(re.fullmatch('[0-9a-f]{16}',args[1]),'Invalid device ID')
            name='ailabm-'+args[1]
            path=KEYS/name
            require(managed(name),'Unknown tunnel account')
            if path.exists():
                read_entry(path)
                path.unlink()
            result=subprocess.run(['pkill','-KILL','-u',name,'-x','sshd|sshd-session'])
            require(result.returncode in (0,1),'Check active sessions manually')
            print('REVOKED',args[1])
        else:
            raise ValueError('check | list | grant BASE64 | both BASE64 | demos BASE64 | all BASE64 | revoke DEVICE_ID')

if __name__=='__main__':
    try:
        main(sys.argv[1:])
    except Exception as exc:
        sys.exit('AILab3: '+str(exc))

