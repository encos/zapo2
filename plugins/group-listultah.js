import fs from 'fs'
import path from 'path'
import { isGroupAdmin } from '../lib/simple.js'
import { resolveLidForJid, resolvePnFromLid } from '../lib/database.js'

const DATA_DIR = path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'ultah.json')

const TIME_ZONE = 'Asia/Jakarta'
const CHECK_TICK_MS = 60 * 1000 // cek tiap 1 menit
const NOTIFY_HOUR_WIB = 8 // kirim notif H-1 & hari-H mulai jam 08:00 WIB

const BULAN_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
]

const globalState = globalThis.__ultahReminderState ?? {
  conn: null,
  timer: null,
  runningChats: new Set(),
  data: null
}
globalThis.__ultahReminderState = globalState

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeUserKey(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  return resolveLidForJid(clean) || clean
}

function ensureStore() {
  if (globalState.data && typeof globalState.data === 'object') {
    return globalState.data
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(DB_FILE)) {
    const empty = {}
    const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify(empty, null, 2))
    fs.renameSync(tmpFile, DB_FILE)
    globalState.data = empty
    return empty
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'))
    globalState.data = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    globalState.data = {}
  }
  return globalState.data
}

function saveStore(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2))
  fs.renameSync(tmpFile, DB_FILE)
  globalState.data = data
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function isValidMonthDay(month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= daysInMonth[month - 1]
}

function parseBirthdayInput(raw = '') {
  const input = String(raw || '').trim()
  const match = input.match(/^(\d{1,2})[-/](\d{1,2})(?:[-/](\d{4}))?(?:\s+(.+))?$/)
  if (match) {
    const day = Number(match[1])
    const month = Number(match[2])
    const customName = String(match[4] || '').trim()
    if (!isValidMonthDay(month, day)) return null
    return { day, month, customName }
  }

  const isoMatch = input.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(.+))?$/)
  if (isoMatch) {
    const month = Number(isoMatch[2])
    const day = Number(isoMatch[3])
    const customName = String(isoMatch[4] || '').trim()
    if (!isValidMonthDay(month, day)) return null
    return { day, month, customName }
  }

  return null
}

function getJakartaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date)

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute)
  }
}

