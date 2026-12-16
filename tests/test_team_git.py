import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import uuid
import zipfile

WORKER = Path(__file__).resolve().parents[1] / 'server/teamwork/git-worker.py'


class TeamGitTest(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix='vibe-team-git-test-'))
        self.remote = self.temp / 'shared'
        self.remote.mkdir()
        self.roots = {}
        for user in (1, 2):
            root = self.temp / str(user)
            root.mkdir()
            (root / 'remote').symlink_to(self.remote, target_is_directory=True)
            (root / 'workspace').mkdir()
            self.roots[user] = root
        self.call(1, 'init')
        self.call(1, 'prepare')
        self.call(2, 'prepare')

    def tearDown(self):
        shutil.rmtree(self.temp)

    def call(self, user, action, error=False, **extra):
        payload = {'action': action, 'teamId': 1, 'userId': user, 'authorName': f'Test {user}', **extra}
        result = subprocess.run(['python3', str(WORKER)], input=json.dumps(payload), text=True,
                                capture_output=True, check=True, env={**os.environ, 'TEAM_TEST_ROOT': str(self.roots[user])})
        data = json.loads(result.stdout)
        if error:
            self.assertIn('error', data)
            return data
        self.assertNotIn('error', data, data)
        return data['result']

    def file(self, user, path, text):
        target = self.roots[user] / 'workspace/course/group-work/homework' / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def action(self, user, action, **extra):
        state = self.call(user, 'status')
        return self.call(user, action, token=state['token'], **extra)

    def commit(self, user, path, text):
        self.file(user, path, text)
        return self.action(user, 'commit', paths=[path], message='完成测试修改')

    def test_two_students_and_remote(self):
        local = self.commit(1, 'hello.txt', 'hello\n')
        self.assertEqual(local['ahead'], 1)
        self.assertEqual(len(local['unpushed']), 1)
        self.assertEqual(local['remoteHead'], self.call(1, 'status')['remoteHead'])
        self.assertNotEqual(local['remoteHead'], local['head'])
        commit_diff = self.call(1, 'commit-diff', commit=local['head'])
        self.assertIn('hello.txt', commit_diff['text'])
        self.assertNotIn('remote', commit_diff['text'])
        self.assertNotIn('hello.txt', [f['path'] for f in self.call(1, 'remote')['files']])
        pushed = self.action(1, 'push')
        self.assertEqual(pushed['unpushed'], [])
        self.assertEqual(pushed['remoteHead'], pushed['head'])
        remote = self.call(1, 'remote', path='hello.txt')
        self.assertEqual(remote['file']['text'], 'hello\n')
        self.assertEqual(self.call(2, 'status')['behind'], 1)
        self.action(2, 'pull')
        self.assertEqual((self.roots[2] / 'workspace/course/group-work/homework/hello.txt').read_text(), 'hello\n')

    def conflict(self):
        self.commit(1, 'same.txt', 'original\n')
        self.action(1, 'push')
        self.action(2, 'pull')
        self.commit(1, 'same.txt', 'one\n')
        self.action(1, 'push')
        self.commit(2, 'same.txt', 'two\n')
        blocked = self.action(2, 'push', error=True)
        self.assertEqual(blocked['code'], 'PULL_REQUIRED')
        merged = self.action(2, 'pull')
        self.assertEqual(merged['conflicts'], ['same.txt'])
        return merged

    def test_conflict_edit_and_finish(self):
        self.conflict()
        preview = self.call(2, 'diff', path='same.txt')
        self.assertEqual(preview['ours']['text'], 'two\n')
        self.assertEqual(preview['theirs']['text'], 'one\n')
        self.call(2, 'resolve', token=preview['token'], path='same.txt', choice='edit', text='both\n')
        self.action(2, 'finish')
        self.action(2, 'push')
        self.assertEqual(self.call(1, 'remote', path='same.txt')['file']['text'], 'both\n')

    def test_cancel_preserves_work(self):
        self.conflict()
        self.file(2, 'same.txt', 'unfinished resolution\n')
        result = self.action(2, 'abort')
        self.assertFalse(result['merging'])
        backup = self.roots[2] / result['backupPath'].lstrip('/')
        self.assertEqual((backup / 'same.txt').read_text(), 'unfinished resolution\n')
        self.assertEqual((self.roots[2] / 'workspace/course/group-work/homework/same.txt').read_text(), 'two\n')

    def test_stale_preview_and_dirty_pull(self):
        self.file(1, 'new.txt', 'one')
        old = self.call(1, 'status')
        self.file(1, 'new.txt', 'two')
        failure = self.call(1, 'commit', token=old['token'], paths=['new.txt'], message='old', error=True)
        self.assertEqual(failure['code'], 'STALE_WORKSPACE')
        self.assertEqual(self.action(1, 'pull', error=True)['code'], 'DIRTY_WORKSPACE')

    def test_symlinks_and_pathspecs(self):
        (self.roots[1] / 'workspace/course/group-work/homework/link').symlink_to(self.remote)
        self.call(1, 'status', error=True)
        (self.roots[1] / 'workspace/course/group-work/homework/link').unlink()
        self.call(1, 'diff', path='../outside', error=True)
        self.commit(1, ':literal.txt', 'literal')
        self.assertEqual(self.call(1, 'diff', path=':literal.txt')['text'], 'literal')

    def test_existing_directory_and_team_change_backup(self):
        self.file(1, 'unpublished.txt', 'keep me')
        first = self.call(1, 'prepare', teamId=2, error=True)
        self.assertEqual(first['code'], 'DIRECTORY_EXISTS')
        result = self.call(1, 'prepare', teamId=2, backupPrevious=True)
        backup = self.roots[1] / result['backupPath'].lstrip('/')
        self.assertEqual((backup / 'unpublished.txt').read_text(), 'keep me')
        self.assertTrue(list((self.roots[1] / 'state').glob('repo-preserved-*')))

    def test_binary_conflict_and_deletion(self):
        self.commit(1, 'binary.dat', 'original\x00')
        self.action(1, 'push')
        self.action(2, 'pull')
        self.commit(1, 'binary.dat', 'one\x00')
        self.action(1, 'push')
        self.commit(2, 'binary.dat', 'two\x00')
        self.action(2, 'pull')
        preview = self.call(2, 'diff', path='binary.dat')
        self.assertTrue(preview['ours']['binary'])
        self.call(2, 'resolve', token=preview['token'], path='binary.dat', choice='theirs')
        self.action(2, 'finish')
        self.action(2, 'push')
        self.assertEqual((self.roots[2] / 'workspace/course/group-work/homework/binary.dat').read_bytes(), b'one\x00')

    def test_delete_modify_conflict(self):
        self.commit(1, 'delete.txt', 'original\n')
        self.action(1, 'push')
        self.action(2, 'pull')
        self.commit(1, 'delete.txt', 'changed\n')
        self.action(1, 'push')
        (self.roots[2] / 'workspace/course/group-work/homework/delete.txt').unlink()
        self.action(2, 'commit', paths=['delete.txt'], message='删除文件')
        self.action(2, 'pull')
        preview = self.call(2, 'diff', path='delete.txt')
        self.assertTrue(preview['ours']['missing'])
        self.call(2, 'resolve', token=preview['token'], path='delete.txt', choice='ours')
        self.action(2, 'finish')
        self.action(2, 'push')
        self.assertNotIn('delete.txt', [file['path'] for file in self.call(1, 'remote')['files']])

    def test_edit_during_conflict_requires_new_preview(self):
        self.conflict()
        preview = self.call(2, 'diff', path='same.txt')
        self.file(2, 'same.txt', 'editor work must survive')
        result = self.call(2, 'resolve', token=preview['token'], path='same.txt', choice='theirs', error=True)
        self.assertEqual(result['code'], 'STALE_WORKSPACE')
        self.assertEqual((self.roots[2] / 'workspace/course/group-work/homework/same.txt').read_text(), 'editor work must survive')

    def test_ignored_symlink_cannot_be_previewed(self):
        (self.roots[1] / 'workspace/course/group-work/homework/.cache').symlink_to(self.remote)
        self.call(1, 'diff', path='.cache/repo.git/config', error=True)

    def legacy_layout(self, user):
        root = self.roots[user]
        group = root / 'workspace/course/group-work'
        staging = root / 'workspace/course/legacy-temp'
        (group / 'homework').rename(staging)
        group.rmdir()
        staging.rename(group)
        (root / 'layout/version').unlink()
        return group

    def test_migration_preserves_uncommitted_ignored_hidden_and_git_state(self):
        self.conflict()
        self.file(2, '.hidden', 'hidden')
        self.file(2, 'node_modules/local/file', 'ignored dependency')
        self.file(2, 'same.txt', 'unfinished resolution')
        before = self.call(2, 'status')
        group = self.legacy_layout(2)
        after = self.call(2, 'status')
        self.assertEqual(after['head'], before['head'])
        self.assertTrue(after['merging'])
        self.assertEqual(after['conflicts'], before['conflicts'])
        self.assertEqual((group / 'homework/.hidden').read_text(), 'hidden')
        self.assertEqual((group / 'homework/node_modules/local/file').read_text(), 'ignored dependency')
        self.assertEqual((group / 'homework/same.txt').read_text(), 'unfinished resolution')
        self.assertEqual(self.call(2, 'status')['token'], after['token'])

    def test_migration_resumes_after_staging_and_final_move(self):
        for user, move_finished in [(1, False), (2, True)]:
            self.file(user, 'unsaved', 'keep')
            group = self.legacy_layout(user)
            staging = group.with_name('.group-work-migrating')
            group.rename(staging)
            journal = self.roots[user] / 'layout/migration'
            journal.write_text('staged' if move_finished else 'start')
            if move_finished:
                group.mkdir()
                staging.rename(group / 'homework')
            self.call(user, 'migrate')
            self.assertEqual((group / 'homework/unsaved').read_text(), 'keep')
            self.assertFalse(journal.exists())

    def test_migration_refuses_conflicts_and_symlinks(self):
        group = self.legacy_layout(1)
        staging = group.with_name('.group-work-migrating')
        staging.mkdir()
        self.assertEqual(self.call(1, 'migrate', error=True)['code'], 'LAYOUT_CONFLICT')
        self.assertTrue((group / 'README.md').exists())
        staging.rmdir()
        group.rename(staging)
        group.symlink_to(staging)
        self.assertEqual(self.call(1, 'migrate', error=True)['code'], 'LAYOUT_CONFLICT')

    def test_corrupt_migration_journal_preserves_original_directory(self):
        self.file(1, 'original.txt', 'keep original')
        group = self.legacy_layout(1)
        (self.roots[1] / 'layout/migration').write_text('')
        self.assertEqual(self.call(1, 'migrate', error=True)['code'], 'LAYOUT_CONFLICT')
        self.assertEqual((group / 'original.txt').read_text(), 'keep original')
        self.assertFalse((self.roots[1] / 'layout/version').exists())

    def test_submission_exports_shared_blobs_not_unpushed_or_local_files(self):
        self.commit(1, 'shared.txt', 'shared')
        self.action(1, 'push')
        self.commit(1, 'private.txt', 'unshared')
        self.file(1, 'unsaved.txt', 'unsaved')
        info = self.call(1, 'submission-info')
        name = str(uuid.uuid4()) + '.zip'
        result = self.call(1, 'export-submission', commit=info['commit'], exportName=name)
        self.assertEqual(result['commit'], info['commit'])
        with zipfile.ZipFile(self.roots[1] / 'state' / name) as archive:
            self.assertEqual(archive.read('shared.txt'), b'shared')
            self.assertNotIn('private.txt', archive.namelist())
            self.assertNotIn('unsaved.txt', archive.namelist())
        self.action(1, 'push')
        self.assertEqual(self.call(1, 'export-submission', commit=info['commit'], exportName=str(uuid.uuid4()) + '.zip', error=True)['code'], 'STALE_SUBMISSION')
        with zipfile.ZipFile(self.roots[1] / 'state' / name) as archive:
            self.assertEqual(archive.read('shared.txt'), b'shared')

    def test_large_files_can_be_shared_and_exported(self):
        work = self.roots[1] / 'workspace/course/group-work/homework'
        paths = ['large-1.bin', 'large-2.bin', 'large-3.bin']
        for filename in paths:
            with (work / filename).open('wb') as output:
                output.truncate(50 * 1024 * 1024)
        self.action(1, 'commit', paths=paths, message='Large files')
        self.action(1, 'push')
        preview = self.call(1, 'remote', path=paths[0])['file']
        self.assertTrue(preview['binary'])
        self.assertEqual(preview['size'], 50 * 1024 * 1024)
        info = self.call(1, 'submission-info')
        name = str(uuid.uuid4()) + '.zip'
        self.call(1, 'export-submission', commit=info['commit'], exportName=name)
        with zipfile.ZipFile(self.roots[1] / 'state' / name) as archive:
            for filename in paths:
                self.assertEqual(archive.getinfo(filename).file_size, 50 * 1024 * 1024)
            self.assertIsNone(archive.testzip())
        with (work / paths[0]).open('ab') as output:
            output.write(b'x')
        failure = self.call(1, 'status', error=True)
        self.assertIn('单文件 50 MB、总计 700 MB', failure['error'])

    def test_submission_does_not_apply_export_ignore_attributes(self):
        self.commit(1, 'deliver.txt', 'deliver')
        self.commit(1, '.gitattributes', 'deliver.txt export-ignore\n')
        self.action(1, 'push')
        info = self.call(1, 'submission-info')
        name = str(uuid.uuid4()) + '.zip'
        self.call(1, 'export-submission', commit=info['commit'], exportName=name)
        with zipfile.ZipFile(self.roots[1] / 'state' / name) as archive:
            self.assertEqual(archive.read('deliver.txt'), b'deliver')

    def test_materials_are_outside_git_and_symlinks_cannot_redirect_writes(self):
        root = self.roots[1]
        source = root / 'materials'
        source.mkdir()
        name = str(uuid.uuid4())
        (source / name).write_text('teacher attachment')
        arguments = dict(assignmentId=1, title='Requirements', instructions='Do the work', materials=[{'stored_name': name, 'filename': 'task.txt'}])
        self.call(1, 'distribute-materials', **arguments)
        target = root / 'workspace/course/group-work/materials/1'
        self.assertIn('Do the work', (target / 'assignment.md').read_text())
        self.assertEqual((target / 'attachments/task.txt').read_text(), 'teacher attachment')
        self.assertEqual(self.call(1, 'status')['changes'], [])
        (target / 'student-notes.txt').write_text('keep notes')
        outside = root / 'outside.txt'
        outside.write_text('unchanged')
        (target / 'attachments/task.txt').unlink()
        (target / 'attachments/task.txt').symlink_to(outside)
        self.call(1, 'distribute-materials', **arguments)
        self.assertEqual(outside.read_text(), 'unchanged')
        self.assertEqual((target / 'student-notes.txt').read_text(), 'keep notes')
        shutil.rmtree(target / 'attachments')
        (target / 'attachments').symlink_to(source)
        self.call(1, 'distribute-materials', error=True, **arguments)
        self.assertFalse((source / 'task.txt').exists())


if __name__ == '__main__':
    unittest.main()
