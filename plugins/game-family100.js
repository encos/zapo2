import fs from 'fs'
import path from 'path'
import crypto from 'node:crypto'
import {
  addMoneyWithDailyLimit,
  DAILY_MONEY_LIMIT,
  saveDatabase
} from '../lib/database.js'

const DATA_DIR = path.join(process.cwd(), 'json')
const BANK_FILE = path.join(DATA_DIR, 'family100.json')

const GAME_TIMEOUT_MS = 120 * 1000 // 2 menit per ronde
const REWARD_PER_ANSWER = 100
const BONUS_ALL_CLEARED = 150

const FALLBACK_BANK = [
  {
    soal: 'Apa yang biasanya dibawa orang saat pergi ke pantai?',
    jawaban: ['handuk', 'baju renang', 'kacamata hitam', 'sunblock', 'sandal']
  },
  {
    soal: 'Apa yang biasanya ada di dalam kamar tidur?',
    jawaban: ['kasur', 'bantal', 'guling', 'selimut', 'lemari']
  }
]

const sessions = globalThis.__family100Sessions ?? new Map()
globalThis.__family100Sessions = sessions

const usedByChat = globalThis.__family100UsedByChat ?? new Map()
globalThis.__family100UsedByChat = usedByChat

const recentByChat = globalThis.__family100RecentByChat ?? new Map()
globalThis.__family100RecentByChat = recentByChat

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
    return raw.filter(
      (item) => item && item.soal && Array.isArray(item.jawaban) && item.jawaban.length > 0
    )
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

function clearSession(chatId) {
  const existing = sessions.get(chatId)
  if (existing?.timer) {
    clearTimeout(existing.timer)
  }
  sessions.delete(chatId)
}

function awardUser(db, senderJid, reward, bonusLimit = 0) {
  if (!senderJid) {
    return { ok: false, added: 0, capped: false, remaining: 0, earnedToday: 0, money: 0 }
  }

  const result = addMoneyWithDailyLimit(senderJid, reward, {
    save: false,
    targetDb: db
  })

  if (bonusLimit > 0 && db?.users && typeof db.users === 'object') {
    const clean = stripDevice(senderJid)
    const targetKey = [clean, senderJid].filter(Boolean).find((k) => k in db.users)
    if (targetKey && db.users[targetKey] && typeof db.users[targetKey] === 'object') {
      db.users[targetKey].limit = (Number(db.users[targetKey].limit) || 0) + bonusLimit
    }
  }

  return result
}

function renderBoard(session, revealAll = false) {
  const lines = session.answers.map((ans, i) => {
    if (ans.foundBy) {
      return `${i + 1}. *${ans.text}* ✅ (@${stripDevice(ans.foundBy).split('@')[0]})`
    }
    if (revealAll) {
      return `${i + 1}. ${ans.text} ❌`
    }
    return `${i + 1}. _Belum terjawab_`
  })
  return lines.join('\n')
}

function extractMentions(session) {
  return [
    ...new Set(session.answers.map((a) => stripDevice(a.foundBy || '')).filter(Boolean))
  ]
}

