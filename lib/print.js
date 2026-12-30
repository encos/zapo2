import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import chalk from 'chalk'
import { resolvePnFromLid } from './database.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.resolve(__dirname, '../logs')
const BOT_LOG_FILE = path.join(LOGS_DIR, 'bot.log')

const LOG_RETENTION_MS = 60 * 60 * 1000 // 1 jam
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000 // cek pembersihan tiap 5 menit

const DATE_KEY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

const TIME_FMT = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
})

const BORDER_TOP = chalk.gray('─'.repeat(30))
const BORDER_BOTTOM = chalk.gray('└' + '─'.repeat(60))

let logQueue = Promise.resolve()
let currentLogDateKey = ''
let cleanupTimer = null
let logsDirReady = false

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function extractNumberOnly(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return 'unknown'
  const userPart = clean.split('@')[0] || ''
  const digits = userPart.replace(/\D/g, '')
  return digits || userPart || 'unknown'
}

function getWibDateKey(ts = Date.now()) {
  const parts = DATE_KEY_FMT.formatToParts(new Date(ts))
  const y = parts.find((p) => p.type === 'year')?.value || '0000'
  const m = parts.find((p) => p.type === 'month')?.value || '00'
  const d = parts.find((p) => p.type === 'day')?.value || '00'
  return `${y}-${m}-${d}`
}

function formatWibTime(ts = Date.now()) {
  return TIME_FMT.format(new Date(ts))
}

