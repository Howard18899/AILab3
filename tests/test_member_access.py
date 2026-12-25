"""Local tests using synthetic keys, temporary files and simulated system users."""
import base64,contextlib,hashlib,importlib.util,io,os,subprocess,sys,tempfile,types,unittest,zipfile
from pathlib import Path
from unittest import mock

ROOT=Path(__file__).resolve().parents[1]
RAW=b'\0\0\0\x0bssh-ed25519\0\0\0\x20'+bytes(range(32))
BLOB=base64.b64encode(RAW).decode('ascii')
ID=hashlib.sha256(RAW).hexdigest()[:16]
spec=importlib.util.spec_from_file_location('members',ROOT/'deploy/member-access/manage.py')
members=importlib.util.module_from_spec(spec)
with mock.patch.dict(sys.modules,{'pwd':types.ModuleType('pwd')}):
    spec.loader.exec_module(members)

class AccessTest(unittest.TestCase):
    def build(self,tmp,host='example.org'):
        pin=tmp/'pin'
        pin.write_text('example.org ssh-ed25519 '+BLOB+' ignored-comment\n')
        return subprocess.run([sys.executable,str(ROOT/'scripts/build-member-kit.py'),
            '--host',host,'--host-key',str(pin),'--out',str(tmp)],capture_output=True)

    def test_member_content_and_overwrite(self):
        with tempfile.TemporaryDirectory() as path:
            folder=Path(path)
            self.assertEqual(self.build(folder).returncode,0)
            with zipfile.ZipFile(folder/'AILab4-组员访问工具包.zip') as z:
                self.assertEqual({Path(p).name for p in z.namelist()},
                    {'首次配置.cmd','打开正式平台.cmd','打开空白演示.cmd','打开预设演示.cmd','common.ps1','member.ps1','known_hosts','server.json','使用说明.txt'})
                content=b''.join(z.read(p) for p in z.namelist())
                for item in (b'PRIVATE KEY',b'_ailab.pem',b'ignored-comment',b'ecs-user',b'sudo -n'):
                    self.assertNotIn(item,content)
                self.assertTrue(z.read('AILab4-组员访问工具包/member.ps1').decode('utf-8-sig').startswith('param('))
                self.assertIn(b'StrictHostKeyChecking=yes',content)
            self.assertNotEqual(self.build(folder).returncode,0)

    def test_host_mismatch(self):
        with tempfile.TemporaryDirectory() as path:
            self.assertNotEqual(self.build(Path(path),'other.example.org').returncode,0)
            self.assertFalse(list(Path(path).glob('*.zip')))

    def test_key_format(self):
        self.assertEqual(members.public(BLOB)[0],ID)
        for wrong in (BLOB+' ',BLOB[:-1],'ssh-ed25519 '+BLOB,'A'*68):
            with self.assertRaises(ValueError):
                members.public(wrong)

    def test_grant_scope(self):
        with tempfile.TemporaryDirectory() as folder, contextlib.ExitStack() as s:
            keys=Path(folder)/'keys'
            s.enter_context(mock.patch.object(members,'KEYS',keys))
            s.enter_context(mock.patch.object(members,'managed',return_value=True))
            s.enter_context(mock.patch.object(members,'run',side_effect=AssertionError('No system calls in tests')))
            s.enter_context(mock.patch.object(members,'prepare'))
            s.enter_context(mock.patch.object(members,'policy_check'))
            original=Path.stat
            def stat(p,*args,**kwargs):
                result=original(p,*args,**kwargs)
                if p==keys or p.parent==keys:
                    return types.SimpleNamespace(st_mode=result.st_mode & ~0o022,st_uid=0)
                return result
            s.enter_context(mock.patch.object(Path,'stat',stat))
            s.enter_context(contextlib.redirect_stdout(io.StringIO()))
            opener=s.enter_context(mock.patch.object(members.urllib.request,'build_opener'))
            response=opener.return_value.open.return_value.__enter__.return_value
            response.headers={'X-AILab-Version':'3'}
            key=keys/('ailabm-'+ID)
            members.grant(BLOB,'formal')
            self.assertEqual(members.read_entry(key)[2],'formal')
            self.assertIn('permitopen="127.0.0.1:6767"',key.read_text())
            self.assertNotIn(':6769',key.read_text())
            response.read.return_value=b'{"demo":true,"blankDemo":true,"initialSetup":true}'
            with self.assertRaises(ValueError):
                members.grant(BLOB,'both')
            response.read.return_value=b'{"demo":true,"blankDemo":true,"initialSetup":false}'
            members.grant(BLOB,'both')
            self.assertEqual(members.read_entry(key)[2],'both')
            with self.assertRaises(ValueError):
                members.grant(BLOB,'formal')
            sample=b'{"demo":true,"blankDemo":false,"initialSetup":false}'
            blank=response.read.return_value
            response.read.side_effect=[sample,blank]
            with self.assertRaises(ValueError):
                members.grant(BLOB,'demos')
            key.unlink()
            response.read.side_effect=[sample,blank,sample,blank]
            members.grant(BLOB,'demos')
            self.assertNotIn(':6767',key.read_text())
            self.assertEqual(members.read_entry(key)[2],'demos')
            members.grant(BLOB,'all')
            self.assertEqual(members.read_entry(key)[2],'all')
            self.assertIn('MaxSessions 0',members.RULES)
            self.assertIn('AllowTcpForwarding local',members.RULES)
            self.assertIn('AllowStreamLocalForwarding no',members.RULES)

if __name__=='__main__':
    unittest.main()
