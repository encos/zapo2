import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { fileURLToPath } from 'url'
import config from '../config.js'
import { resolvePnFromLid } from '../lib/database.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const MAX_ZIP_BYTES = 64 * 1024 * 1024
const EXCLUDED_NAMES = new Set([
  'node_modules',
  '.git',
  '.RecycleBin',
  '.XMPanelsMinify',
  '.npm',
  '.config',
  '.cache',
  'package-lock.json',
  'tmp',
  'logs',
  'backups',
  '.DS_Store',
  'yt-dlp'
])

function formatBytes(bytes = 0) {
  const b = Number(bytes) || 0
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  return `${(b / (1024 * 1024)).toFixed(2)} MB`
}

function getTimestampWib() {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
    .format(new Date())
    .replace(/[:\s]/g, '-')
}

async function getBackupTargets(includeDb = true) {
  const entries = await fs.promises.readdir(projectRoot, { withFileTypes: true })
  return entries
    .map((e) => e.name)
    .filter((name) => {
      if (EXCLUDED_NAMES.has(name)) return false
      if (name.endsWith('.zip') || name.endsWith('.tar.gz')) return false
      if (!includeDb && name === 'data') return false
      return true
    })
}

async function createZipWithZipCli(archivePath, targets) {
  const excludeArgs = [
    '-x',
    'node_modules/*',
    '*/node_modules/*',
    '.git/*',
    '*/.git/*',
    'session/*',
    'sessions/*',
    'tmp/*',
    'backups/*',
    '*.zip',
    '*.tar.gz'
  ]
  await execFileAsync('zip', ['-rq', archivePath, ...targets, ...excludeArgs], {
    cwd: projectRoot
  })
}

async function createZipWithPython(archivePath, targets) {
  const script = `
import os, sys, zipfile
root = sys.argv[1]
out_zip = sys.argv[2]
targets = sys.argv[3:]
excluded_dirs = {'node_modules', '.git', 'session', 'sessions', 'tmp', 'backups'}
excluded_exts = ('.zip', '.tar.gz', '.sqlite-wal', '.sqlite-shm')

with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for name in targets:
        base = os.path.join(root, name)
        if not os.path.exists(base):
            continue
        if os.path.isfile(base):
            if not name.endswith(excluded_exts):
                zf.write(base, name)
            continue
        for cur, dirs, files in os.walk(base):
            dirs[:] = [d for d in dirs if d not in excluded_dirs]
            for f in files:
                if f.endswith(excluded_exts) or f == '.DS_Store':
                    continue
                full = os.path.join(cur, f)
                rel = os.path.relpath(full, root)
                zf.write(full, rel)
`
  await execFileAsync('python3', ['-c', script, projectRoot, archivePath, ...targets])
}

async function createZipBackup(archivePath, includeDb = true) {
  const targets = await getBackupTargets(includeDb)
  if (!targets.length) {
    throw new Error('Tidak ada file/folder source code yang bisa di-backup.')
  }
  try {
    await createZipWithZipCli(archivePath, targets)
    return 'zip'
  } catch {
    await createZipWithPython(archivePath, targets)
    return 'python3 zipfile'
  }
}

function resolveTargetJid(m) {
  const chat = String(m?.chat || '')
  if (!chat) return ''
  if (chat.endsWith('@lid')) {
    const mapped = resolvePnFromLid(chat)
    if (mapped) return mapped
  }
  return chat
}

async function sendZipDocument(conn, { targetJid, buffer, fileName, caption }) {
  const bytes = new Uint8Array(buffer)
  const errors = []

  if (typeof conn?.sendMessage === 'function') {
    try {
      const res = await conn.sendMessage(targetJid, {
        document: buffer,
        fileName,
        mimetype: 'application/zip',
        caption
      })
      if (res) return res
    } catch (e) {
      errors.push(`sendMessage: ${e?.message || e}`)
    }
  }

  const zapMsg = conn?._client?.message
  if (typeof zapMsg?.send === 'function') {
    try {
      const res = await zapMsg.send(targetJid, {
        type: 'document',
        media: bytes,
        fileName,
        mimetype: 'application/zip',
        caption
      })
      if (res) return res
    } catch (e) {
      errors.push(`client.message.send: ${e?.message || e}`)
    }
  }

  if (typeof conn?.sendFile === 'function') {
    try {
      const res = await conn.sendFile(targetJid, buffer, fileName, caption, null)
      if (res) return res
    } catch (e) {
      errors.push(`sendFile: ${e?.message || e}`)
    }
  }

  throw new Error(errors.join(' | ') || 'Tidak ada method kirim dokumen yang berhasil.')
}

let handler = async (m, { conn, args, usedPrefix }) => {
  const skipDb = args.some((a) => ['--no-db', 'nodb', 'no-db'].includes(String(a).toLowerCase()))
  const includeDb = !skipDb

  const botSlug = String(config.botName || 'zapo-bot')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
  const fileName = `${botSlug}-backup-${getTimestampWib()}.zip`
  const tmpDir = path.join(os.tmpdir(), 'zapo-backups')
  const archivePath = path.join(tmpDir, fileName)
  const targetJid = resolveTargetJid(m)

  await m.react?.('📦')

  try {
    await fs.promises.mkdir(tmpDir, { recursive: true })
    const engine = await createZipBackup(archivePath, includeDb)

    const stat = await fs.promises.stat(archivePath)
    if (!stat?.size) {
      throw new Error('File backup .zip kosong.')
    }
    if (stat.size > MAX_ZIP_BYTES) {
      throw new Error(`Ukuran backup (${formatBytes(stat.size)}) melebihi batas ${formatBytes(MAX_ZIP_BYTES)}.`)
    }

    const buffer = await fs.promises.readFile(archivePath)
    const caption = [
      '*Backup Source Code (.zip) Berhasil*',
      `• File: \`${fileName}\``,
      `• Target: \`${targetJid}\``,
      `• Ukuran: ${formatBytes(stat.size)}`,
      `• Engine: ${engine}`,
      `• Termasuk \`data/\`: ${includeDb ? 'Ya' : `Tidak (pakai *${usedPrefix}backupsc* untuk menyertakan)`}`
    ].join('\n')

    const res = await sendZipDocument(conn, { targetJid, buffer, fileName, caption })
    console.log('[BACKUP SENT]', { targetJid, fileName, id: res?.key?.id || res?.id || null })
    await m.react?.('✅')
  } catch (err) {
    console.error('[BACKUP ERROR]', err)
    await m.react?.('❌')
    await m.reply(`Gagal mengirim backup .zip: ${err?.message || err}`)
  } finally {
    await fs.promises.rm(archivePath, { force: true }).catch(() => {})
  }
}

handler.help = ['backupsc']
handler.tags = ['owner']
handler.command = ['backupsc']
handler.owner = true

export default handler