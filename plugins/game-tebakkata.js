import fs from 'fs'
import path from 'path'
import crypto from 'node:crypto'
import {
  addMoneyWithDailyLimit,
  DAILY_MONEY_LIMIT,
  saveDatabase
} from '../lib/database.js'

const DATA_DIR = path.join(process.cwd(), 'json')
const BANK_FILE = path.join(DATA_DIR, 'tebakkata.json')

const GAME_TIMEOUT_MS = 60 * 1000 // 60 detik per ronde
const DEFAULT_REWARD = 100

const FALLBACK_BANK = [
  { soal: 'Benda yang punya daun tapi bukan pohon', jawaban: 'buku', tipe: 'Umum', hadiah: 100 },
  { soal: 'Punya mata tapi tidak bisa melihat', jawaban: 'jarum', tipe: 'Benda', hadiah: 90 },
  { soal: 'Selalu turun tapi tidak pernah naik', jawaban: 'hujan', tipe: 'Alam', hadiah: 90 }
]

const sessions = globalThis.__tebakkataSessions ?? new Map()
globalThis.__tebakkataSessions = sessions

const usedByChat = globalThis.__tebakkataUsedByChat ?? new Map()
globalThis.__tebakkataUsedByChat = usedByChat

const recentByChat = globalThis.__tebakkataRecentByChat ?? new Map()
globalThis.__tebakkataRecentByChat = recentByChat

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeAnswer(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function cryptoRandomInt(max) {
  if (max <= 1) return 0
  return crypto.randomInt(0, max)
}

function shuffleArray(arr) {
  const copy = [...arr]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = cryptoRandomInt(i + 1)
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

function ensureBankFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(BANK_FILE)) {
    const tmpFile = `${BANK_FILE}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpFile, JSON.stringify(FALLBACK_BANK, null, 2))
    fs.renameSync(tmpFile, BANK_FILE)
  }
}

function loadSoalBank() {
  ensureBankFile()
  try {
    const raw = JSON.parse(fs.readFileSync(BANK_FILE, 'utf-8'))
    if (!Array.isArray(raw) || raw.length === 0) return FALLBACK_BANK
    return raw.filter((item) => item && item.soal && item.jawaban)
  } catch {
    return FALLBACK_BANK
  }
}

function pickNextSoal(chatId, bank) {
  const recent = recentByChat.get(chatId) ?? []
  const cooldown = Math.min(25, Math.max(0, bank.length - 1))
  const blocked = new Set(recent.slice(-cooldown))

  let state = usedByChat.get(chatId)
  if (!state || state.bankSize !== bank.length || state.queue.length === 0) {
    const indices = Array.from({ length: bank.length }, (_, idx) => idx)
    const shuffled = shuffleArray(indices)
    const preferred = shuffled.filter((idx) => !blocked.has(idx))
    const deferred = shuffled.filter((idx) => blocked.has(idx))
    state = {
      bankSize: bank.length,
      queue: [...deferred, ...preferred]
    }
    usedByChat.set(chatId, state)
  }

  let pickPos = state.queue.length - 1
  for (let i = state.queue.length - 1; i >= 0; i--) {
    if (!blocked.has(state.queue[i])) {
      pickPos = i
      break
    }
  }

  const [nextIdx] = state.queue.splice(pickPos, 1)
  recentByChat.set(chatId, [...recent, nextIdx].slice(-cooldown))

  return { item: bank[nextIdx], index: nextIdx }
}

function buildHint(jawaban = '') {
  const clean = String(jawaban || '').trim()
  if (!clean) return '-'
  return clean
    .split(/\s+/)
    .map((word) => {
      if (word.length <= 2) return `${word[0]}_`
      const visible = Math.max(1, Math.ceil(word.length * 0.35))
      return word
        .split('')
        .map((ch, idx) => (idx === 0 || (idx < visible && idx % 2 === 0) ? ch : '_'))
        .join(' ')
    })
    .join('   ')
}

function clearSession(chatId) {
  const existing = sessions.get(chatId)
  if (existing?.timer) {
    clearTimeout(existing.timer)
  }
  sessions.delete(chatId)
}

function awardUser(db, senderJid, reward) {
  if (!senderJid) {
    return { ok: false, added: 0, capped: false, remaining: 0, earnedToday: 0, money: 0 }
  }

  const result = addMoneyWithDailyLimit(senderJid, reward, {
    save: false,
    targetDb: db
  })

  if (db?.users && typeof db.users === 'object') {
    const clean = stripDevice(senderJid)
    const targetKey = [clean, senderJid].filter(Boolean).find((k) => k in db.users)
    if (targetKey && db.users[targetKey] && typeof db.users[targetKey] === 'object') {
      db.users[targetKey].limit = (Number(db.users[targetKey].limit) || 0) + 1
    }
  }

  return result
}

function extractQuotedId(m) {
  return (
    m?.quoted?.id ||
    m?.quoted?.key?.id ||
    m?.msg?.contextInfo?.stanzaId ||
    ''
  )
}

let handler = async (m, { conn, usedPrefix = '.', command = 'tebakkata' }) => {
  const activeConn = conn || this
  const chatId = stripDevice(m.chat)
  const cmd = String(command || 'tebakkata').toLowerCase()
  const quotedObj = m?.raw || m

  if (cmd === 'resetkata' || cmd === 'resetsoal') {
    usedByChat.delete(chatId)
    recentByChat.delete(chatId)
    return m.reply('🔄 Riwayat acak soal *Tebak Kata* untuk chat ini sudah direset.')
  }

  if (cmd === 'menyerah' || cmd === 'surrender') {
    const session = sessions.get(chatId)
    if (!session) {
      return m.reply('Tidak ada sesi *Tebak Kata* yang sedang berlangsung di chat ini.')
    }
    const jawaban = session.jawaban
    clearSession(chatId)
    return m.reply(`🏳️ Sesi dihentikan.\nJawaban yang benar adalah: *${jawaban}*`)
  }

  if (cmd === 'bantuan' || cmd === 'hint' || cmd === 'clue') {
    const session = sessions.get(chatId)
    if (!session) {
      return m.reply('Tidak ada sesi *Tebak Kata* yang sedang berlangsung di chat ini.')
    }
    return m.reply(`💡 *Bantuan Tebak Kata*\n\`${buildHint(session.jawaban)}\``)
  }

  if (sessions.has(chatId)) {
    const active = sessions.get(chatId)
    return m.reply(
      `Masih ada soal *Tebak Kata* yang belum terjawab!\n` +
        `Soal: *${active.soal}*\n` +
        `Ketik *${usedPrefix}menyerah* untuk menyerah`
    )
  }

  const bank = loadSoalBank()
  const { item: pick, index: soalIndex } = pickNextSoal(chatId, bank)
  const reward = Number(pick.hadiah) > 0 ? Number(pick.hadiah) : DEFAULT_REWARD
  const detik = Math.round(GAME_TIMEOUT_MS / 1000)

  const caption =
    `*🧠 TEBAK KATA*\n\n` +
    `• *Kategori:* ${pick.tipe || 'Umum'}\n` +
    `• *Soal:* ${pick.soal}\n` +
    `• *Hadiah:* +${reward} Money (maks ${DAILY_MONEY_LIMIT}/hari)\n` +
    `• *Waktu:* ${detik} detik\n\n` +
    `Langsung ketik jawabannya (boleh tanpa reply)!\n` +
    `Ketik *${usedPrefix}menyerah* untuk menyerah.`

  const sent = await activeConn.sendMessage(chatId, { text: caption }, { quoted: quotedObj })
  const messageId = sent?.key?.id || sent?.id || ''

  const timer = setTimeout(async () => {
    const current = sessions.get(chatId)
    if (!current || current.messageId !== messageId) return
    sessions.delete(chatId)
    await activeConn
      .sendMessage(chatId, {
        text: `⏰ Waktu habis!\nJawaban *Tebak Kata* adalah: *${current.jawaban}*`
      })
      .catch(() => {})
  }, GAME_TIMEOUT_MS)

  if (typeof timer.unref === 'function') timer.unref()

  sessions.set(chatId, {
    chatId,
    messageId,
    soalIndex,
    soal: pick.soal,
    jawaban: String(pick.jawaban).trim(),
    normalizedAnswer: normalizeAnswer(pick.jawaban),
    tipe: pick.tipe || 'Umum',
    reward,
    startedAt: Date.now(),
    timer
  })
}

