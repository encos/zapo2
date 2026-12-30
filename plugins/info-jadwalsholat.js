import fs from 'fs'
import path from 'path'
import https from 'node:https'
import { isGroupAdmin } from '../lib/simple.js'

const JAKARTA_TZ = 'Asia/Jakarta'
const CHECK_TICK_MS = 60 * 1000 // cek tiap 1 menit
const CACHE_TTL_MS = 6 * 60 * 60 * 1000 // cache jadwal 6 jam

const DATA_DIR = path.join(process.cwd(), 'data')
const REMINDER_FILE = path.join(DATA_DIR, 'sholat-reminder.json')

const PRAY_KEYS = ['subuh', 'dzuhur', 'ashar', 'maghrib', 'isya']
const PRAY_LABELS = {
  imsak: 'Imsak',
  subuh: 'Subuh',
  terbit: 'Terbit',
  dhuha: 'Dhuha',
  dzuhur: 'Dzuhur',
  ashar: 'Ashar',
  maghrib: 'Maghrib',
  isya: 'Isya'
}

const globalState = globalThis.__sholatReminderState ?? {
  conn: null,
  timer: null,
  runningTick: false,
  data: null,
  scheduleCache: new Map()
}
globalThis.__sholatReminderState = globalState

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function ensureStore() {
  if (globalState.data && typeof globalState.data === 'object') {
    return globalState.data
  }
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }
  if (!fs.existsSync(REMINDER_FILE)) {
    const empty = {}
    const tmp = `${REMINDER_FILE}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(empty, null, 2))
    fs.renameSync(tmp, REMINDER_FILE)
    globalState.data = empty
    return empty
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(REMINDER_FILE, 'utf-8'))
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
  const tmp = `${REMINDER_FILE}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, REMINDER_FILE)
  globalState.data = data
}

function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        timeout: 20000
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume()
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => resolve(data))
      }
    )
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('Timeout mengambil data jadwal sholat'))
    })
    req.on('error', reject)
  })
}

function getJakartaParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: JAKARTA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now)

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  const readable = new Intl.DateTimeFormat('id-ID', {
    timeZone: JAKARTA_TZ,
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(now)

  const year = map.year || '2026'
  const month = map.month || '01'
  const day = map.day || '01'
  const hour = String(map.hour || '00').padStart(2, '0')
  const minute = String(map.minute || '00').padStart(2, '0')

  return {
    year,
    month,
    day,
    hour,
    minute,
    dateKey: `${year}-${month}-${day}`,
    hhmm: `${hour}:${minute}`,
    readable: `${readable.replace(/\./g, ':')} WIB`
  }
}

async function getJadwal(kota = 'jakarta', bulan = '', tahun = '') {
  const jkt = getJakartaParts()
  const monthKey = String(bulan || jkt.month)
  const yearKey = String(tahun || jkt.year)
  const cacheKey = `${String(kota || 'jakarta').trim().toLowerCase()}|${yearKey}-${monthKey}`

  const cached = globalState.scheduleCache.get(cacheKey)
  if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS) {
    const today =
      cached.payload.schedule.find((s) => s.tanggal === jkt.day) ||
      cached.payload.schedule[0] ||
      null
    return { ...cached.payload, waktuWib: jkt.readable, today }
  }

  const base = 'https://jadwalsholat.org/jadwal-sholat/monthly.php'
  const html = await get(base)

  let cityId = '308'
  let cityName = 'Jakarta'
  const input = String(kota || 'jakarta').trim().toLowerCase()

  const optRe = /<option\s+value="(\d+)"[^>]*>([^<]+)<\/option>/gi
  let match
  while ((match = optRe.exec(html)) !== null) {
    const id = match[1]
    const name = match[2].trim()
    const lowerName = name.toLowerCase()
    if (id === input || lowerName === input || lowerName.includes(input)) {
      cityId = id
      cityName = name
      if (lowerName === input) break
    }
  }

  const params = new URLSearchParams({ id: cityId })
  if (bulan) params.set('m', String(bulan))
  if (tahun) params.set('y', String(tahun))

  const resHtml = await get(`${base}?${params.toString()}`)

  const periodeMatch = resHtml.match(/<h2 class="h2_edit">([^<]+)<\/h2>/i)
  const periode = periodeMatch ? periodeMatch[1].trim() : ''

  const schedule = []
  const rowRe = /<tr class="table_(?:light|dark|highlight)"[^>]*>([\s\S]*?)<\/tr>/gi
  let rMatch
  while ((rMatch = rowRe.exec(resHtml)) !== null) {
    const tds = []
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi
    let tdMatch
    while ((tdMatch = tdRe.exec(rMatch[1])) !== null) {
      tds.push(tdMatch[1].replace(/<[^>]+>/g, '').trim())
    }
    if (tds.length >= 9) {
      schedule.push({
        tanggal: tds[0].padStart(2, '0'),
        imsak: tds[1],
        subuh: tds[2],
        terbit: tds[3],
        dhuha: tds[4],
        dzuhur: tds[5],
        ashar: tds[6],
        maghrib: tds[7],
        isya: tds[8]
      })
    }
  }

  const payload = {
    kota: cityName,
    kotaId: cityId,
    periode,
    schedule
  }
  globalState.scheduleCache.set(cacheKey, { savedAt: Date.now(), payload })

  const today = schedule.find((s) => s.tanggal === jkt.day) || schedule[0] || null
  return {
    status: Boolean(today),
    ...payload,
    waktuWib: jkt.readable,
    today
  }
}

