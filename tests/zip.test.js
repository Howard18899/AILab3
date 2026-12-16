import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { after, test } from 'node:test'
import { createZip, mergeZips } from '../server/zip.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-zip-test-'))
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('compressed streaming ZIP round-trips UTF-8, binary and empty files with valid CRCs', async () => {
  const inputs = [
    ['学生/对话记录.jsonl', Buffer.from('重复的对话正文\n'.repeat(100_000))],
    ['binary.bin', randomBytes(128 * 1024)],
    ['empty.txt', Buffer.alloc(0)]
  ]
  const entries = inputs.map(([name, data], index) => {
    const filename = path.join(root, `input-${index}`)
    fs.writeFileSync(filename, data)
    return { path: filename, name }
  })
  const archive = path.join(root, 'all.zip')
  const progress = []
  await createZip(archive, entries, { onProgress: (value) => progress.push(value) })
  assert.equal(progress.at(-1).completed, 3)
  assert.equal(progress.at(-1).inputBytes, inputs.reduce((sum, [, data]) => sum + data.length, 0))
  assert.ok(progress.some((value) => value.completed === 0 && value.inputBytes > 0 && value.inputBytes < value.totalBytes))
  const script = `import json,sys,zipfile,pathlib
with zipfile.ZipFile(sys.argv[1]) as z:
 assert z.testzip() is None
 for i,n in enumerate(z.namelist()):
  assert z.read(n) == pathlib.Path(sys.argv[2], 'input-'+str(i)).read_bytes()
  assert z.getinfo(n).compress_type == zipfile.ZIP_DEFLATED
 print(json.dumps(z.namelist(), ensure_ascii=False))`
  assert.deepEqual(JSON.parse(execFileSync('python3', ['-c', script, archive, root], { encoding: 'utf8' })), inputs.map(([name]) => name))
  assert.ok(fs.statSync(archive).size < inputs.reduce((sum, [, data]) => sum + data.length, 0) / 4)
})

test('empty ZIP is valid and failures remove partially written archives', async () => {
  const empty = path.join(root, 'empty.zip')
  await createZip(empty, [])
  execFileSync('python3', ['-c', 'import sys,zipfile; assert zipfile.ZipFile(sys.argv[1]).namelist() == []', empty])
  const broken = path.join(root, 'broken.zip')
  await assert.rejects(createZip(broken, [{ name: 'missing', path: path.join(root, 'missing') }]), /ENOENT/)
  assert.equal(fs.existsSync(broken), false)
  await assert.rejects(createZip(path.join(root, 'missing-dir', 'archive.zip'), []), /ENOENT/)
})

test('merging cached ZIPs copies compressed members without nesting and validates every CRC', async () => {
  const parts = []
  for (const [index, content] of ['中文\n'.repeat(10000), '', 'another student'].entries()) {
    const input = path.join(root, `merge-input-${index}`)
    const part = path.join(root, `part-${index}.zip`)
    fs.writeFileSync(input, content)
    await createZip(part, [{ path: input, name: `学生${index}/作业.txt` }])
    parts.push(part)
  }
  const output = path.join(root, 'merged.zip')
  const progress = []
  await mergeZips(output, parts, { onProgress: (value) => progress.push(value) })
  assert.equal(progress.at(-1).completed, 3)
  assert.equal(progress.at(-1).inputBytes, progress.at(-1).totalBytes)
  execFileSync('python3', ['-c', `import sys,zipfile,struct,pathlib
with zipfile.ZipFile(sys.argv[1]) as merged:
 assert merged.testzip() is None
 for i,part in enumerate(sys.argv[2:]):
  with zipfile.ZipFile(part) as original:
   a=original.infolist()[0]; b=merged.getinfo(a.filename)
   assert original.read(a)==merged.read(b)
   def compressed(filename,info):
    data=pathlib.Path(filename).read_bytes(); offset=info.header_offset
    n,e=struct.unpack_from('<HH',data,offset+26)
    start=offset+30+n+e
    return data[start:start+info.compress_size]
   assert compressed(part,a)==compressed(sys.argv[1],b)
 assert len(merged.namelist())==3`, output, ...parts])
  await assert.rejects(mergeZips(path.join(root, 'duplicates.zip'), [parts[0], parts[0]]), /路径重复/)
  const corrupt = path.join(root, 'corrupt.zip')
  fs.writeFileSync(corrupt, fs.readFileSync(parts[0]).subarray(0, 45))
  await assert.rejects(mergeZips(path.join(root, 'broken-merge.zip'), [corrupt]), /不完整/)
  const empty = path.join(root, 'empty-merge.zip')
  await mergeZips(empty, [])
  execFileSync('python3', ['-c', 'import sys,zipfile; assert zipfile.ZipFile(sys.argv[1]).namelist()==[]', empty])
})
