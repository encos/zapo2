import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import config from '../config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.resolve(__dirname, '../data')

const DB_FILE = path.resolve(
  __dirname,
  '..',
  config.dbFile || 'data/database.json'
)
const LID_MAP_FILE = path.resolve(
  __dirname,
  '..',
  config.lidMappingFile || 'data/lidmapping.json'
)

const SAVE_DEBOUNCE_MS = 1200
export const DAILY_MONEY_LIMIT = 500
const TIMEZONE = config.timezone || 'Asia/Jakarta'

let cachedDb = null
let cachedLidMap = null

let dbQueue = Promise.resolve()
let lidQueue = Promise.resolve()

let dbTimer = null
let lidTimer = null
let dbDirty = false
let lidDirty = false
let dirEnsured = false

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeDigits(jid = '') {
  return stripDevice(jid).split('@')[0].replace(/\D/g, '')
}

function getTodayKey(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

function normalizeUserRecord(rawUser) {
  const user = rawUser && typeof rawUser === 'object' ? rawUser : {}
  const money = Number.isFinite(Number(user.money)) ? Math.max(0, Number(user.money)) : 0
  const rawMoneyDaily = user.moneyDaily && typeof user.moneyDaily === 'object' ? user.moneyDaily : {}
  const today = getTodayKey()
  const earnedToday =
    rawMoneyDaily.date === today && Number.isFinite(Number(rawMoneyDaily.earned))
      ? Math.max(0, Number(rawMoneyDaily.earned))
      : 0

  user.money = money
  user.moneyDaily = {
    date: today,
    earned: earnedToday
  }
  return user
}

function normalizeUsersSchema(targetDb = cachedDb) {
  if (!targetDb || typeof targetDb !== 'object') return false
  if (!targetDb.users || typeof targetDb.users !== 'object') targetDb.users = {}
  if (!targetDb.chats || typeof targetDb.chats !== 'object') targetDb.chats = {}
  if (!targetDb.settings || typeof targetDb.settings !== 'object') {
    targetDb.settings = { self: false, antiCall: false }
  }

  let changed = false
  for (const key of Object.keys(targetDb.users)) {
    const prev = targetDb.users[key]
    const next = normalizeUserRecord(prev)
    if (
      prev !== next ||
      prev?.money !== next.money ||
      prev?.moneyDaily?.date !== next.moneyDaily.date ||
      prev?.moneyDaily?.earned !== next.moneyDaily.earned
    ) {
      targetDb.users[key] = next
      changed = true
    }
  }
  return changed
}

async function ensureDirsOnce() {
  if (dirEnsured) return
  await fs.promises.mkdir(DATA_DIR, { recursive: true })
  const dbDir = path.dirname(DB_FILE)
  const lidDir = path.dirname(LID_MAP_FILE)
  if (dbDir !== DATA_DIR) await fs.promises.mkdir(dbDir, { recursive: true })
  if (lidDir !== DATA_DIR && lidDir !== dbDir) {
    await fs.promises.mkdir(lidDir, { recursive: true })
  }
  dirEnsured = true
}

function enqueueAtomicWrite(getQueue, setQueue, filePath, getPayload) {
  const next = getQueue()
    .catch(() => {})
    .then(async () => {
      await ensureDirsOnce()
      const payload = getPayload()
      if (typeof payload !== 'string') return
      const tmp = `${filePath}.${process.pid}.tmp`
      await fs.promises.writeFile(tmp, payload, 'utf-8')
      await fs.promises.rename(tmp, filePath)
    })
  setQueue(next)
  return next
}

function ensureLidMap() {
  if (cachedLidMap && typeof cachedLidMap === 'object') return cachedLidMap

  const initial = { lidToPn: {}, pnToLid: {} }
  try {
    const raw = fs.readFileSync(LID_MAP_FILE, 'utf-8').trim()
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        if (parsed.lidToPn || parsed.pnToLid) {
          initial.lidToPn = parsed.lidToPn && typeof parsed.lidToPn === 'object' ? parsed.lidToPn : {}
          initial.pnToLid = parsed.pnToLid && typeof parsed.pnToLid === 'object' ? parsed.pnToLid : {}
        } else {
          for (const k of Object.keys(parsed)) {
            const key = stripDevice(k)
            const val = stripDevice(parsed[k])
            if (key.endsWith('@lid') && val) {
              initial.lidToPn[key] = val
              initial.pnToLid[val] = key
            }
          }
        }
      }
    }
  } catch {}

  cachedLidMap = initial
  return cachedLidMap
}