function normalizeTime(val = '') {
  const m = String(val || '').trim().match(/^(\d{1,2}):(\d{2})/)
  if (!m) return ''
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

async function runSholatReminderTick(conn) {
  if (!conn?.sendMessage || globalState.runningTick) return
  globalState.runningTick = true

  try {
    const store = ensureStore()
    const jkt = getJakartaParts()
    const groups = Object.entries(store).filter(([, cfg]) => cfg && cfg.enabled)
    if (!groups.length) return

    // Kelompokkan berdasarkan kota agar fetch jadwal efisien
    const byCity = new Map()
    for (const [chatId, cfg] of groups) {
      const kota = String(cfg.kota || 'jakarta').trim().toLowerCase()
      if (!byCity.has(kota)) byCity.set(kota, [])
      byCity.get(kota).push([chatId, cfg])
    }

    let mutated = false

    for (const [kota, list] of byCity.entries()) {
      let jadwal
      try {
        jadwal = await getJadwal(kota)
      } catch {
        continue
      }
      if (!jadwal?.today) continue

      const duePrayers = PRAY_KEYS.filter((key) => normalizeTime(jadwal.today[key]) === jkt.hhmm)
      if (!duePrayers.length) continue

      for (const [chatId, cfg] of list) {
        const sentToday = Array.isArray(cfg.sentMap?.[jkt.dateKey]) ? cfg.sentMap[jkt.dateKey] : []
        const pending = duePrayers.filter((p) => !sentToday.includes(p))
        if (!pending.length) continue

        for (const prayer of pending) {
          const jam = jadwal.today[prayer]
          const label = PRAY_LABELS[prayer] || prayer
          const text =
            `🕌 *PENGINGAT WAKTU SHOLAT*\n\n` +
            `• *Waktu:* ${label} (${jam} WIB)\n` +
            `• *Wilayah:* ${jadwal.kota}\n` +
            `• *Tanggal:* ${jkt.readable}\n\n` +
            `_Mari tunaikan sholat tepat waktu._`

          try {
            await conn.sendMessage(chatId, { text })
            if (!cfg.sentMap || typeof cfg.sentMap !== 'object') cfg.sentMap = {}
            // Bersihkan tanggal lama agar file tetap ringkas
            for (const oldKey of Object.keys(cfg.sentMap)) {
              if (oldKey !== jkt.dateKey) delete cfg.sentMap[oldKey]
            }
            cfg.sentMap[jkt.dateKey] = [...new Set([...sentToday, prayer])]
            sentToday.push(prayer)
            mutated = true
          } catch {}
        }
      }
    }

    if (mutated) {
      saveStore(store)
    }
  } finally {
    globalState.runningTick = false
  }
}

export function stopSholatReminderScheduler() {
  if (globalState.timer) {
    clearInterval(globalState.timer)
    globalState.timer = null
  }
  globalState.runningTick = false
}

export function startSholatReminderScheduler(conn) {
  if (conn) globalState.conn = conn
  if (globalState.timer) return

  runSholatReminderTick(globalState.conn).catch(() => {})

  globalState.timer = setInterval(() => {
    const activeConn = globalState.conn
    if (!activeConn) return
    runSholatReminderTick(activeConn).catch(() => {})
  }, CHECK_TICK_MS)

  if (typeof globalState.timer.unref === 'function') {
    globalState.timer.unref()
  }
}

async function safeReact(m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
  }
}

