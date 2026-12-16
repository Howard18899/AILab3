// Each line represents one student. Prefer spreadsheet tabs so commas in pasted names survive.
function fields(line, number) {
  const separators = line.includes('\t') ? '\t' : ',，'
  const result = []
  let value = ''
  let quoted = false
  let closed = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c !== '"') value += c
      else if (line[i + 1] === '"') { value += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (separators.includes(c)) {
      result.push(closed ? value : value.trim())
      value = ''
      closed = false
    } else if (closed) {
      if (c.trim()) throw new Error(`第 ${number} 行引号后的内容格式有误`)
    } else if (c === '"' && !value.trim()) {
      quoted = true
      value = ''
    } else value += c
  }
  if (quoted) throw new Error(`第 ${number} 行缺少结束引号，每名学生请填写一行`)
  result.push(closed ? value : value.trim())
  return result
}

export function parseStudentList(text, { allowUsernameOnly = false } = {}) {
  const rows = []
  const seen = new Map()
  let first = true
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue
    const n = index + 1
    const parts = fields(line, n)
    const username = parts[0].trim()
    const name = (parts[1] || '').trim()
    const key = username.toLowerCase()
    const heading = first && ['学号', '账号', 'username'].includes(key) &&
      ['姓名', '学生姓名', 'name', 'displayname', 'display name'].includes(name.toLowerCase())
    first = false
    if (heading) continue
    if (parts.length > 3 || !username || (!allowUsernameOnly && !name))
      throw new Error(`第 ${n} 行应填写账号、姓名和可选密码`)
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/i.test(username))
      throw new Error(`第 ${n} 行账号须为 3–32 位，以字母或数字开头，可使用点、横线或下划线`)
    if (seen.has(key)) throw new Error(`第 ${n} 行账号与第 ${seen.get(key)} 行重复`)
    if (name.length > 50) throw new Error(`第 ${n} 行姓名不能超过 50 个字符`)
    const password = parts[2] || undefined
    if (password && (password.length < 8 || password.length > 128))
      throw new Error(`第 ${n} 行密码长度须为 8 至 128 位`)
    seen.set(key, n)
    rows.push({ username, displayName: name || username, password })
    if (rows.length > 200) throw new Error('每次最多创建 200 个账号，请分批导入')
  }
  if (!rows.length) throw new Error('请输入至少一名学生的信息')
  return rows
}
