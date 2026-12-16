"""Trusted, bounded Git operations. Metadata and remote are never student mounts."""
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import time
import zipfile

ROOT = Path(os.environ.get('TEAM_TEST_ROOT', '/'))
WORKSPACE = ROOT / 'workspace'
GROUP = WORKSPACE / 'course/group-work'
WORK = GROUP / 'homework'
LAYOUT = ROOT / 'layout'
STATE = ROOT / 'state'
REMOTE = ROOT / 'remote/repo.git'
GIT = STATE / 'repo.git'
MAX_FILE = 50 * 1024 * 1024
MAX_TOTAL = 700 * 1024 * 1024
MAX_TEXT = 256 * 1024


class Problem(Exception):
    def __init__(self, message, code='GIT_ERROR'):
        super().__init__(message)
        self.code = code


def run(args, check=True, data=None):
    env = {'PATH': os.environ['PATH'], 'HOME': '/tmp', 'LANG': 'C.UTF-8',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_TERMINAL_PROMPT': '0', 'GIT_ATTR_NOSYSTEM': '1'}
    result = subprocess.run(['git', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null',
                             '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.file.allow=always',
                             '-c', 'protocol.ext.allow=never', '-c', 'core.quotePath=false',
                             '-c', 'commit.gpgSign=false', '-c', 'core.fsmonitor=false', *args],
                            input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=35)
    if len(result.stdout) > MAX_FILE:
        raise Problem('内容太大，请缩小文件或提交范围')
    if check and result.returncode:
        raise Problem('操作未完成，请刷新状态后重试；若仍失败，请联系老师')
    return result


def git(*args, check=True, data=None):
    return run(['--git-dir', str(GIT), '--work-tree', str(WORK), *args], check, data)


def remote(*args):
    return run(['--git-dir', str(REMOTE), *args]).stdout


def decode(value):
    return value.decode('utf-8', errors='replace')


def safe_path(value):
    if not isinstance(value, str) or not value or value.startswith('/') or any(p in ('', '.', '..') for p in value.split('/')) or any(ord(c) < 32 for c in value) or '\\' in value:
        raise Problem('文件路径无效')
    return value


def check_file(filename):
    file = WORK / safe_path(filename)
    for part in [file, *file.parents]:
        if part == WORKSPACE:
            break
        if part.is_symlink():
            raise Problem('文件不能通过软链接访问')
    if file.exists() and (not file.is_file() or file.stat().st_size > MAX_FILE):
        raise Problem('文件类型或大小超出限制')
    return file


def validate_workspace():
    for part in [WORKSPACE, WORKSPACE / 'course', GROUP, WORK]:
        if part.is_symlink() or (part.exists() and not part.is_dir()):
            raise Problem('团队目录必须是普通目录，不能使用软链接')
    if not WORK.exists():
        return
    count, size = 0, 0
    # Ignored dependencies are not traversed; path parents for tracked files are checked separately.
    for raw in git('ls-files', '-z', '--cached', '--others', '--exclude-standard').stdout.split(b'\0'):
        if not raw:
            continue
        filename = safe_path(raw.decode('utf-8'))
        file = WORK / filename
        for part in [file, *file.parents]:
            if part == WORKSPACE:
                break
            if part.is_symlink():
                raise Problem('团队文件不能包含软链接，请移除后重试')
        if file.exists():
            if not file.is_file():
                raise Problem('团队文件包含不支持的文件类型')
            count += 1
            length = file.stat().st_size
            size += length
            if length > MAX_FILE or size > MAX_TOTAL or count > 5000:
                raise Problem('团队目录超过限制：单文件 50 MB、总计 700 MB、5000 个文件')


def log(gitfn):
    raw = gitfn('log', '-100', '--format=%H%x00%an%x00%at%x00%s', 'main')
    if hasattr(raw, 'stdout'):
        raw = raw.stdout
    return [dict(zip(['id', 'author', 'time', 'message'], line.split('\0', 3))) for line in decode(raw).splitlines() if line]


def head():
    return decode(git('rev-parse', 'HEAD').stdout).strip()


def merging():
    return (GIT / 'MERGE_HEAD').exists()


def changes():
    raw = git('status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames').stdout
    return [{'path': part[3:].decode('utf-8'), 'status': part[:2].decode()} for part in raw.split(b'\0') if part]


def fingerprint():
    digest = hashlib.sha256(head().encode())
    digest.update(git('ls-files', '--stage', '-z').stdout)
    for item in sorted(changes(), key=lambda x: x['path']):
        digest.update(json.dumps(item, sort_keys=True).encode())
        file = WORK / safe_path(item['path'])
        if file.is_file():
            digest.update(file.read_bytes())
    return digest.hexdigest()


def safe_index():
    for entry in git('ls-files', '--stage', '-z').stdout.split(b'\0'):
        if entry and entry.split(b' ', 1)[0] not in (b'100644', b'100755'):
            raise Problem('团队版本只支持普通文件，不能包含软链接或子仓库')


def current_token(request):
    if request.get('token') != fingerprint():
        raise Problem('文件或版本已经变化，请刷新并重新查看后再操作', 'STALE_WORKSPACE')


def text_blob(data):
    try:
        text = data.decode('utf-8')
        if b'\0' in data or len(data) > MAX_TEXT:
            return {'text': None, 'binary': True, 'size': len(data)}
        return {'text': text, 'binary': False, 'size': len(data)}
    except UnicodeDecodeError:
        return {'text': None, 'binary': True, 'size': len(data)}


def stage_blob(filename, stage):
    result = git('show', f':{stage}:{filename}', check=False)
    return {'missing': True, 'text': None, 'binary': False} if result.returncode else {'missing': False, **text_blob(result.stdout)}


def status(fetch=True):
    if fetch:
        git('fetch', '--no-tags', str(REMOTE), '+refs/heads/main:refs/remotes/origin/main')
    counts = decode(git('rev-list', '--left-right', '--count', 'HEAD...refs/remotes/origin/main').stdout).split()
    remote_result = git('rev-parse', 'refs/remotes/origin/main', check=False)
    remote_head = decode(remote_result.stdout).strip() if remote_result.returncode == 0 else None
    unpushed_result = git('rev-list', 'refs/remotes/origin/main..HEAD', check=False)
    unpushed = [line for line in decode(unpushed_result.stdout).splitlines() if line]
    paths = sorted(set(decode(git('diff', '--name-only', '--diff-filter=U', '-z').stdout).strip('\0').split('\0')) - {''})
    return {'ready': True, 'head': head(), 'remoteHead': remote_head, 'unpushed': unpushed,
            'ahead': int(counts[0]), 'behind': int(counts[1]), 'changes': changes(),
            'merging': merging(), 'conflicts': paths, 'token': fingerprint(), 'history': log(git)}


def backup(label):
    target = GROUP.with_name(f'group-work-{label}-{time.time_ns()}')
    target.mkdir()
    paths = set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard').stdout.split(b'\0')) - {b''}
    for raw in paths:
        filename = safe_path(raw.decode('utf-8'))
        source = check_file(filename)
        if source.is_file():
            destination = target / filename
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
    return '/workspace/' + str(target.relative_to(WORKSPACE))


def init_remote():
    if (REMOTE / 'HEAD').exists() and run(['--git-dir', str(REMOTE), 'rev-parse', '--verify', 'refs/heads/main'], check=False).returncode == 0:
        return
    REMOTE.mkdir(parents=True, exist_ok=True)
    # Initial commit is built in the private state mount, never in student files.
    seed = STATE / 'seed'
    if seed.exists():
        shutil.rmtree(seed)
    seed.mkdir()
    run(['init', '--initial-branch=main', str(seed)])
    (seed / 'README.md').write_text('# 团队项目\n\n在团队目录开发，用平台按钮保存版本、获取更新和分享。\n')
    (seed / '.gitignore').write_text('node_modules/\n.cache/\n__pycache__/\ndist/\n.env\n.env.*\n*.log\n')
    run(['-C', str(seed), 'add', '--', 'README.md', '.gitignore'])
    run(['-C', str(seed), '-c', 'user.name=课程平台', '-c', 'user.email=platform@teamwork.invalid', 'commit', '-m', '准备团队项目'])
    run(['init', '--bare', '--initial-branch=main', str(REMOTE)])
    run(['-C', str(seed), 'push', str(REMOTE), 'main'])
    shutil.rmtree(seed)


def migrate_layout():
    # This journal is in a trusted, per-user mount shared across team checkouts.
    LAYOUT.mkdir(parents=True, exist_ok=True)
    def stamp(target, value):
        temporary = target.with_suffix('.tmp')
        with temporary.open('w') as output:
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(target)
    version = LAYOUT / 'version'
    journal = LAYOUT / 'migration'
    staging = WORKSPACE / 'course/.group-work-migrating'
    for directory in [WORKSPACE, WORKSPACE / 'course', GROUP, staging]:
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise Problem('团队目录迁移受阻：路径必须是普通目录', 'LAYOUT_CONFLICT')
    if version.exists() and version.read_text() != '2':
        raise Problem('目录布局版本无效，请联系老师检查', 'LAYOUT_CONFLICT')
    if not version.exists():
        if not journal.exists():
            if staging.exists():
                raise Problem('迁移暂存目录已存在，请联系老师保留并检查文件', 'LAYOUT_CONFLICT')
            stamp(journal, 'start' if GROUP.exists() else 'empty')
        phase = journal.read_text()
        if phase not in ('start', 'staged', 'empty'):
            raise Problem('目录迁移记录无效，请联系老师检查', 'LAYOUT_CONFLICT')
        if phase == 'start' and not staging.exists():
            GROUP.rename(staging)
        if staging.exists():
            stamp(journal, 'staged')
            if GROUP.exists() and any(GROUP.iterdir()):
                raise Problem('迁移目标已有内容，请联系老师检查；旧文件已保留', 'LAYOUT_CONFLICT')
            GROUP.mkdir(parents=True, exist_ok=True)
            staging.rename(WORK)
        elif phase == 'staged' and not WORK.is_dir():
            raise Problem('迁移状态异常，请联系老师检查', 'LAYOUT_CONFLICT')
        GROUP.mkdir(parents=True, exist_ok=True)
        stamp(version, '2')
        journal.unlink()
    if WORK.is_symlink() or (WORK.exists() and not WORK.is_dir()):
        raise Problem('作业目录必须是普通目录', 'LAYOUT_CONFLICT')
    if GIT.exists():
        git('config', 'core.worktree', str(WORK))
    return {'ready': True, 'path': '/workspace/course/group-work/homework'}


def distribute_materials(request):
    assignment_id = request.get('assignmentId')
    if not isinstance(assignment_id, int) or assignment_id < 1:
        raise Problem('作业编号无效')
    # Resolve each directory without following student-controlled symlinks.
    descriptors = []
    def directory(parent, name):
        try:
            os.mkdir(name, 0o755, dir_fd=parent)
        except FileExistsError:
            pass
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        descriptors.append(fd)
        return fd
    def write_file(parent, name, source=None, content=None):
        if safe_path(name) != name or '/' in name:
            raise Problem('附件文件名无效')
        temporary = '.distribution-' + str(time.time_ns())
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=parent)
        try:
            with os.fdopen(fd, 'wb') as output:
                if source:
                    with source.open('rb') as input_file:
                        shutil.copyfileobj(input_file, output)
                else:
                    output.write(content.encode('utf-8'))
            os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            try:
                os.unlink(temporary, dir_fd=parent)
            except FileNotFoundError:
                pass
    try:
        fd = os.open(WORKSPACE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        descriptors.append(fd)
        for name in ['course', 'group-work', 'materials', str(assignment_id)]:
            fd = directory(fd, name)
        write_file(fd, 'assignment.md', content='# ' + request['title'] + '\n\n' + request['instructions'] + '\n')
        attachments = directory(fd, 'attachments')
        for item in request.get('materials', []):
            stored = item['stored_name']
            if not re.fullmatch(r'[a-f0-9-]{36}', stored):
                raise Problem('附件来源无效')
            write_file(attachments, item['filename'], source=ROOT / 'materials' / stored)
    finally:
        for fd in reversed(descriptors):
            os.close(fd)
    return {'path': f'course/group-work/materials/{assignment_id}'}


def submission_info():
    commit = decode(remote('rev-parse', '--verify', 'refs/heads/main')).strip()
    meta = decode(remote('show', '-s', '--format=%s%x00%ct', commit)).strip().split('\0')
    return {'commit': commit, 'message': meta[0], 'time': int(meta[1]) * 1000}


def export_submission(request):
    info = submission_info()
    if request.get('commit') != info['commit']:
        raise Problem('团队共享版本已更新，请重新检查后提交', 'STALE_SUBMISSION')
    name = request.get('exportName', '')
    if not re.fullmatch(r'[a-f0-9-]{36}\.zip', name):
        raise Problem('导出参数无效')
    entries, total = [], 0
    for entry in remote('ls-tree', '-rlz', info['commit']).split(b'\0'):
        if not entry:
            continue
        meta, raw_path = entry.split(b'\t', 1)
        mode, kind, oid, size = meta.split()
        filename = safe_path(raw_path.decode('utf-8'))
        if mode not in (b'100644', b'100755') or kind != b'blob' or '.git' in filename.split('/'):
            raise Problem('提交版本包含不支持的文件类型')
        total += int(size)
        entries.append((filename, oid.decode(), int(size)))
        if int(size) > MAX_FILE or total > MAX_TOTAL or len(entries) > 5000:
            raise Problem('提交版本超过限制：单文件 50 MB、总计 700 MB、5000 个文件')
    if not entries:
        raise Problem('共享版本没有可提交的文件')
    target = STATE / name
    try:
        with zipfile.ZipFile(target, 'x', compression=zipfile.ZIP_DEFLATED) as output:
            for filename, oid, size in entries:
                # Read blobs directly: repository attributes must not hide/substitute files.
                data = remote('cat-file', 'blob', oid)
                output.writestr(filename, data)
        return {**info, 'fileCount': len(entries), 'size': total, 'exportName': name}
    except Exception:
        target.unlink(missing_ok=True)
        raise


def prepare(request):
    # Never traverse a course symlink, even for a backup.
    for directory in [WORKSPACE, WORKSPACE / 'course', GROUP, WORK]:
        if directory.is_symlink() or (directory.exists() and not directory.is_dir()):
            raise Problem('团队目录不能使用软链接或普通文件')
    marker = WORKSPACE / 'course/.teamwork-current'
    if marker.is_symlink():
        raise Problem('团队目录标识无效')
    previous = marker.read_text().strip() if marker.exists() else None
    if GIT.exists() and WORK.exists() and previous == str(request['teamId']):
        validate_workspace()
        return status()
    backup_path = None
    if WORK.exists() and any(WORK.iterdir()):
        if previous and previous != str(request['teamId']) and request.get('backupPrevious') is True:
            backup_path = '/workspace/course/group-work-team-' + previous + '-' + str(time.time_ns()) if previous.isdigit() else None
            if not backup_path:
                raise Problem('团队目录标识无效')
            WORK.rename(ROOT / backup_path.lstrip('/'))
        else:
            raise Problem('目标目录已有内容。换队时请选择“保留旧目录并准备”，其他情况请先为现有目录改名', 'DIRECTORY_EXISTS')
    WORK.mkdir(parents=True, exist_ok=True)
    if GIT.exists():
        GIT.rename(STATE / f'repo-preserved-{time.time_ns()}.git')
    if not GIT.exists():
        run(['init', '--bare', str(GIT)])
        git('config', 'core.bare', 'false')
        git('config', 'core.worktree', str(WORK))
        git('symbolic-ref', 'HEAD', 'refs/heads/main')
    git('fetch', '--no-tags', str(REMOTE), '+refs/heads/main:refs/remotes/origin/main')
    git('checkout', '-B', 'main', 'refs/remotes/origin/main')
    marker.write_text(str(request['teamId']))
    return {**status(False), 'backupPath': backup_path}


def main(request):
    STATE.mkdir(parents=True, exist_ok=True)
    action = request['action']
    if action == 'init':
        init_remote()
        return {'ready': True}
    if action == 'remote':
        if not (REMOTE / 'HEAD').exists():
            return {'ready': False, 'history': [], 'files': []}
        revision = request.get('revision') or 'main'
        if revision != 'main' and (len(revision) != 40 or any(c not in '0123456789abcdef' for c in revision)):
            raise Problem('版本编号无效')
        if revision != 'main' and run(['--git-dir', str(REMOTE), 'merge-base', '--is-ancestor', revision, 'main'], check=False).returncode:
            raise Problem('版本不属于此团队')
        if request.get('path'):
            filename = safe_path(request['path'])
            return {'file': {'path': filename, **text_blob(remote('show', f'{revision}:{filename}'))}}
        files = []
        for entry in remote('ls-tree', '-r', '-z', revision).split(b'\0'):
            if entry:
                meta, filename = entry.split(b'\t', 1)
                files.append({'path': filename.decode('utf-8'), 'type': 'file'})
        return {'ready': True, 'head': decode(remote('rev-parse', revision)).strip(), 'files': files,
                'history': log(remote), 'diff': decode(remote('show', '--format=', '--stat', '--patch', '--no-ext-diff', '--no-textconv', revision))[:MAX_TEXT]}
    if action == 'remote-summary':
        if not (REMOTE / 'HEAD').exists():
            return {'ready': False, 'latest': None}
        history = log(remote)
        latest = history[0] if history else None
        return {'ready': True, 'head': latest['id'] if latest else None, 'latest': latest}
    if action == 'submission-info':
        return submission_info()
    if action == 'export-submission':
        return export_submission(request)
    migrate_layout()
    if action == 'distribute-materials':
        return distribute_materials(request)
    if action == 'migrate':
        return {'ready': True}
    if action == 'prepare':
        return prepare(request)
    marker = WORKSPACE / 'course/.teamwork-current'
    if not GIT.exists() or not WORK.exists() or marker.is_symlink() or not marker.exists() or marker.read_text().strip() != str(request['teamId']):
        return {'ready': False} if action == 'status' else (_ for _ in ()).throw(Problem('请先准备当前团队的目录'))
    if action == 'commit-diff':
        commit = str(request.get('commit', ''))
        if not re.fullmatch(r'[0-9a-f]{40}', commit):
            raise Problem('版本编号无效', 'INVALID_COMMIT')
        if git('cat-file', '-e', f'{commit}^{{commit}}', check=False).returncode:
            raise Problem('找不到这个版本', 'COMMIT_NOT_FOUND')
        if git('merge-base', '--is-ancestor', commit, 'HEAD', check=False).returncode:
            raise Problem('这个版本不属于当前工作区', 'COMMIT_NOT_FOUND')
        output = git('show', '--format=fuller', '--stat', '--patch', '--no-ext-diff', '--no-textconv', '--no-renames', commit).stdout
        return {'commit': commit, **text_blob(output)}
    validate_workspace()
    git('config', 'user.name', request['authorName'])
    git('config', 'user.email', f"student-{request['userId']}@teamwork.invalid")
    if action == 'status':
        return status()
    if action == 'diff':
        filename = safe_path(request['path'])
        check_file(filename)
        if merging():
            file = WORK / filename
            return {'path': filename, 'ours': stage_blob(filename, 2), 'theirs': stage_blob(filename, 3),
                    'current': text_blob(file.read_bytes()) if file.is_file() else {'text': '', 'binary': False}, 'token': fingerprint()}
        diff = git('diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--', filename).stdout
        if not diff and (WORK / filename).is_file():
            return {'path': filename, **text_blob((WORK / filename).read_bytes()), 'token': fingerprint()}
        return {'path': filename, **text_blob(diff), 'token': fingerprint()}
    current_token(request)
    if action == 'abort':
        if not merging():
            raise Problem('当前没有待取消的合并')
        saved = backup('merge-backup')
        git('merge', '--abort')
        return {**status(), 'backupPath': saved}
    if action == 'resolve':
        filename = safe_path(request['path'])
        if not merging() or filename not in status(False)['conflicts']:
            raise Problem('该文件已不在冲突列表，请刷新')
        choice = request.get('choice')
        target = check_file(filename)
        if choice in ('ours', 'theirs'):
            result = git('show', f":{2 if choice == 'ours' else 3}:{filename}", check=False)
            if result.returncode:
                if target.exists():
                    target.unlink()
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(result.stdout)
        elif choice == 'edit' and isinstance(request.get('text'), str) and len(request['text'].encode()) <= MAX_TEXT:
            if stage_blob(filename, 2).get('binary') or stage_blob(filename, 3).get('binary'):
                raise Problem('二进制文件请选择保留其中一侧')
            if re.search(r'^<<<<<<< |^>>>>>>> ', request['text'], re.MULTILINE):
                raise Problem('请先删除合并标记，只保留最终需要的内容；也可以直接选择保留其中一侧')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(request['text'])
        else:
            raise Problem('请选择有效的冲突解决方式')
        git('add', '-A', '--', filename)
        return status(False)
    if merging():
        if action != 'finish':
            raise Problem('请先完成或取消当前合并')
        if status(False)['conflicts']:
            raise Problem('请先处理全部冲突文件')
        if git('diff', '--name-only').stdout:
            raise Problem('文件在解决冲突后又被修改，请保存当前文件副本，然后取消合并并重新获取更新')
        safe_index()
        git('commit', '-m', '合并队友的更新')
    elif action == 'commit':
        message = str(request.get('message', '')).strip()
        selected = request.get('paths')
        available = {item['path'] for item in changes()}
        if not message or len(message) > 200 or not isinstance(selected, list) or not selected or any(p not in available for p in selected):
            raise Problem('请选择变化的文件，并填写 1–200 字的版本说明')
        git('reset', '--mixed', 'HEAD')
        git('add', '-A', '--', *[safe_path(p) for p in selected])
        safe_index()
        git('commit', '-m', message)
    elif action == 'pull':
        if changes():
            raise Problem('请先保存全部文件变化，再获取队友更新', 'DIRTY_WORKSPACE')
        git('fetch', '--no-tags', str(REMOTE), '+refs/heads/main:refs/remotes/origin/main')
        result = git('merge', '--no-edit', '--no-overwrite-ignore', 'refs/remotes/origin/main', check=False)
        if result.returncode and not merging():
            raise Problem('无法合并更新，请刷新后联系老师')
    elif action == 'push':
        result = git('push', str(REMOTE), 'HEAD:refs/heads/main', check=False)
        if result.returncode:
            raise Problem('队友可能已分享新版本，请先获取更新，再分享你的版本', 'PULL_REQUIRED')
    else:
        raise Problem('不支持的操作')
    return status()


if __name__ == '__main__':
    try:
        print(json.dumps({'result': main(json.load(sys.stdin))}, ensure_ascii=False))
    except Problem as error:
        print(json.dumps({'error': str(error), 'code': error.code}, ensure_ascii=False))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        print(json.dumps({'error': '操作未完成，文件已保留，请刷新后重试或联系老师', 'code': 'GIT_FAILED'}, ensure_ascii=False))