let handler = async (m, { conn, args = [], text = '', usedPrefix = '.', prefix = '.', command = 'jadwalsholat', isAdmin, isOwner }) => {
  const activeConn = conn || this
  const activePrefix = usedPrefix || prefix || '.'
  const quotedObj = m?.raw || m
  const cmd = String(command || 'jadwalsholat').toLowerCase()

  startSholatReminderScheduler(activeConn)

  if (cmd === 'setsholat' || cmd === 'statussholat') {
    if (!m.isGroup) {
      return m.reply('Pengaturan reminder waktu sholat hanya bisa dipakai di dalam grup.')
    }

    const chatId = stripDevice(m.chat)
    const store = ensureStore()
    const current = store[chatId] || { enabled: false, kota: 'jakarta', sentMap: {} }

    if (cmd === 'statussholat') {
      return m.reply(
        `🕌 *STATUS REMINDER SHOLAT*\n\n` +
          `• *Status:* ${current.enabled ? 'AKTIF ✅' : 'NONAKTIF ❌'}\n` +
          `• *Wilayah:* ${current.kota || 'jakarta'}\n` +
          `• *Waktu:* Subuh, Dzuhur, Ashar, Maghrib, Isya (WIB)`
      )
    }

    const hasAdmin = Boolean(
      isOwner || isAdmin || (await isGroupAdmin(activeConn, m.chat, m.sender))
    )
    if (!hasAdmin) {
      return m.reply('❌ Hanya *Admin Grup* yang bisa mengubah reminder sholat.')
    }

    const mode = String(args?.[0] || '').toLowerCase()
    if (!['on', 'off', 'enable', 'disable'].includes(mode)) {
      return m.reply(
        `Contoh:\n` +
          `• *${activePrefix}setsholat on jakarta*\n` +
          `• *${activePrefix}setsholat off*`
      )
    }

    const enabled = mode === 'on' || mode === 'enable'
    const kotaArg = args.slice(1).join(' ').trim() || current.kota || 'jakarta'

    store[chatId] = {
      enabled,
      kota: kotaArg,
      sentMap: current.sentMap || {},
      updatedAt: Date.now()
    }
    saveStore(store)

    return m.reply(
      enabled
        ? `✅ Reminder waktu sholat *AKTIF* untuk wilayah *${kotaArg}* (Subuh, Dzuhur, Ashar, Maghrib, Isya).`
        : `🔕 Reminder waktu sholat *DINONAKTIFKAN* untuk grup ini.`
    )
  }

  const kota = String(text || '').trim() || 'jakarta'
  await safeReact(m, '⏳')

  try {
    const jadwal = await getJadwal(kota)

    if (!jadwal.today) {
      await safeReact(m, '❌')
      return m.reply(
        `Maaf, jadwal sholat untuk wilayah *${kota}* tidak ditemukan. Coba gunakan nama kota besar lainnya atau cek format *${activePrefix + command} jakarta*.`
      )
    }

    const caption =
      `🕌 *JADWAL SHOLAT HARIAN*\n\n` +
      `📍 *Wilayah*: ${jadwal.kota}\n` +
      `🗓️ *Periode*: ${jadwal.periode || '-'}\n` +
      `🕒 *Waktu*: ${jadwal.waktuWib}\n\n` +
      `*Imsak*: ${jadwal.today.imsak}\n` +
      `*Subuh*: ${jadwal.today.subuh}\n` +
      `*Terbit*: ${jadwal.today.terbit}\n` +
      `*Dhuha*: ${jadwal.today.dhuha}\n` +
      `*Dzuhur*: ${jadwal.today.dzuhur}\n` +
      `*Ashar*: ${jadwal.today.ashar}\n` +
      `*Maghrib*: ${jadwal.today.maghrib}\n` +
      `*Isya*: ${jadwal.today.isya}\n\n` +
      `_Reminder grup: ${activePrefix}setsholat on <kota>_\n` +
      `_Sumber: jadwalsholat.org_`

    if (typeof activeConn?.sendMessage === 'function' && m?.raw) {
      await activeConn.sendMessage(m.chat, { text: caption }, { quoted: quotedObj })
    } else {
      await m.reply(caption)
    }
    await safeReact(m, '✅')
  } catch (e) {
    await safeReact(m, '❌')
    console.error('[JADWALSHOLAT ERR]', e)
    await m.reply(
      `*Terjadi Kesalahan!*\n\nGagal mengambil data. Server jadwalsholat mungkin sedang down atau format kota tidak valid.\n_Error: ${e?.message || String(e)}_`
    )
  }
}

handler.help = ['jadwalsholat <kota>', 'setsholat <on|off> [kota]', 'statussholat']
handler.tags = ['info']
handler.command = /^(jadwalsholat|setsholat|statussholat)$/i

export default handler