function flushLidMapNow() {
  if (!cachedLidMap || !lidDirty) return lidQueue
  lidDirty = false
  return enqueueAtomicWrite(
    () => lidQueue,
    (q) => {
      lidQueue = q
    },
    LID_MAP_FILE,
    () => JSON.stringify(cachedLidMap)
  )
}

function scheduleLidFlush() {
  lidDirty = true
  if (lidTimer) return lidQueue
  lidTimer = setTimeout(() => {
    lidTimer = null
    flushLidMapNow().catch(() => {})
  }, SAVE_DEBOUNCE_MS)
  if (typeof lidTimer.unref === 'function') lidTimer.unref()
  return lidQueue
}

export function registerLidMapping(lidJid, pnJid, { save = true } = {}) {
  const lid = stripDevice(lidJid)
  const pn = stripDevice(pnJid)
  if (!lid || !pn) return false

  const mapObj = ensureLidMap()
  const cleanLid = lid.endsWith('@lid') ? lid : `${normalizeDigits(lid)}@lid`
  const cleanPn = pn.includes('@') ? pn : `${normalizeDigits(pn)}@s.whatsapp.net`

  if (!normalizeDigits(cleanLid) || !normalizeDigits(cleanPn)) return false

  const changed = mapObj.lidToPn[cleanLid] !== cleanPn || mapObj.pnToLid[cleanPn] !== cleanLid
  if (changed) {
    mapObj.lidToPn[cleanLid] = cleanPn
    mapObj.pnToLid[cleanPn] = cleanLid
    if (save) scheduleLidFlush()
  }
  return changed
}

export function setLidMapping(lidJid, pnJid, { save = true } = {}) {
  return registerLidMapping(lidJid, pnJid, { save })
}

export function resolvePnFromLid(jid) {
  const clean = stripDevice(jid)
  if (!clean) return null
  if (!clean.endsWith('@lid')) return clean

  const mapObj = ensureLidMap()
  return mapObj.lidToPn[clean] || null
}

export function resolveLidForJid(jid) {
  const clean = stripDevice(jid)
  if (!clean) return ''
  if (clean.endsWith('@lid')) return clean

  const mapObj = ensureLidMap()
  if (mapObj.pnToLid[clean]) return mapObj.pnToLid[clean]

  const digits = normalizeDigits(clean)
  if (digits) {
    const candidatePn = `${digits}@s.whatsapp.net`
    if (mapObj.pnToLid[candidatePn]) return mapObj.pnToLid[candidatePn]
  }

  return clean
}

export function migrateUsersToLid(targetDb = cachedDb) {
  if (!targetDb || typeof targetDb !== 'object') return false
  const mapObj = ensureLidMap()
  if (!targetDb.users || typeof targetDb.users !== 'object') targetDb.users = {}
  if (!targetDb.chats || typeof targetDb.chats !== 'object') targetDb.chats = {}
  if (!targetDb.settings || typeof targetDb.settings !== 'object') {
    targetDb.settings = { self: false, antiCall: false }
  }

  const users = targetDb.users
  const keys = Object.keys(users)
  let changed = false

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const cleanKey = stripDevice(key)
    const lidKey = !cleanKey.endsWith('@lid') ? mapObj.pnToLid[cleanKey] : null
    if (lidKey) {
      const val = users[key]
      users[lidKey] = val && typeof val === 'object'
        ? Object.assign(users[lidKey] && typeof users[lidKey] === 'object' ? users[lidKey] : {}, val)
        : val
      delete users[key]
      changed = true
    }
  }
  return changed
}