function formatBytes(bytes = 0) {
  const n = Number(bytes) || 0
  if (n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function resolveMediaSize(m) {
  const msg = m?.msg || m?.message?.[m?.mtype] || {}
  const rawLen = msg?.fileLength
  if (typeof rawLen === 'number') return rawLen
  if (typeof rawLen === 'string') return Number(rawLen) || 0
  if (rawLen && typeof rawLen === 'object') {
    if (typeof rawLen.low === 'number') return rawLen.low
    if (typeof rawLen.toNumber === 'function') return rawLen.toNumber()
  }
  return 0
}

function formatActor(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return 'unknown'
  if (clean.endsWith('@lid')) {
    const pn = resolvePnFromLid(clean)
    return pn ? extractNumberOnly(pn) : extractNumberOnly(clean)
  }
  return extractNumberOnly(clean)
}

async function ensureLogsDir() {
  if (logsDirReady) return
  await fs.promises.mkdir(LOGS_DIR, { recursive: true })
  logsDirReady = true
}

export async function cleanupExpiredLogs(now = Date.now(), retentionMs = LOG_RETENTION_MS) {
  await ensureLogsDir()
  const cutoff = now - retentionMs

  const logFiles = await fs.promises.readdir(LOGS_DIR).catch(() => [])
  for (let i = 0; i < logFiles.length; i++) {
    const file = logFiles[i]
    if (!/^bot-\d{4}-\d{2}-\d{2}\.log$/.test(file)) continue
    const fullPath = path.join(LOGS_DIR, file)
    const stat = await fs.promises.stat(fullPath).catch(() => null)
    if (stat?.isFile() && stat.mtimeMs < cutoff) {
      await fs.promises.unlink(fullPath).catch(() => {})
    }
  }

  // Jika bot.log sudah kedaluwarsa, kosongkan dengan truncate tanpa baca ulang ke RAM
  const botStat = await fs.promises.stat(BOT_LOG_FILE).catch(() => null)
  if (botStat?.isFile() && botStat.size > 0 && botStat.mtimeMs < cutoff) {
    await fs.promises.truncate(BOT_LOG_FILE, 0).catch(() => {})
  }
}

export function startLogAutoCleanup(retentionMs = LOG_RETENTION_MS) {
  if (cleanupTimer) return cleanupTimer

  cleanupTimer = setInterval(() => {
    logQueue = logQueue
      .catch(() => {})
      .then(() => cleanupExpiredLogs(Date.now(), retentionMs))
      .catch(() => {})
  }, CLEANUP_INTERVAL_MS)

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref()
  }
  return cleanupTimer
}

export function stopLogAutoCleanup() {
  if (!cleanupTimer) return
  clearInterval(cleanupTimer)
  cleanupTimer = null
}

function enqueueDailyLog(plainLine, ts = Date.now()) {
  const dateKey = getWibDateKey(ts)
  const line = `[${dateKey}] ${plainLine}\n`

  startLogAutoCleanup()

  logQueue = logQueue
    .catch(() => {})
    .then(async () => {
      await ensureLogsDir()

      // Rotasi harian via stream/append agar tidak memuat seluruh file ke RAM
      if (currentLogDateKey && currentLogDateKey !== dateKey) {
        const stat = await fs.promises.stat(BOT_LOG_FILE).catch(() => null)
        if (stat?.isFile() && stat.size > 0) {
          const archivePath = path.join(LOGS_DIR, `bot-${currentLogDateKey}.log`)
          const archiveStat = await fs.promises.stat(archivePath).catch(() => null)
          if (!archiveStat) {
            await fs.promises.rename(BOT_LOG_FILE, archivePath).catch(() => {})
          } else {
            await new Promise((resolve) => {
              const rs = fs.createReadStream(BOT_LOG_FILE)
              const ws = fs.createWriteStream(archivePath, { flags: 'a' })
              rs.on('error', resolve)
              ws.on('error', resolve)
              ws.on('finish', resolve)
              rs.pipe(ws)
            })
            await fs.promises.truncate(BOT_LOG_FILE, 0).catch(() => {})
          }
        }
      }

      currentLogDateKey = dateKey
      await fs.promises.appendFile(BOT_LOG_FILE, line, 'utf-8')
    })

  return logQueue
}

export async function printMessage(m, conn = null, options = {}) {
  if (!m || typeof m !== 'object') return
  if (m.mtype === 'protocolMessage' || m.mtype === 'reactionMessage') return

  const now = Date.now()
  const time = formatWibTime(now)
  const isGroup = Boolean(m.isGroup)
  const scopePlain = isGroup ? 'GROUP' : 'PRIVATE'
  const scopeColored = isGroup ? chalk.cyan.bold('GROUP') : chalk.magenta.bold('PRIVATE')

  const chat = extractNumberOnly(m.chat || '')
  const groupTitle = isGroup ? m?.metadata?.subject || '' : ''
  const sender = formatActor(m.sender || '')
  const name = m.pushName || 'User'
  const mtype = m.mtype || 'text'
  const bytes = formatBytes(resolveMediaSize(m))
  const sizePlain = bytes ? ` [${bytes}]` : ''
  const sizeBadge = bytes ? chalk.gray(` (${bytes})`) : ''

  const bodyRaw = String(m.text || m.body || '').replace(/\s+/g, ' ').trim()
  const preview = bodyRaw
    ? bodyRaw.length > 180
      ? `${bodyRaw.slice(0, 180)}...`
      : bodyRaw
    : `<${mtype}>`

  const botNamePlain = conn?.user?.name || 'BOT'
  const botNameColored = chalk.green.bold(botNamePlain)
  const chatLabel = groupTitle ? `${groupTitle} (${chat})` : chat

  console.log(
    [
      chalk.gray('┌') + ` ${chalk.gray(`[${time}]`)} ${scopeColored} ${BORDER_TOP}`,
      chalk.gray('│') + ` ${chalk.bold('Bot    :')} ${botNameColored}`,
      chalk.gray('│') + ` ${chalk.bold('Sender :')} ${chalk.yellow(name)} ${chalk.white(`(${sender})`)}`,
      chalk.gray('│') + ` ${chalk.bold('Chat   :')} ${chalk.blue(chatLabel)}`,
      chalk.gray('│') + ` ${chalk.bold('Type   :')} ${chalk.white(mtype)}${sizeBadge}`,
      chalk.gray('│') + ` ${chalk.bold('Text   :')} ${preview}`,
      BORDER_BOTTOM
    ].join('\n')
  )

  if (options.fileLog !== false) {
    const plainLine = [
      `[${time}]`,
      scopePlain,
      botNamePlain,
      `${name} (${sender})`,
      '->',
      chatLabel,
      `[${mtype}]${sizePlain}:`,
      preview
    ].join(' ')

    enqueueDailyLog(plainLine, now).catch(() => {})
  }
}

export function flushPrintLogs() {
  return logQueue
}

export default printMessage