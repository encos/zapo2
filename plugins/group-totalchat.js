import fs from 'fs'
import path from 'path'
import { isGroupAdmin } from '../lib/simple.js'
import { resolveLidForJid, resolvePnFromLid } from '../lib/database.js'

const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'totalchat.json')

const globalCache = globalThis.__totalChatState ?? {
  data: null,
  dirty: false,
  saveTimer: null
}
globalThis.__totalChatState = globalCache

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeUserKey(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  if (clean.endsWith('@lid')) return clean
  const pnToLid = resolveLidForJid(clean)
  return pnToLid || clean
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

function flushStoreNow() {
  if (!globalCache.dirty || !globalCache.data) return
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpFile, JSON.stringify(globalCache.data, null, 2))
  fs.renameSync(tmpFile, DB_FILE)
  globalCache.dirty = false
}

function scheduleSave() {
  globalCache.dirty = true
  if (globalCache.saveTimer) return
  globalCache.saveTimer = setTimeout(() => {
    globalCache.saveTimer = null
    try {
      flushStoreNow()
    } catch {}
  }, 1500)
  if (typeof globalCache.saveTimer.unref === 'function') {
    globalCache.saveTimer.unref()
  }
}

function isBotSender(conn, senderJid = '') {
  const clean = stripDevice(senderJid)
  if (!clean) return false
  const candidates = [
    conn?.user?.id,
    conn?.user?.jid,
    conn?.user?.lid,
    conn?._client?.getCredentials?.()?.meJid,
    conn?._client?.getCredentials?.()?.meLid
  ]
    .map(stripDevice)
    .filter(Boolean)

  const set = new Set(candidates)
  for (const jid of candidates) {
    const pn = resolvePnFromLid(jid)
    if (pn) set.add(stripDevice(pn))
    const lid = resolveLidForJid(jid)
    if (lid) set.add(stripDevice(lid))
  }
  return set.has(clean)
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

function detectMediaKind(m) {
  const mtype = String(m?.mtype || '')
  if (/image/i.test(mtype)) return 'image'
  if (/video/i.test(mtype)) return 'video'
  if (/audio|ptt/i.test(mtype)) return 'audio'
  if (/sticker/i.test(mtype)) return 'sticker'
  if (/document/i.test(mtype)) return 'document'
  return 'text'
}

async function getGroupSubject(conn, m) {
  if (m?.metadata?.subject) return m.metadata.subject
  if (conn?.groupMetadata) {
    try {
      const meta = await conn.groupMetadata(m.chat)
      if (meta?.subject) return meta.subject
    } catch {}
  }
  return 'Grup'
}

let handler = async (m, { conn, args = [], usedPrefix = '.', command = 'totalchat', isAdmin, isOwner }) => {
  const activeConn = conn || this
  const chatId = stripDevice(m.chat)
  const cmd = String(command || 'totalchat').toLowerCase()
  const quotedObj = m?.raw || m

  const store = ensureStore()
  const chatStats = store[chatId] && typeof store[chatId] === 'object' ? store[chatId] : {}

  if (cmd === 'resettotalchat') {
    const hasAdmin = Boolean(
      isOwner || isAdmin || (m.isGroup && (await isGroupAdmin(activeConn, m.chat, m.sender)))
    )
    if (!hasAdmin) {
      return m.reply('❌ Perintah ini hanya dapat digunakan oleh *Admin Grup*!')
    }
    delete store[chatId]
    globalCache.dirty = true
    flushStoreNow()
    return m.reply('🗑️ Rekap *Total Chat* di grup ini berhasil direset.')
  }

  const entries = Object.entries(chatStats).map(([key, val]) => {
    const obj = typeof val === 'object' && val !== null ? val : { total: Number(val) || 0 }
    return {
      key,
      name: obj.name || stripDevice(key).split('@')[0],
      total: Number(obj.total) || 0,
      text: Number(obj.text) || 0,
      media: Number(obj.media) || 0,
      lastChat: Number(obj.lastChat) || 0
    }
  })

  if (cmd === 'mychat') {
    const senderKey = normalizeUserKey(m.sender)
    const found =
      entries.find((e) => e.key === senderKey) ||
      entries.find((e) => stripDevice(e.key) === stripDevice(m.sender))

    if (!found || found.total === 0) {
      return m.reply('📊 Belum ada data chat kamu yang tercatat di grup ini.')
    }

    const sorted = [...entries].sort((a, b) => b.total - a.total)
    const rank = sorted.findIndex((e) => e.key === found.key) + 1
    const mention = pickMentionJid(found.key)

    const caption = [
      '*📊 STATISTIK CHAT KAMU*',
      '',
      `• *User:* @${stripDevice(mention || found.key).split('@')[0]}`,
      `• *Peringkat:* #${rank} dari ${sorted.length}`,
      `• *Total Chat:* ${found.total.toLocaleString('id-ID')}`,
      `• *Pesan Teks:* ${found.text.toLocaleString('id-ID')}`,
      `• *Media/Stiker:* ${found.media.toLocaleString('id-ID')}`
    ].join('\n')

    return activeConn.sendMessage(
      m.chat,
      {
        text: caption,
        mentions: mention ? [mention] : [],
        mentionedJid: mention ? [mention] : []
      },
      { quoted: quotedObj }
    )
  }

  if (!entries.length) {
    return m.reply('📊 Belum ada rekap chat yang tercatat di grup ini.')
  }

  const limitArg = parseInt(args?.[0] || '15', 10)
  const limit = Number.isFinite(limitArg) && limitArg > 0 ? Math.min(limitArg, 50) : 15

  const sorted = entries.sort((a, b) => b.total - a.total)
  const top = sorted.slice(0, limit)
  const grandTotal = sorted.reduce((acc, item) => acc + item.total, 0)
  const subject = await getGroupSubject(activeConn, m)

  const mentions = []
  const lines = top.map((item, i) => {
    const mention = pickMentionJid(item.key)
    if (mention) mentions.push(mention)
    const num = stripDevice(mention || item.key).split('@')[0]
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`
    return `${medal} @${num} — *${item.total.toLocaleString('id-ID')}* chat`
  })

  const uniqueMentions = [...new Set(mentions)]
  const caption = [
    '*📈 TOTAL CHAT GRUP*',
    '',
    `• *Group:* ${subject}`,
    `• *Peserta Aktif:* ${sorted.length} member`,
    `• *Total Pesan:* ${grandTotal.toLocaleString('id-ID')}`,
    '',
    ...lines,
    '',
    `Ketik *${usedPrefix}mychat* untuk cek milikmu.`
  ].join('\n')

  return activeConn.sendMessage(
    m.chat,
    {
      text: caption,
      mentions: uniqueMentions,
      mentionedJid: uniqueMentions
    },
    { quoted: quotedObj }
  )
}

handler.before = async function beforeTotalChat(m, { conn } = {}) {
  const activeConn = conn || this
  if (!m?.isGroup || !m?.chat || !m?.sender) return false
  if (m.fromMe || isBotSender(activeConn, m.sender)) return false
  if (m.mtype === 'protocolMessage' || m.mtype === 'reactionMessage') return false

  const chatId = stripDevice(m.chat)
  const userKey = normalizeUserKey(m.sender)
  if (!chatId || !userKey) return false

  const store = ensureStore()
  if (!store[chatId] || typeof store[chatId] !== 'object') {
    store[chatId] = {}
  }

  const current = store[chatId][userKey] || {
    name: m.pushName || stripDevice(userKey).split('@')[0],
    total: 0,
    text: 0,
    media: 0,
    lastChat: 0
  }

  const kind = detectMediaKind(m)
  current.name = m.pushName || current.name
  current.total = (Number(current.total) || 0) + 1
  if (kind === 'text') {
    current.text = (Number(current.text) || 0) + 1
  } else {
    current.media = (Number(current.media) || 0) + 1
  }
  current.lastChat = Date.now()

  store[chatId][userKey] = current
  scheduleSave()
  return false
}

handler.help = ['totalchat [jumlah]', 'mychat', 'resettotalchat']
handler.tags = ['group']
handler.command = /^(totalchat|mychat|resettotalchat)$/i
handler.group = true

export default handler