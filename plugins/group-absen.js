import fs from 'fs'
import path from 'path'
import { isGroupAdmin } from '../lib/simple.js'
import { resolveLidForJid, resolvePnFromLid } from '../lib/database.js'

const dbFolder = path.join(process.cwd(), 'data')
const dbFile = path.join(dbFolder, 'absen.json')

const TIME_ZONE = 'Asia/Jakarta'
const REMINDER_INTERVAL_MS = 30 * 60 * 1000 // 30 menit
const CHECK_TICK_MS = 60 * 1000 // cek tiap 1 menit agar presisi per grup
const DEDUP_TTL_MS = 15 * 1000

const globalState = globalThis.__absenReminderState ?? {
  conn: null,
  timer: null,
  runningChats: new Set(),
  recentMsgIds: new Map()
}
globalThis.__absenReminderState = globalState

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeUserKey(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  return resolveLidForJid(clean) || clean
}

function getJakartaDateInfo(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date)

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const dateKey = `${map.year || '0000'}-${map.month || '00'}-${map.day || '00'}`
  const tanggal = date.toLocaleDateString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: TIME_ZONE
  })

  return { dateKey, tanggal }
}

function loadAbsen() {
  if (!fs.existsSync(dbFolder)) {
    fs.mkdirSync(dbFolder, { recursive: true })
  }
  if (!fs.existsSync(dbFile)) {
    fs.writeFileSync(dbFile, JSON.stringify({}, null, 2))
    return {}
  }
  try {
    return JSON.parse(fs.readFileSync(dbFile, 'utf-8'))
  } catch {
    return {}
  }
}