export function getUserRecord(jid, targetDb = cachedDb) {
  const database = targetDb || loadDatabase()
  const key = resolveLidForJid(jid) || stripDevice(jid)
  if (!key) return null
  if (!database.users || typeof database.users !== 'object') database.users = {}
  database.users[key] = normalizeUserRecord(database.users[key])
  return database.users[key]
}

export function getRemainingDailyMoney(jid, targetDb = cachedDb) {
  const user = getUserRecord(jid, targetDb)
  if (!user) return 0
  return Math.max(0, DAILY_MONEY_LIMIT - user.moneyDaily.earned)
}

export function addMoneyWithDailyLimit(jid, amount, { save = true, targetDb = cachedDb } = {}) {
  const numericAmount = Number(amount)
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    const user = getUserRecord(jid, targetDb)
    return {
      ok: false,
      reason: 'invalid_amount',
      added: 0,
      remaining: user ? Math.max(0, DAILY_MONEY_LIMIT - user.moneyDaily.earned) : 0,
      earnedToday: user ? user.moneyDaily.earned : 0,
      money: user ? user.money : 0
    }
  }

  const database = targetDb || loadDatabase()
  const user = getUserRecord(jid, database)
  const remaining = Math.max(0, DAILY_MONEY_LIMIT - user.moneyDaily.earned)
  const added = Math.min(numericAmount, remaining)

  if (added > 0) {
    user.money += added
    user.moneyDaily.earned += added
    if (save) saveDatabase(database)
  }

  return {
    ok: added > 0,
    capped: added < numericAmount,
    requested: numericAmount,
    added,
    remaining: Math.max(0, DAILY_MONEY_LIMIT - user.moneyDaily.earned),
    earnedToday: user.moneyDaily.earned,
    money: user.money
  }
}

export function loadDatabase() {
  if (cachedDb) {
    normalizeUsersSchema(cachedDb)
    return cachedDb
  }

  let nextDb = { users: {}, chats: {}, settings: { self: false, antiCall: false } }
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf-8').trim()
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') nextDb = parsed
    }
  } catch {}

  migrateUsersToLid(nextDb)
  normalizeUsersSchema(nextDb)
  cachedDb = nextDb
  return cachedDb
}

export const db = loadDatabase()

function flushDatabaseNow() {
  if (!cachedDb || !dbDirty) return dbQueue
  dbDirty = false
  return enqueueAtomicWrite(
    () => dbQueue,
    (q) => {
      dbQueue = q
    },
    DB_FILE,
    () => JSON.stringify(cachedDb)
  )
}

export function saveDatabase(targetDb = cachedDb, { immediate = false } = {}) {
  if (!targetDb || typeof targetDb !== 'object') return Promise.resolve()
  migrateUsersToLid(targetDb)
  normalizeUsersSchema(targetDb)
  cachedDb = targetDb
  dbDirty = true

  if (immediate) {
    if (dbTimer) {
      clearTimeout(dbTimer)
      dbTimer = null
    }
    return flushDatabaseNow()
  }

  if (!dbTimer) {
    dbTimer = setTimeout(() => {
      dbTimer = null
      flushDatabaseNow().catch(() => {})
    }, SAVE_DEBOUNCE_MS)
    if (typeof dbTimer.unref === 'function') dbTimer.unref()
  }
  return dbQueue
}

export async function flushAllDatabases() {
  if (dbTimer) {
    clearTimeout(dbTimer)
    dbTimer = null
  }
  if (lidTimer) {
    clearTimeout(lidTimer)
    lidTimer = null
  }
  await Promise.all([flushDatabaseNow(), flushLidMapNow()])
}

export default {
  db,
  DAILY_MONEY_LIMIT,
  loadDatabase,
  saveDatabase,
  flushAllDatabases,
  getUserRecord,
  getRemainingDailyMoney,
  addMoneyWithDailyLimit,
  resolveLidForJid,
  resolvePnFromLid,
  registerLidMapping,
  setLidMapping,
  migrateUsersToLid
}