let handler = async (m, { conn, usedPrefix = '.', command = 'family100' }) => {
  const activeConn = conn || this
  const chatId = stripDevice(m.chat)
  const cmd = String(command || 'family100').toLowerCase()
  const quotedObj = m?.raw || m

  if (cmd === 'resetfamily') {
    usedByChat.delete(chatId)
    recentByChat.delete(chatId)
    return m.reply('🔄 Riwayat acak soal *Family 100* untuk chat ini sudah direset.')
  }

  if (cmd === 'surren') {
    const session = sessions.get(chatId)
    if (!session) {
      return m.reply('Tidak ada sesi *Family 100* yang sedang berlangsung di chat ini.')
    }
    const mentions = extractMentions(session)
    const board = renderBoard(session, true)
    const soal = session.soal
    clearSession(chatId)

    return activeConn.sendMessage(
      chatId,
      {
        text: `🏳️ *FAMILY 100 DIHENTIKAN*\n\n*Soal:* ${soal}\n\n${board}`,
        mentions
      },
      { quoted: quotedObj }
    )
  }

  if (sessions.has(chatId)) {
    const active = sessions.get(chatId)
    const mentions = extractMentions(active)
    const board = renderBoard(active, false)
    return activeConn.sendMessage(
      chatId,
      {
        text:
          `Masih ada sesi *Family 100* yang aktif!\n\n` +
          `*Soal:* ${active.soal}\n\n${board}\n\n` +
          `Ketik *${usedPrefix}surren* untuk menyerah.`,
        mentions
      },
      { quoted: quotedObj }
    )
  }

  const bank = loadSoalBank()
  const { item: pick, index: soalIndex } = pickNextSoal(chatId, bank)
  const detik = Math.round(GAME_TIMEOUT_MS / 1000)

  const answers = pick.jawaban.map((j) => ({
    text: String(j).trim(),
    normalized: normalizeAnswer(j),
    foundBy: null
  }))

  const tempSession = {
    chatId,
    messageId: '',
    soalIndex,
    soal: String(pick.soal).trim(),
    answers,
    startedAt: Date.now(),
    timer: null
  }

  const caption =
    `*🎯 FAMILY 100*\n\n` +
    `*Soal:* ${tempSession.soal}\n` +
    `Terdapat *${answers.length}* jawaban!\n` +
    `Hadiah: *+${REWARD_PER_ANSWER} Money* / jawaban (maks ${DAILY_MONEY_LIMIT}/hari)\n` +
    `Waktu: *${detik} detik*\n\n` +
    `${renderBoard(tempSession, false)}\n\n` +
    `Langsung ketik jawabannya (boleh tanpa reply)!\n` +
    `Ketik *${usedPrefix}surren* untuk menyerah.`

  const sent = await activeConn.sendMessage(chatId, { text: caption }, { quoted: quotedObj })
  const messageId = sent?.key?.id || sent?.id || ''

  const timer = setTimeout(async () => {
    const current = sessions.get(chatId)
    if (!current || current.messageId !== messageId) return
    const mentions = extractMentions(current)
    const board = renderBoard(current, true)
    sessions.delete(chatId)
    await activeConn
      .sendMessage(chatId, {
        text: `⏰ *WAKTU HABIS - FAMILY 100*\n\n*Soal:* ${current.soal}\n\n${board}`,
        mentions
      })
      .catch(() => {})
  }, GAME_TIMEOUT_MS)

  if (typeof timer.unref === 'function') timer.unref()

  tempSession.messageId = messageId
  tempSession.timer = timer
  sessions.set(chatId, tempSession)
}

handler.before = async function beforeFamily100(m, { conn, db } = {}) {
  const activeConn = conn || this
  const chatId = stripDevice(m?.chat)
  if (!chatId || !sessions.has(chatId)) return false

  const session = sessions.get(chatId)
  const body = String(m?.text || m?.body || '').trim()
  if (!body) return false

  if (/^[.!#/]?(family100|nyerahfamily|resetfamily)\b/i.test(body)) {
    return false
  }

  const guess = normalizeAnswer(body)
  if (!guess) return false

  const matched = session.answers.find((a) => !a.foundBy && a.normalized === guess)
  if (!matched) return false

  matched.foundBy = stripDevice(m.sender)
  const allFound = session.answers.every((a) => Boolean(a.foundBy))
  const reward = REWARD_PER_ANSWER + (allFound ? BONUS_ALL_CLEARED : 0)
  const bonusLimit = allFound ? 1 : 0

  const award = awardUser(db, m.sender, reward, bonusLimit)
  if (db) {
    await saveDatabase(db).catch(() => {})
  }

  const mentions = extractMentions(session)
  const board = renderBoard(session, allFound)

  let rewardText = `+${reward} Money`
  if (award.ok) {
    rewardText = award.capped
      ? `+${award.added} Money (terpotong limit ${DAILY_MONEY_LIMIT}/hari)`
      : `+${award.added} Money`
  } else {
    rewardText = `limit harian ${DAILY_MONEY_LIMIT} Money habis`
  }

  const statusLine = allFound
    ? `\n\n🎉 *SEMUA JAWABAN BERHASIL DITEBAK!*\nBonus penutup: *${rewardText}* & *+1 limit*\nSaldo: *${award.money} Money* (sisa kuota: *${award.remaining}*)`
    : `\n\n✅ Jawaban *${matched.text}* benar! (*${rewardText}*)`

  if (allFound) {
    clearSession(chatId)
  }

  await activeConn.sendMessage(
    chatId,
    {
      text: `*🎯 FAMILY 100*\n\n*Soal:* ${session.soal}\n\n${board}${statusLine}`,
      mentions
    },
    { quoted: m?.raw || m }
  )
  return true
}

handler.help = ['family100']
handler.tags = ['game']
handler.command = /^(family100|surren)$/i

export default handler