import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseStudentList } from '../src/student-list.js'

test('Roster import preserves leading zeroes, spreadsheet columns and commas in quoted fields', () => {
  assert.deepEqual(parseStudentList('\ufeff"账号","姓名","初始密码"\r\n"00123","张,三","ab""c,1234"\r\n'), [
    { username:'00123', displayName:'张,三', password:'ab"c,1234' }
  ])
  assert.deepEqual(parseStudentList('学号\t姓名\n202701\tChen, Lin\t\n202702，张三，\n'), [
    { username:'202701', displayName:'Chen, Lin', password:undefined },
    { username:'202702', displayName:'张三', password:undefined }
  ])
  assert.equal(parseStudentList('stu01', { allowUsernameOnly:true })[0].displayName,'stu01')
  assert.equal(parseStudentList('username,王同学')[0].username,'username')
})

test('Roster import rejects incomplete and duplicate rows without publishing their passwords', () => {
  assert.throws(()=>parseStudentList('账号,姓名\nAbc,张三\nabc,李四'),/第 3 行账号与第 2 行重复/)
  assert.throws(()=>parseStudentList('stu01,'),/第 1 行应填写/)
  assert.throws(()=>parseStudentList('stu01,"张三'),/缺少结束引号/)
  assert.throws(()=>parseStudentList('stu01,张三,secret'),error=>error.message.includes('密码长度')&&!error.message.includes('secret'))
  assert.throws(()=>parseStudentList('_123,张三'),/以字母或数字开头/)
  assert.throws(()=>parseStudentList('stu01,张三,abcdefgh,其他'),/第 1 行应填写/)
  const lines=Array.from({length:201},(_,i)=>'stu'+i+',姓名'+i)
  assert.equal(parseStudentList(lines.slice(0,200).join('\n')).length,200)
  assert.throws(()=>parseStudentList(lines.join('\n')),/最多创建 200/)
})