function getDaysUntilBirthday(month, day, refParts) {
  const todayUtc = Date.UTC(refParts.year, refParts.month - 1, refParts.day)
  let targetYear = refParts.year
  let targetDay = day

  if (month === 2 && day === 29 && !isLeapYear(targetYear)) {
    targetDay = 28
  }

  let targetUtc = Date.UTC(targetYear, month - 1, targetDay)
  if (targetUtc < todayUtc) {
    targetYear += 1
    targetDay = month === 2 && day === 29 && !isLeapYear(targetYear) ? 28 : day
    targetUtc = Date.UTC(targetYear, month - 1, targetDay)
  }

  return Math.round((targetUtc - todayUtc) / (24 * 60 * 60 * 1000))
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

function extractTargetJids(m, args = []) {
  const candidates = []
  const rawMentions = [
    ...(Array.isArray(m?.mentions) ? m.mentions : []),
    ...(Array.isArray(m?.mentionedJid) ? m.mentionedJid : []),
    ...(Array.isArray(m?.msg?.contextInfo?.mentionedJid) ? m.msg.contextInfo.mentionedJid : [])
  ]
  for (const j of rawMentions) {
    const clean = stripDevice(j)
    if (clean) candidates.push(clean)
  }

  const quotedSender = stripDevice(
    m?.quoted?.sender ||
      m?.quoted?.participant ||
      m?.msg?.contextInfo?.participant ||
      ''
  )
  if (quotedSender) candidates.push(quotedSender)

  for (const tok of args) {
    const numMatch = String(tok || '').match(/^@?(\d{6,16})$/)
    if (numMatch) {
      candidates.push(`${numMatch[1]}@s.whatsapp.net`, `${numMatch[1]}@lid`)
    }
  }

  return [...new Set(candidates)]
}

async function sendMentioned(conn, chatId, text, keys, quoted) {
  const mentions = [
    ...new Set(
      (keys || [])
        .map((k) => pickMentionJid(k) || stripDevice(k))
        .filter(Boolean)
    )
  ]
  return conn.sendMessage(
    chatId,
    {
      text,
      mentions,
      mentionedJid: mentions
    },
    quoted ? { quoted } : {}
  )
}

async function checkAndNotifyBirthdays(conn) {
  if (!conn?.sendMessage) return
  const nowParts = getJakartaParts()
  if (nowParts.hour < NOTIFY_HOUR_WIB) return

  const store = ensureStore()
  let mutated = false

  for (const [chatId, entries] of Object.entries(store)) {
    if (!entries || typeof entries !== 'object') continue
    if (globalState.runningChats.has(chatId)) continue

    globalState.runningChats.add(chatId)
    try {
      const hMinus1 = []
      const todayList = []

      for (const [userKey, rec] of Object.entries(entries)) {
        if (!rec || typeof rec.month !== 'number' || typeof rec.day !== 'number') continue
        const daysLeft = getDaysUntilBirthday(rec.month, rec.day, nowParts)

        if (daysLeft === 364 || daysLeft === 365) {
          // Hari-H
          if (rec.lastDayNotifyYear !== nowParts.year) {
            todayList.push({ userKey, rec })
          }
        } else if (daysLeft === 0) {
          if (rec.lastDayNotifyYear !== nowParts.year) {
            todayList.push({ userKey, rec })
          }
        } else if (daysLeft === 1) {
          // H-1
          if (rec.lastPreNotifyYear !== nowParts.year) {
            hMinus1.push({ userKey, rec })
          }
        }
      }

      if (hMinus1.length > 0) {
        const lines = hMinus1.map(({ userKey, rec }, i) => {
          const mention = pickMentionJid(userKey) || userKey
          const num = stripDevice(mention).split('@')[0]
          const label = rec.name || `@${num}`
          return `${i + 1}. @${num} (${label}) — ${rec.day} ${BULAN_ID[rec.month - 1]}`
        })

        await sendMentioned(
          conn,
          chatId,
          `🎂 *REMINDER ULANG TAHUN (H-1)*\n\nBesok ada yang berulang tahun:\n${lines.join('\n')}\n\nSiapkan ucapan terbaik kalian!`,
          hMinus1.map((x) => x.userKey),
          null
        )

        for (const { userKey } of hMinus1) {
          entries[userKey].lastPreNotifyYear = nowParts.year
        }
        mutated = true
      }

      if (todayList.length > 0) {
        const lines = todayList.map(({ userKey, rec }, i) => {
          const mention = pickMentionJid(userKey) || userKey
          const num = stripDevice(mention).split('@')[0]
          const label = rec.name || `@${num}`
          return `${i + 1}. 🎉 @${num} (${label}) — ${rec.day} ${BULAN_ID[rec.month - 1]}`
        })

        await sendMentioned(
          conn,
          chatId,
          `🥳 *SELAMAT ULANG TAHUN!*\n\nHari ini ulang tahun:\n${lines.join('\n')}\n\nSemoga panjang umur, sehat, dan sukses selalu!`,
          todayList.map((x) => x.userKey),
          null
        )

        for (const { userKey } of todayList) {
          entries[userKey].lastDayNotifyYear = nowParts.year
          entries[userKey].lastPreNotifyYear = nowParts.year
        }
        mutated = true
      }
    } catch {
      // Abaikan error pengiriman sementara agar loop tetap jalan
    } finally {
      globalState.runningChats.delete(chatId)
    }
  }

  if (mutated) {
    saveStore(store)
  }
}

export function stopUltahReminderScheduler() {
  if (globalState.timer) {
    clearInterval(globalState.timer)
    globalState.timer = null
  }
  globalState.runningChats.clear()
}

export function startUltahReminderScheduler(conn) {
  if (conn) globalState.conn = conn
  if (globalState.timer) return

  checkAndNotifyBirthdays(globalState.conn).catch(() => {})

  globalState.timer = setInterval(async () => {
    const activeConn = globalState.conn
    if (!activeConn) return
    await checkAndNotifyBirthdays(activeConn).catch(() => {})
  }, CHECK_TICK_MS)

  if (typeof globalState.timer.unref === 'function') {
    globalState.timer.unref()
  }
}

let handler = async (m, { conn, text = '', args = [], usedPrefix = '.', command = 'listultah', isAdmin, isOwner }) => {
  const activeConn = conn || this
  startUltahReminderScheduler(activeConn)

  const chatId = stripDevice(m.chat)
  const cmd = String(command || 'listultah').toLowerCase()
  const quotedObj = m?.raw || m

  const store = ensureStore()
  if (!store[chatId] || typeof store[chatId] !== 'object') {
    store[chatId] = {}
  }
  const chatMap = store[chatId]

  if (cmd === 'setultah') {
    const parsed = parseBirthdayInput(text)
    if (!parsed) {
      return m.reply(
        `Format salah. Contoh:\n• *${usedPrefix}setultah 17-08*\n• *${usedPrefix}setultah 29-12 Budi*`
      )
    }

    const targets = extractTargetJids(m, [])
    const targetJid = targets[0] || m.sender
    const userKey = normalizeUserKey(targetJid) || stripDevice(targetJid)
    const displayName =
      parsed.customName ||
      m.quoted?.pushName ||
      m.pushName ||
      stripDevice(userKey).split('@')[0]

    const prev = chatMap[userKey] || {}
    chatMap[userKey] = {
      name: displayName,
      day: parsed.day,
      month: parsed.month,
      lastPreNotifyYear: prev.lastPreNotifyYear || 0,
      lastDayNotifyYear: prev.lastDayNotifyYear || 0,
      updatedAt: Date.now()
    }
    saveStore(store)

    const mention = pickMentionJid(userKey) || userKey
    const num = stripDevice(mention).split('@')[0]
    return sendMentioned(
      activeConn,
      m.chat,
      `✅ Ulang tahun @${num} (*${displayName}*) disimpan: *${parsed.day} ${BULAN_ID[parsed.month - 1]}*.\nNotifikasi otomatis aktif pada *H-1* dan *hari-H*.`,
      [userKey],
      quotedObj
    )
  }

  if (cmd === 'hapusultah') {
    const keys = Object.keys(chatMap)
    if (!keys.length) {
      return m.reply('Belum ada data ulang tahun di grup ini.')
    }

    const hasAdmin = Boolean(
      isOwner || isAdmin || (m.isGroup && (await isGroupAdmin(activeConn, m.chat, m.sender)))
    )

    const nowParts = getJakartaParts()
    const sorted = keys
      .map((k) => ({ key: k, rec: chatMap[k], days: getDaysUntilBirthday(chatMap[k].month, chatMap[k].day, nowParts) }))
      .sort((a, b) => a.days - b.days)

    let targetKey = ''
    const numArg = parseInt(String(text || '').trim(), 10)
    if (Number.isFinite(numArg) && numArg >= 1 && numArg <= sorted.length) {
      targetKey = sorted[numArg - 1].key
    } else {
      const targetCandidates = extractTargetJids(m, args)
      const matched = sorted.find(({ key }) => {
        const keySet = new Set(getUserKeys(key))
        return targetCandidates.some((c) => keySet.has(c) || getUserKeys(c).some((x) => keySet.has(x)))
      })
      if (matched) targetKey = matched.key
    }

    if (!targetKey) {
      const senderKeys = new Set(getUserKeys(m.sender))
      const selfEntry = sorted.find(({ key }) => senderKeys.has(key))
      if (selfEntry) targetKey = selfEntry.key
    }

    if (!targetKey) {
      return m.reply(`Data tidak ditemukan. Gunakan *${usedPrefix}hapusultah [nomor|@tag|reply]*.`)
    }

    const senderKeys = new Set(getUserKeys(m.sender))
    const isSelf = senderKeys.has(targetKey)
    if (!isSelf && !hasAdmin) {
      return m.reply('❌ Hanya *Admin Grup* yang bisa menghapus data ulang tahun member lain.')
    }

    const removed = chatMap[targetKey]
    delete chatMap[targetKey]
    if (!Object.keys(chatMap).length) {
      delete store[chatId]
    }
    saveStore(store)

    return m.reply(`🗑️ Data ulang tahun *${removed?.name || targetKey}* berhasil dihapus.`)
  }

  // listultah
  const entries = Object.entries(chatMap).filter(([, rec]) => rec && rec.month && rec.day)
  if (!entries.length) {
    return m.reply(
      `📅 Belum ada daftar ulang tahun di grup ini.\nKetik *${usedPrefix}setultah DD-MM [Nama]* untuk menambahkan.`
    )
  }

  const nowParts = getJakartaParts()
  const sorted = entries
    .map(([key, rec]) => ({
      key,
      rec,
      days: getDaysUntilBirthday(rec.month, rec.day, nowParts)
    }))
    .sort((a, b) => a.days - b.days)

  const mentions = []
  const lines = sorted.map(({ key, rec, days }, i) => {
    const mention = pickMentionJid(key) || key
    mentions.push(mention)
    const num = stripDevice(mention).split('@')[0]
    const tgl = `${rec.day} ${BULAN_ID[rec.month - 1]}`
    const eta =
      days === 0 || days >= 364 ? '🎉 Hari ini!' : days === 1 ? '⏳ Besok (H-1)' : `${days} hari lagi`
    return `${i + 1}. @${num} (${rec.name || num}) — *${tgl}* [${eta}]`
  })

  return sendMentioned(
    activeConn,
    m.chat,
    `🎂 *DAFTAR ULANG TAHUN GRUP*\n\n${lines.join('\n')}`,
    mentions,
    quotedObj
  )
}

handler.help = ['setultah <DD-MM> [nama]', 'listultah', 'hapusultah [no|@tag]']
handler.tags = ['group']
handler.command = /^(setultah|listultah|hapusultah)$/i
handler.group = true

export default handler