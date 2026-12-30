import fs from 'fs'
import path from 'path'
import { resolveLidForJid, resolvePnFromLid } from '../lib/database.js'

const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'afk.json')

const NOTIFY_COOLDOWN_MS = 30 * 1000 // anti-spam notifikasi AFK saat di-tag/reply

const globalCache = globalThis.__afkState ?? {
  data: null,
  notified: new Map()
}
globalThis.__afkState = globalCache

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeUserKey(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  return resolveLidForJid(clean) || clean
}

function ensureStore() {
  if (globalCache.data && typeof globalCache.data === 'object') {
    return globalCache.data
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(DB_FILE)) {
    const empty = {}
    const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify(empty, null, 2))
    fs.renameSync(tmpFile, DB_FILE)
    globalCache.data = empty
    return empty
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'))
    globalCache.data = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    globalCache.data = {}
  }
  return globalCache.data
}

function saveStore(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2))
  fs.renameSync(tmpFile, DB_FILE)
  globalCache.data = data
}

function formatDuration(ms = 0) {
  const sec = Math.max(1, Math.floor(Number(ms || 0) / 1000))
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [d && `${d} hari`, h && `${h} jam`, m && `${m} menit`, `${s} detik`]
    .filter(Boolean)
    .join(' ')
}

function pickMentionJid(key = '') {
  const clean = stripDevice(key)
  if (!clean) return ''
  if (clean.endsWith('@lid')) {
    const pn = resolvePnFromLid(clean)
    if (pn && stripDevice(pn).endsWith('@s.whatsapp.net')) {
      return stripDevice(pn)
    }
  }
  return clean
}

function getUserKeys(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return []
  const set = new Set([clean])
  const norm = normalizeUserKey(clean)
  if (norm) set.add(norm)
  const pn = resolvePnFromLid(clean)
  if (pn) set.add(stripDevice(pn))
  return [...set]
}

function findAfkRecord(chatMap, jid = '') {
  if (!chatMap || typeof chatMap !== 'object') return null
  for (const key of getUserKeys(jid)) {
    if (key in chatMap && chatMap[key]) {
      return { key, record: chatMap[key] }
    }
  }
  return null
}

function collectMentionedJids(m) {
  const set = new Set()
  const rawMentions = [
    ...(Array.isArray(m?.mentions) ? m.mentions : []),
    ...(Array.isArray(m?.mentionedJid) ? m.mentionedJid : []),
    ...(Array.isArray(m?.msg?.contextInfo?.mentionedJid) ? m.msg.contextInfo.mentionedJid : [])
  ]
  for (const jid of rawMentions) {
    const clean = stripDevice(jid)
    if (clean) set.add(clean)
  }

  const quotedSender = stripDevice(
    m?.quoted?.sender ||
      m?.quoted?.participant ||
      m?.msg?.contextInfo?.participant ||
      ''
  )
  if (quotedSender) set.add(quotedSender)

  const body = String(m?.text || m?.body || '')
  const textMatches = body.match(/@(\d{5,16})/g) || []
  for (const token of textMatches) {
    const num = token.slice(1)
    set.add(`${num}@s.whatsapp.net`)
    set.add(`${num}@lid`)
  }

  return [...set]
}

function canNotify(chatId, targetKey) {
  const mapKey = `${chatId}::${targetKey}`
  const now = Date.now()
  const last = globalCache.notified.get(mapKey) || 0
  if (now - last < NOTIFY_COOLDOWN_MS) return false
  globalCache.notified.set(mapKey, now)
  return true
}