handler.before = async function beforeTebakKata(m, { conn, db } = {}) {
  const activeConn = conn || this
  const chatId = stripDevice(m?.chat)
  if (!chatId || !sessions.has(chatId)) return false

  const session = sessions.get(chatId)
  const body = String(m?.text || m?.body || '').trim()
  if (!body) return false

  if (/^[.!#/]?(tebakkata|resetkata|resetsoal|nyerah|surrender|bantuan|hint|clue)\b/i.test(body)) {
    return false
  }

  const guess = normalizeAnswer(body)
  if (!guess) return false

  if (guess === session.normalizedAnswer) {
    const reward = session.reward
    const jawaban = session.jawaban
    clearSession(chatId)

    const award = awardUser(db, m.sender, reward)
    if (db) {
      await saveDatabase(db).catch(() => {})
    }

    let bonusLine = `\nHadiah: *+${reward} Money* & *+1 limit*`
    if (award.ok) {
      bonusLine = award.capped
        ? `\nHadiah: *+${award.added} Money* & *+1 limit* (terpotong limit harian ${DAILY_MONEY_LIMIT}/hari)`
        : `\nHadiah: *+${award.added} Money* & *+1 limit*`
      bonusLine += `\nSaldo: *${award.money} Money* (sisa kuota hari ini: *${award.remaining}*)`
    } else {
      bonusLine = `\nLimit harian *${DAILY_MONEY_LIMIT} Money* sudah habis untuk hari ini (+1 limit)`
    }

    await activeConn.sendMessage(
      chatId,
      {
        text: `🎉 Benar! Jawaban *${jawaban}* tepat.${bonusLine}`
      },
      { quoted: m?.raw || m }
    )
    return true
  }

  const quotedId = extractQuotedId(m)
  if (quotedId && session.messageId && quotedId === session.messageId) {
    await m.reply('❌ Belum tepat, coba lagi!').catch(() => {})
    return true
  }

  return false
}

handler.help = ['tebakkata']
handler.tags = ['game']
handler.command = /^(tebakkata|menyerah)$/i

export default handler