function saveAbsen(data) {
  if (!fs.existsSync(dbFolder)) {
    fs.mkdirSync(dbFolder, { recursive: true })
  }
  const tmpFile = `${dbFile}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2))
  fs.renameSync(tmpFile, dbFile)
}

function resetSessionForNewDate(session, now = Date.now()) {
  const { dateKey, tanggal } = getJakartaDateInfo(new Date(now))
  session.absen = []
  session.dateKey = dateKey
  session.tanggal = tanggal
  session.startedAt = now
  session.lastReminderAt = now
  return session
}

function ensureSessionCurrentDate(dbAbsen, chatId, now = Date.now()) {
  const session = dbAbsen?.[chatId]
  if (!session || typeof session !== 'object') return { session: null, reset: false }

  const { dateKey, tanggal } = getJakartaDateInfo(new Date(now))
  const sessionDateKey =
    session.dateKey ||
    (typeof session.startedAt === 'number'
      ? getJakartaDateInfo(new Date(session.startedAt)).dateKey
      : dateKey)

  if (sessionDateKey !== dateKey) {
    resetSessionForNewDate(session, now)
    return { session, reset: true }
  }

  if (!session.dateKey) {
    session.dateKey = dateKey
    session.tanggal = session.tanggal || tanggal
    return { session, reset: true }
  }

  return { session, reset: false }
}

async function getGroupMetadataSafe(conn, chatId) {
  if (!conn?.groupMetadata || !chatId) return { subject: 'Grup', participants: [] }
  try {
    const meta = await conn.groupMetadata(chatId)
    return {
      subject: meta?.subject || 'Grup',
      participants: Array.isArray(meta?.participants) ? meta.participants : []
    }
  } catch {
    return { subject: 'Grup', participants: [] }
  }
}

async function getGroupName(conn, m, fallbackName = '') {
  if (m?.metadata?.subject) return m.metadata.subject
  const meta = await getGroupMetadataSafe(conn, m?.chat)
  if (meta?.subject && meta.subject !== 'Grup') return meta.subject
  if (conn?.getName) {
    try {
      const name = await conn.getName(m.chat)
      if (name) return name
    } catch {}
  }
  return fallbackName || 'Grup'
}

const getJid = (item) => (typeof item === 'string' ? item : item?.id || '')

const getName = (item, conn) => {
  if (typeof item === 'object' && item?.name) return item.name
  const jid = stripDevice(getJid(item))
  return conn?.getName ? conn.getName(jid) : jid.split('@')[0]
}

function getBotIdSet(conn) {
  const raw = [
    conn?.user?.id,
    conn?.user?.jid,
    conn?.user?.lid,
    conn?._client?.getCredentials?.()?.meJid,
    conn?._client?.getCredentials?.()?.meLid
  ]
  const set = new Set()
  for (const jid of raw) {
    const clean = stripDevice(jid)
    if (!clean) continue
    set.add(clean)
    const norm = normalizeUserKey(clean)
    if (norm) set.add(norm)
    const pn = resolvePnFromLid(clean)
    if (pn) set.add(stripDevice(pn))
  }
  return set
}

function isBotSender(conn, senderJid = '') {
  const clean = stripDevice(senderJid)
  if (!clean) return false
  const botIds = getBotIdSet(conn)
  if (botIds.has(clean)) return true
  const norm = normalizeUserKey(clean)
  if (norm && botIds.has(norm)) return true
  const pn = resolvePnFromLid(clean)
  return pn ? botIds.has(stripDevice(pn)) : false
}

function getParticipantIds(p) {
  if (!p) return []
  if (typeof p === 'string') {
    const clean = stripDevice(p)
    return clean ? [clean, normalizeUserKey(clean)].filter(Boolean) : []
  }
  const ids = [p.id, p.jid, p.lid, p.phoneNumber].map(stripDevice).filter(Boolean)
  const expanded = new Set(ids)
  for (const id of ids) {
    const norm = normalizeUserKey(id)
    if (norm) expanded.add(norm)
    const pn = resolvePnFromLid(id)
    if (pn) expanded.add(stripDevice(pn))
  }
  return [...expanded]
}

function pickMentionTarget(p) {
  if (typeof p === 'string') {
    const clean = stripDevice(p)
    const pn = clean.endsWith('@lid') ? resolvePnFromLid(clean) : null
    const target = pn && stripDevice(pn).endsWith('@s.whatsapp.net') ? stripDevice(pn) : clean
    return { target, raw: clean }
  }

  const pnField = stripDevice(p?.phoneNumber || p?.jid || '')
  const lidField = stripDevice(p?.lid || '')
  const idField = stripDevice(p?.id || '')

  const mappedPn =
    (pnField.endsWith('@s.whatsapp.net') && pnField) ||
    (lidField.endsWith('@lid') ? stripDevice(resolvePnFromLid(lidField) || '') : '') ||
    (idField.endsWith('@lid') ? stripDevice(resolvePnFromLid(idField) || '') : '')

  const raw = lidField || idField || pnField
  const target = mappedPn || idField || lidField || pnField
  return { target, raw }
}

function computeBelumAbsen(participants, absen, conn) {
  const botIds = getBotIdSet(conn)
  const sudahAbsenSet = new Set()

  for (const item of absen || []) {
    const rawJid = stripDevice(getJid(item))
    if (!rawJid) continue
    sudahAbsenSet.add(rawJid)
    const norm = normalizeUserKey(rawJid)
    if (norm) sudahAbsenSet.add(norm)
    const pn = resolvePnFromLid(rawJid)
    if (pn) sudahAbsenSet.add(stripDevice(pn))
  }

  const seen = new Set()
  const belumAbsen = []

  for (const p of participants || []) {
    const pIds = getParticipantIds(p)
    if (!pIds.length) continue
    if (pIds.some((id) => botIds.has(id) || sudahAbsenSet.has(id))) continue

    const { target, raw } = pickMentionTarget(p)
    const dedupKey = target || raw
    if (!dedupKey || seen.has(dedupKey)) continue
    seen.add(dedupKey)
    belumAbsen.push({ target: dedupKey, raw: raw || dedupKey })
  }

  return belumAbsen
}

function buildMentionLines(belumAbsen) {
  return belumAbsen.map((entry, i) => {
    const jid = typeof entry === 'string' ? entry : entry.target || entry.raw
    const num = stripDevice(jid).split('@')[0]
    return `║ ${i + 1}. @${num}`
  })
}

async function sendMentionedText(conn, chatId, text, belumAbsen, quoted) {
  const targets = []
  const allMentions = []

  for (const entry of belumAbsen || []) {
    const target = stripDevice(typeof entry === 'string' ? entry : entry?.target || '')
    const raw = stripDevice(typeof entry === 'string' ? entry : entry?.raw || '')
    if (target) {
      targets.push(target)
      allMentions.push(target)
    }
    if (raw && raw !== target) {
      allMentions.push(raw)
    }
  }

  const uniqueMentions = [...new Set(allMentions.filter(Boolean))]
  const primaryMentions = [...new Set(targets.filter(Boolean))]

  try {
    return await conn.sendMessage(
      chatId,
      {
        text,
        mentions: primaryMentions,
        mentionedJid: primaryMentions
      },
      {
        ...(quoted ? { quoted } : {}),
        mentions: primaryMentions
      }
    )
  } catch {
    return conn.sendMessage(
      chatId,
      {
        text,
        mentions: uniqueMentions,
        mentionedJid: uniqueMentions
      },
      {
        ...(quoted ? { quoted } : {}),
        mentions: uniqueMentions
      }
    )
  }
}

async function sendReminderForChat(conn, chatId, session) {
  if (!conn?.sendMessage) return

  const meta = await getGroupMetadataSafe(conn, chatId)
  const participants = meta.participants
  const namaGroup = meta.subject || session.namaGroup || 'Grup'
  if (!participants.length) return

  const belumAbsen = computeBelumAbsen(participants, session.absen || [], conn)
  if (belumAbsen.length === 0) return

  const prefix = session.prefix || '.'
  const list = buildMentionLines(belumAbsen).join('\n')
  const caption = `*⏰ REMINDER ABSEN (TIAP 30 MENIT)*

*Group:* ${namaGroup}
*Tanggal:* ${session.tanggal || '-'}
*Keterangan:* ${session.keterangan}

╔══「 *Belum Absen* 」
║ Total: ${belumAbsen.length} member
${list}
╚════════════

Segera ketik *${prefix}absen* atau *absen* untuk mengisi daftar hadir!`

  await sendMentionedText(conn, chatId, caption, belumAbsen, null)
}

export function stopAbsenReminderScheduler() {
  if (globalState.timer) {
    clearInterval(globalState.timer)
    globalState.timer = null
  }
  globalState.runningChats.clear()
}

export function startAbsenReminderScheduler(conn) {
  if (conn) globalState.conn = conn
  if (globalState.timer) return

  globalState.timer = setInterval(async () => {
    const activeConn = globalState.conn
    if (!activeConn) return

    const dbAbsen = loadAbsen()
    const now = Date.now()
    let mutated = false

    for (const [chatId, session] of Object.entries(dbAbsen)) {
      if (!session || globalState.runningChats.has(chatId)) continue

      const { reset } = ensureSessionCurrentDate(dbAbsen, chatId, now)
      if (reset) {
        mutated = true
        continue
      }

      const lastReminderAt = session.lastReminderAt ?? session.startedAt ?? now
      if (now - lastReminderAt < REMINDER_INTERVAL_MS) continue

      globalState.runningChats.add(chatId)
      try {
        await sendReminderForChat(activeConn, chatId, dbAbsen[chatId])
        dbAbsen[chatId].lastReminderAt = now
        mutated = true
      } catch {
        // Abaikan error kirim sementara agar loop tetap jalan
      } finally {
        globalState.runningChats.delete(chatId)
      }
    }

    if (mutated) {
      saveAbsen(dbAbsen)
    }
  }, CHECK_TICK_MS)

  if (typeof globalState.timer.unref === 'function') {
    globalState.timer.unref()
  }
}

function isDuplicateMessage(chatId, msgId) {
  if (!msgId) return false
  const now = Date.now()
  for (const [k, ts] of globalState.recentMsgIds.entries()) {
    if (now - ts > DEDUP_TTL_MS) globalState.recentMsgIds.delete(k)
  }
  const key = `${chatId}::${msgId}`
  if (globalState.recentMsgIds.has(key)) return true
  globalState.recentMsgIds.set(key, now)
  return false
}

async function recordAbsen(conn, m, session, usedPrefix = '.') {
  const absen = Array.isArray(session.absen) ? session.absen : (session.absen = [])
  const senderKey = normalizeUserKey(m.sender) || stripDevice(m.sender)

  const sudahAbsen = absen.some((item) => {
    const itemKey = normalizeUserKey(getJid(item)) || stripDevice(getJid(item))
    return itemKey === senderKey || stripDevice(getJid(item)) === stripDevice(m.sender)
  })
  if (sudahAbsen) {
    return m.reply('Kamu sudah melakukan absen sebelumnya!')
  }

  const namaUser =
    m.pushName ||
    (conn?.getName ? await conn.getName(m.sender) : stripDevice(m.sender).split('@')[0])

  absen.push({
    id: senderKey,
    name: namaUser
  })

  const dbAbsen = loadAbsen()
  const id = stripDevice(m.chat)
  if (!session.namaGroup) {
    session.namaGroup = await getGroupName(conn, m)
  }
  if (!session.dateKey) {
    session.dateKey = getJakartaDateInfo().dateKey
  }
  dbAbsen[id] = session
  saveAbsen(dbAbsen)

  const list = absen.map((v, i) => `║ ${i + 1}. ${getName(v, conn)}`).join('\n')
  const caption = `*Group:* ${session.namaGroup}
*Tanggal:* ${session.tanggal || '-'}
*Keterangan:* ${session.keterangan || 'Absen Kehadiran'}

╔══「 *Daftar Hadir* 」
║ Total: ${absen.length} orang
${list}
╚════════════

Ketik *${usedPrefix}absen* atau *absen* untuk ikut absen.`

  return m.reply(caption)
}

let handler = async (m, { conn, text, usedPrefix, command, participants, isAdmin, isOwner }) => {
  startAbsenReminderScheduler(conn)

  const dbAbsen = loadAbsen()
  const id = stripDevice(m.chat)
  const now = Date.now()
  const { tanggal } = getJakartaDateInfo(new Date(now))

  const adminCommands = ['mulaiabsen', 'cekabsen', 'tagabsen', 'hapusabsen']
  const hasAdmin = Boolean(isOwner || isAdmin || (m.isGroup && (await isGroupAdmin(conn, m.chat, m.sender))))
  if (adminCommands.includes(command) && !hasAdmin) {
    return m.reply('❌ Perintah ini hanya dapat digunakan oleh *Admin Grup*!')
  }

  if (command === 'mulaiabsen') {
    if (id in dbAbsen) {
      const { reset } = ensureSessionCurrentDate(dbAbsen, id, now)
      if (reset) {
        saveAbsen(dbAbsen)
      } else {
        return m.reply(
          `_*Masih ada sesi absen yang berjalan di grup ini!*_\n\nKetik *${usedPrefix}hapusabsen* untuk menghapus sesi sebelumnya.`
        )
      }
    }

    const namaGroup = await getGroupName(conn, m)
    const keterangan = text ? text : 'Absen Kehadiran'
    const { dateKey } = getJakartaDateInfo(new Date(now))
    const caption = `*📋 ABSENSI GRUP DIMULAI*

*Group:* ${namaGroup}
*Tanggal:* ${tanggal}
*Keterangan:* ${keterangan}
*Reminder:* Otomatis setiap 30 menit (auto-reset tiap ganti tanggal)

Silakan ketik *${usedPrefix}absen* atau *absen* untuk mengisi daftar hadir!

*Command Admin:*
- ${usedPrefix}cekabsen — Lihat daftar yang sudah absen
- ${usedPrefix}tagabsen — Tag member yang belum absen
- ${usedPrefix}hapusabsen — Hapus / tutup sesi absen`

    dbAbsen[id] = {
      absen: [],
      keterangan,
      tanggal,
      dateKey,
      namaGroup,
      prefix: usedPrefix,
      startedAt: now,
      lastReminderAt: now
    }
    saveAbsen(dbAbsen)

    return conn.sendMessage(m.chat, { text: caption }, { quoted: m.raw || m })
  }

  if (!(id in dbAbsen)) {
    return m.reply(
      `_*Tidak ada sesi absen yang berlangsung di grup ini!*_\n\nKetik *${usedPrefix}mulaiabsen [keterangan]* untuk memulai absen.`
    )
  }

  const { session, reset } = ensureSessionCurrentDate(dbAbsen, id, now)
  if (!Array.isArray(session.absen)) {
    session.absen = []
  }
  if (!session.namaGroup) {
    session.namaGroup = await getGroupName(conn, m)
  }
  if (reset) {
    saveAbsen(dbAbsen)
  }

  if (command === 'absen') {
    return recordAbsen(conn, m, session, usedPrefix || session.prefix || '.')
  }

  if (command === 'cekabsen') {
    const meta = await getGroupMetadataSafe(conn, m.chat)
    const groupParticipants = Array.isArray(participants) && participants.length ? participants : meta.participants
    const absen = session.absen

    const list =
      absen.length > 0
        ? absen.map((v, i) => `║ ${i + 1}. ${getName(v, conn)}`).join('\n')
        : '║ _Belum ada yang absen_'

    const caption = `*📋 CEK DAFTAR ABSEN*

*Group:* ${session.namaGroup}
*Tanggal:* ${session.tanggal || tanggal}
*Keterangan:* ${session.keterangan}

╔══「 *Sudah Absen* 」
║ Total: ${absen.length} / ${groupParticipants.length} member
${list}
╚════════════

*${usedPrefix}tagabsen* — tag yang belum absen
*${usedPrefix}hapusabsen* — hapus sesi absen`

    return m.reply(caption)
  }

  if (command === 'tagabsen') {
    const meta = await getGroupMetadataSafe(conn, m.chat)
    const groupParticipants = Array.isArray(participants) && participants.length ? participants : meta.participants

    const belumAbsen = computeBelumAbsen(groupParticipants, session.absen, conn)
    if (belumAbsen.length === 0) {
      return m.reply('🎉 Mantap! Semua member grup sudah mengisi absen.')
    }

    const list = buildMentionLines(belumAbsen).join('\n')
    const caption = `*⚠️ PANGGILAN ABSEN*

*Group:* ${session.namaGroup}
*Tanggal:* ${session.tanggal || tanggal}
*Keterangan:* ${session.keterangan}

╔══「 *Belum Absen* 」
║ Total: ${belumAbsen.length} member
${list}
╚════════════

Segera ketik *${usedPrefix}absen* atau *absen* untuk mengisi daftar hadir!`

    return sendMentionedText(conn, m.chat, caption, belumAbsen, m.raw || m)
  }

  if (command === 'hapusabsen') {
    delete dbAbsen[id]
    saveAbsen(dbAbsen)
    return m.reply('✅ Sesi absen di grup ini berhasil dihapus!')
  }
}

handler.before = async function beforeAbsen(m, { conn, usedPrefix = '.' } = {}) {
  const activeConn = conn || this
  if (!m?.isGroup || !m?.chat || !m?.sender) return false
  if (m.fromMe || isBotSender(activeConn, m.sender)) return false
  if (m.mtype === 'protocolMessage' || m.mtype === 'reactionMessage') return false

  const rawBody = String(m.text || m.body || '').trim()
  if (!/^absen$/i.test(rawBody)) return false

  const id = stripDevice(m.chat)
  const msgId = m?.raw?.key?.id || m?.key?.id || ''
  if (isDuplicateMessage(id, msgId)) return false

  const dbAbsen = loadAbsen()
  if (!(id in dbAbsen)) return false

  const now = Date.now()
  const { session, reset } = ensureSessionCurrentDate(dbAbsen, id, now)
  if (!session) return false
  if (reset) {
    saveAbsen(dbAbsen)
  }

  startAbsenReminderScheduler(activeConn)
  await recordAbsen(activeConn, m, session, session.prefix || usedPrefix || '.')
  return false
}

handler.help = ['mulaiabsen [teks]', 'absen', 'cekabsen', 'tagabsen', 'hapusabsen']
handler.tags = ['group']
handler.command = ['mulaiabsen', 'absen', 'cekabsen', 'tagabsen', 'hapusabsen']
handler.group = true

export default handler