let handler = async (m, { conn, text = '', usedPrefix = '.' }) => {
  const activeConn = conn || this
  const chatId = stripDevice(m.chat)
  const senderKey = normalizeUserKey(m.sender) || stripDevice(m.sender)
  const reason = String(text || '').trim() || 'Tanpa alasan'
  const now = Date.now()

  const store = ensureStore()
  if (!store[chatId] || typeof store[chatId] !== 'object') {
    store[chatId] = {}
  }

  store[chatId][senderKey] = {
    name: m.pushName || stripDevice(senderKey).split('@')[0],
    reason,
    since: now
  }
  saveStore(store)

  const mention = pickMentionJid(senderKey)
  const num = stripDevice(mention || senderKey).split('@')[0]

  return activeConn.sendMessage(
    m.chat,
    {
      text:
        `💤 *MODE AFK AKTIF*\n\n` +
        `• *User:* @${num}\n` +
        `• *Alasan:* ${reason}\n\n` +
        `Ketik pesan apa saja untuk menonaktifkan AFK (atau *${usedPrefix}afk* lagi untuk update alasan).`,
      mentions: mention ? [mention] : [],
      mentionedJid: mention ? [mention] : []
    },
    { quoted: m?.raw || m }
  )
}

handler.before = async function beforeAfk(m, { conn } = {}) {
  const activeConn = conn || this
  if (!m?.isGroup || !m?.chat || !m?.sender) return false
  if (m.mtype === 'protocolMessage' || m.mtype === 'reactionMessage') return false

  const chatId = stripDevice(m.chat)
  const store = ensureStore()
  const chatMap = store[chatId]
  if (!chatMap || typeof chatMap !== 'object') return false

  const body = String(m?.text || m?.body || '').trim()
  const isAfkCommand = /^[.!#/]?afk\b/i.test(body)
  const quotedObj = m?.raw || m

  // 1. Jika pengirim sendiri sedang AFK dan mengirim pesan selain .afk, hapus status AFK-nya
  const selfFound = findAfkRecord(chatMap, m.sender)
  if (selfFound && !isAfkCommand) {
    const elapsed = formatDuration(Date.now() - Number(selfFound.record.since || Date.now()))
    const oldReason = selfFound.record.reason || 'Tanpa alasan'
    delete chatMap[selfFound.key]
    if (!Object.keys(chatMap).length) {
      delete store[chatId]
    }
    saveStore(store)

    const mention = pickMentionJid(selfFound.key)
    const num = stripDevice(mention || selfFound.key).split('@')[0]

    await activeConn
      .sendMessage(
        m.chat,
        {
          text:
            `👋 Selamat datang kembali, @${num}!\n` +
            `Status *AFK* (${oldReason}) berakhir setelah *${elapsed}*.`,
          mentions: mention ? [mention] : [],
          mentionedJid: mention ? [mention] : []
        },
        { quoted: quotedObj }
      )
      .catch(() => {})
  }

  // 2. Jika ada pengguna yang sedang AFK di-tag atau di-reply
  const mentionedJids = collectMentionedJids(m)
  if (!mentionedJids.length) return false

  const matchedTargets = new Map()
  for (const jid of mentionedJids) {
    const found = findAfkRecord(chatMap, jid)
    if (!found) continue
    if (getUserKeys(m.sender).includes(found.key)) continue
    matchedTargets.set(found.key, found.record)
  }

  if (!matchedTargets.size) return false

  const lines = []
  const mentions = []

  for (const [key, record] of matchedTargets.entries()) {
    if (!canNotify(chatId, key)) continue
    const mention = pickMentionJid(key)
    if (mention) mentions.push(mention)
    const num = stripDevice(mention || key).split('@')[0]
    const elapsed = formatDuration(Date.now() - Number(record.since || Date.now()))
    lines.push(`• @${num} — *${record.reason || 'Tanpa alasan'}* (${elapsed} lalu)`)
  }

  if (!lines.length) return false

  const uniqueMentions = [...new Set(mentions)]
  await activeConn
    .sendMessage(
      m.chat,
      {
        text: `💤 *PENGGUNA SEDANG AFK*\n\n${lines.join('\n')}`,
        mentions: uniqueMentions,
        mentionedJid: uniqueMentions
      },
      { quoted: quotedObj }
    )
    .catch(() => {})

  return false
}

handler.help = ['afk [alasan]']
handler.tags = ['group']
handler.command = ['afk']
handler.group = true

export default handler