import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { createDeflateRaw } from 'node:zlib'

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

function crc32(buffer, seed = 0xffffffff) {
  let value = seed
  for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8)
  return value >>> 0
}

function dosTime(date) {
  const year = Math.max(1980, date.getFullYear())
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  }
}

async function write(output, buffer) {
  if (output.destroyed) throw output.errored || new Error('ZIP 输出已关闭')
  if (!output.write(buffer)) await once(output, 'drain')
}

export function filesUnder(root, prefix = '') {
  const result = []
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const diskPath = path.join(directory, entry.name)
      const entryPath = path.posix.join(prefix, relative, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(diskPath, path.posix.join(relative, entry.name))
      else if (entry.isFile()) result.push({ path: diskPath, name: entryPath })
    }
  }
  walk(root)
  return result
}

export async function createZip(outputPath, entries, options = {}) {
  if (entries.length > 65535) throw new Error('ZIP 内文件超过 65535 个，请缩小单次收取范围')
  const output = fs.createWriteStream(outputPath, { mode: 0o600 })
  const completion = finished(output)
  completion.catch(() => {})
  const central = []
  let offset = 0
  let inputBytes = 0
  let lastProgressAt = 0
  try {
    const totalBytes = entries.reduce((total, entry) => total + fs.statSync(entry.path).size, 0)
    for (const [index, entry] of entries.entries()) {
      const stat = fs.statSync(entry.path)
      if (stat.size > 0xffffffff) throw new Error('ZIP 单个文件超过 4 GB，请缩小单次收取范围')
      const name = Buffer.from(String(entry.name).replaceAll('\\', '/'))
      if (name.length > 65535) throw new Error('ZIP 文件名过长')
      const stamp = dosTime(stat.mtime)
      const header = Buffer.alloc(30)
      // UTF-8 + a trailing data descriptor allow compression and CRC in one read.
      header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x808, 6)
      header.writeUInt16LE(8, 8); header.writeUInt16LE(stamp.time, 10); header.writeUInt16LE(stamp.date, 12)
      header.writeUInt16LE(name.length, 26); header.writeUInt16LE(0, 28)
      await write(output, header); await write(output, name)
      const localOffset = offset
      offset += header.length + name.length
      let crc = 0xffffffff
      let size = 0
      let compressedSize = 0
      await pipeline(fs.createReadStream(entry.path), new Transform({
        transform(chunk, encoding, callback) {
          crc = crc32(chunk, crc)
          size += chunk.length
          inputBytes += chunk.length
          if (Date.now() - lastProgressAt >= 400) {
            options.onProgress?.({ completed: index, total: entries.length, inputBytes, totalBytes, outputBytes: offset, currentFile: entry.name })
            lastProgressAt = Date.now()
          }
          callback(size > 0xffffffff ? new Error('ZIP 单个文件超过 4 GB') : null, chunk)
        }
      }), createDeflateRaw({ level: 1 }), async (source) => {
        for await (const chunk of source) {
          if (offset + chunk.length + 16 > 0xffffffff) throw new Error('ZIP 汇总超过 4 GB，请缩小单次收取范围')
          await write(output, chunk)
          compressedSize += chunk.length
          offset += chunk.length
        }
      })
      const checksum = (crc ^ 0xffffffff) >>> 0
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(checksum, 4)
      descriptor.writeUInt32LE(compressedSize, 8); descriptor.writeUInt32LE(size, 12)
      await write(output, descriptor)
      offset += descriptor.length
      central.push({ name, checksum, size, compressedSize, stamp, offset: localOffset })
      options.onProgress?.({ completed: index + 1, total: entries.length, inputBytes, totalBytes, outputBytes: offset, currentFile: entry.name })
    }
    const centralOffset = offset
    for (const entry of central) {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(0x0314, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(0x808, 8)
      header.writeUInt16LE(8, 10); header.writeUInt16LE(entry.stamp.time, 12); header.writeUInt16LE(entry.stamp.date, 14)
      header.writeUInt32LE(entry.checksum, 16); header.writeUInt32LE(entry.compressedSize, 20); header.writeUInt32LE(entry.size, 24)
      header.writeUInt16LE(entry.name.length, 28); header.writeUInt32LE(0, 38); header.writeUInt32LE(entry.offset, 42)
      if (offset + header.length + entry.name.length + 22 > 0xffffffff) throw new Error('ZIP 汇总超过 4 GB，请缩小单次收取范围')
      await write(output, header); await write(output, entry.name); offset += header.length + entry.name.length
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(offset - centralOffset, 12); end.writeUInt32LE(centralOffset, 16)
    await write(output, end)
    output.end()
    await completion
  } catch (error) {
    output.destroy()
    await completion.catch(() => {})
    fs.rmSync(outputPath, { force: true })
    throw error
  }
}

// Only accepts ZIP32 archives produced by createZip. Copy compressed member
// bytes verbatim, then rebuild the central directory with their new offsets.
// This preserves the flat student directories without recompressing old work.
export async function mergeZips(outputPath, archives, options = {}) {
  const parts = archives.map((filename) => {
    const fd = fs.openSync(filename, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const end = Buffer.alloc(22)
      if (size < 22 || fs.readSync(fd, end, 0, 22, size - 22) !== 22 || end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(20) !== 0) throw new Error('导出分片 ZIP 不完整')
      const count = end.readUInt16LE(10)
      const centralSize = end.readUInt32LE(12)
      const dataSize = end.readUInt32LE(16)
      if (dataSize + centralSize + 22 !== size || end.readUInt32LE(4) !== 0 || end.readUInt16LE(8) !== count) throw new Error('导出分片 ZIP 格式无效')
      const directory = Buffer.alloc(centralSize)
      if (fs.readSync(fd, directory, 0, centralSize, dataSize) !== centralSize) throw new Error('导出分片 ZIP 不完整')
      const entries = []
      let cursor = 0
      while (cursor < directory.length) {
        if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== 0x02014b50) throw new Error('导出分片目录损坏')
        const length = 46 + directory.readUInt16LE(cursor + 28) + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32)
        if (cursor + length > directory.length) throw new Error('导出分片目录损坏')
        const header = Buffer.from(directory.subarray(cursor, cursor + length))
        if (header.readUInt16LE(8) !== 0x808 || header.readUInt16LE(10) !== 8 || header.readUInt32LE(42) >= dataSize) throw new Error('导出分片格式不受支持')
        entries.push(header)
        cursor += length
      }
      if (entries.length !== count) throw new Error('导出分片条目不完整')
      return { filename, dataSize, entries }
    } finally { fs.closeSync(fd) }
  })
  const count = parts.reduce((sum, part) => sum + part.entries.length, 0)
  const totalBytes = parts.reduce((sum, part) => sum + part.dataSize, 0)
  const finalSize = totalBytes + 22 + parts.reduce((sum, part) => sum + part.entries.reduce((size, entry) => size + entry.length, 0), 0)
  if (count > 65535 || finalSize > 0xffffffff) throw new Error('ZIP 汇总超过 ZIP32 容量限制，请缩小单次收取范围')
  const names = new Set()
  for (const part of parts) for (const entry of part.entries) {
    const name = entry.subarray(46, 46 + entry.readUInt16LE(28)).toString('utf8')
    if (names.has(name)) throw new Error('导出文件路径重复')
    names.add(name)
  }
  const output = fs.createWriteStream(outputPath, { mode: 0o600 })
  const completion = finished(output)
  completion.catch(() => {})
  let offset = 0
  let completed = 0
  let lastReportAt = 0
  try {
    for (const part of parts) {
      const base = offset
      if (part.dataSize) for await (const chunk of fs.createReadStream(part.filename, { start: 0, end: part.dataSize - 1 })) {
        await write(output, chunk)
        offset += chunk.length
        if (Date.now() - lastReportAt >= 400) {
          options.onProgress?.({ stage: 'assembling', completed, total: count, inputBytes: offset, totalBytes, outputBytes: offset })
          lastReportAt = Date.now()
        }
      }
      for (const entry of part.entries) entry.writeUInt32LE(entry.readUInt32LE(42) + base, 42)
      completed += part.entries.length
      options.onProgress?.({ stage: 'assembling', completed, total: count, inputBytes: offset, totalBytes, outputBytes: offset })
    }
    for (const part of parts) for (const entry of part.entries) { await write(output, entry); offset += entry.length }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(count, 8)
    end.writeUInt16LE(count, 10)
    end.writeUInt32LE(offset - totalBytes, 12)
    end.writeUInt32LE(totalBytes, 16)
    await write(output, end)
    output.end()
    await completion
  } catch (error) {
    output.destroy()
    await completion.catch(() => {})
    fs.rmSync(outputPath, { force: true })
    throw error
  }
}
