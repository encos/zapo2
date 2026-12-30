import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import config from './config.js'
import { smsg, isGroupAdmin } from './lib/simple.js'
import {
  loadDatabase,
  saveDatabase,
  resolveLidForJid,
  resolvePnFromLid,
  registerLidMapping,
  getUserRecord,
  DAILY_MONEY_LIMIT
} from './lib/database.js'
import { printMessage } from './lib/print.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGINS_DIR = path.resolve(__dirname, 'plugins')

const pluginsMap = new Map()
let cachedPluginList = []
let beforeHooks = []
let participantHooks = []
let deleteHooks = []
let regexCommandEntries = []
let exactCommandIndex = new Map()

let watchStarted = false
let reloadTimer = null
let cachedPrefixes = null
let cachedOwnerSets = null

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeDigits(value = '') {
  return stripDevice(String(value || '')).split('@')[0].replace(/\D/g, '')
}

function toArray(val) {
  if (!val) return []
  return Array.isArray(val) ? val : [val]
}

function getPrefixes() {
  if (cachedPrefixes) return cachedPrefixes
  const raw = config.prefixes || config.prefix || ['.', '!', '/']
  cachedPrefixes = toArray(raw)
    .map((p) => String(p || '').trim())
    .filter(Boolean)
  return cachedPrefixes
}

function getOwnerSets() {
  if (cachedOwnerSets) return cachedOwnerSets
  const rawOwners = [
    ...toArray(config.owners),
    ...toArray(config.ownerNumber),
    ...toArray(config.owner)
  ]
  const rawOwnerLids = [
    ...toArray(config.ownerLids),
    ...toArray(config.ownerLid)
  ]
  cachedOwnerSets = {
    ownerNums: new Set(rawOwners.map((o) => normalizeDigits(o)).filter(Boolean)),
    ownerLidSet: new Set(rawOwnerLids.map((l) => normalizeDigits(l)).filter(Boolean))
  }
  return cachedOwnerSets
}

function isBotOwner(senderJid = '', conn = null, rawMessage = null) {
  const key = rawMessage?.key || {}
  const candidates = [
    senderJid,
    key.participant,
    key.participantAlt,
    key.participantPn,
    key.remoteJid,
    key.remoteJidAlt,
    key.remoteJidPn
  ]
    .map((j) => stripDevice(j))
    .filter(Boolean)

  const expanded = new Set(candidates)
  for (const jid of candidates) {
    if (jid.endsWith('@lid')) {
      const pn = resolvePnFromLid(jid)
      if (pn) expanded.add(stripDevice(pn))
    } else if (jid.endsWith('@s.whatsapp.net')) {
      const lid = resolveLidForJid(jid)
      if (lid) expanded.add(stripDevice(lid))
    }
  }

  const { ownerNums, ownerLidSet } = getOwnerSets()

  for (const jid of expanded) {
    const [userPart, serverPart] = jid.split('@')
    const digits = String(userPart || '').replace(/\D/g, '')
    if (!digits) continue
    if (serverPart === 'lid' && ownerLidSet.has(digits)) return true
    if (ownerNums.has(digits)) return true
  }

  const botIds = new Set(
    [
      conn?.user?.id,
      conn?.user?.jid,
      conn?.user?.lid,
      conn?._client?.getCredentials?.()?.meJid,
      conn?._client?.getCredentials?.()?.meLid
    ]
      .map((j) => stripDevice(j))
      .filter(Boolean)
  )

  for (const jid of expanded) {
    if (botIds.has(jid)) return true
  }
  return false
}

function parseRegexString(val) {
  if (val instanceof RegExp) return val
  if (typeof val !== 'string') return null
  const match = val.match(/^\/(.+)\/([gimsuy]*)$/)
  if (!match) return null
  try {
    return new RegExp(match[1], match[2])
  } catch {
    return null
  }
}

function compileCommandMatchers(cmdSource) {
  const exact = []
  const regexes = []
  const list = Array.isArray(cmdSource) ? cmdSource : [cmdSource]

  for (const item of list) {
    if (!item) continue
    const rx = parseRegexString(item)
    if (rx) {
      regexes.push(rx)
    } else {
      exact.push(String(item).toLowerCase())
    }
  }
  return { exact, regexes }
}

function rebuildPluginIndexes() {
  const list = [...pluginsMap.values()]
  const nextBefore = []
  const nextParticipants = []
  const nextDelete = []
  const nextExact = new Map()
  const nextRegex = []

  for (const entry of list) {
    if (entry.before) nextBefore.push(entry)
    if (entry.participantsUpdate) nextParticipants.push(entry)
    if (entry.deleteMessage) nextDelete.push(entry)

    if (entry.runFn) {
      for (const cmd of entry.exactCmds) {
        if (!nextExact.has(cmd)) nextExact.set(cmd, entry)
      }
      if (entry.regexCmds.length) {
        nextRegex.push(entry)
      }
    }
  }

  cachedPluginList = list
  beforeHooks = nextBefore
  participantHooks = nextParticipants
  deleteHooks = nextDelete
  exactCommandIndex = nextExact
  regexCommandEntries = nextRegex
}

function normalizePluginEntry(fileName, mod) {
  const def = mod?.default
  const baseName = path.basename(fileName, path.extname(fileName))

  let runFn = null
  let metaSource = null
  let isObjectExecute = false

  if (typeof def === 'function') {
    runFn = def
    metaSource = def
  } else if (def && typeof def === 'object') {
    metaSource = def
    if (typeof def.execute === 'function') {
      runFn = def.execute
      isObjectExecute = true
    } else if (typeof def.handler === 'function') {
      runFn = def.handler
    } else if (typeof def.run === 'function') {
      runFn = def.run
      isObjectExecute = true
    }
  } else if (typeof mod?.handler === 'function') {
    runFn = mod.handler
    metaSource = mod.handler
  } else if (typeof mod?.execute === 'function') {
    runFn = mod.execute
    metaSource = mod
    isObjectExecute = true
  }

  const before =
    typeof metaSource?.before === 'function'
      ? metaSource.before
      : typeof mod?.before === 'function'
        ? mod.before
        : null

  const participantsUpdate =
    typeof metaSource?.participantsUpdate === 'function'
      ? metaSource.participantsUpdate
      : typeof mod?.participantsUpdate === 'function'
        ? mod.participantsUpdate
        : null

  const deleteMessage =
    typeof metaSource?.deleteMessage === 'function'
      ? metaSource.deleteMessage
      : typeof mod?.deleteMessage === 'function'
        ? mod.deleteMessage
        : null

  if (!runFn && !before && !participantsUpdate && !deleteMessage) {
    return null
  }

  const command = metaSource?.command ?? mod?.command ?? def?.command ?? baseName
  const { exact, regexes } = compileCommandMatchers(command)

  return {
    fileName,
    def,
    runFn,
    isObjectExecute,
    command,
    exactCmds: exact,
    regexCmds: regexes,
    help: metaSource?.help ?? mod?.help ?? [],
    tags: metaSource?.tags ?? mod?.tags ?? [],
    owner: Boolean(metaSource?.owner ?? mod?.owner ?? false),
    group: Boolean(metaSource?.group ?? mod?.group ?? false),
    admin: Boolean(metaSource?.admin ?? mod?.admin ?? false),
    premium: Boolean(metaSource?.premium ?? mod?.premium ?? false),
    before,
    participantsUpdate,
    deleteMessage
  }
}

async function invokePlugin(entry, conn, m, extra) {
  if (!entry?.runFn) return
  if (entry.isObjectExecute && entry.def && typeof entry.def === 'object') {
    return entry.runFn.call(entry.def, conn, m, {
      ...extra,
      prefix: extra.usedPrefix
    })
  }
  return entry.runFn.call(conn, m, extra)
}

async function loadSinglePlugin(fileName, { rebuild = true } = {}) {
  const fullPath = path.join(PLUGINS_DIR, fileName)
  let stat
  try {
    stat = await fs.promises.stat(fullPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      pluginsMap.delete(fileName)
      if (rebuild) rebuildPluginIndexes()
    }
    return
  }

  try {
    const url = `${pathToFileURL(fullPath).href}?v=${stat.mtimeMs}`
    const mod = await import(url)
    const entry = normalizePluginEntry(fileName, mod)
    if (entry) {
      pluginsMap.set(fileName, entry)
    } else {
      pluginsMap.delete(fileName)
    }
    if (rebuild) rebuildPluginIndexes()
  } catch (err) {
    console.error(`[PLUGIN RELOAD ERROR] ${fileName}:`, err?.message || err)
  }
}

export async function loadPlugins() {
  cachedPrefixes = null
  cachedOwnerSets = null

  await fs.promises.mkdir(PLUGINS_DIR, { recursive: true })
  const entries = await fs.promises.readdir(PLUGINS_DIR, { withFileTypes: true })
  const jsFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))

  const activeSet = new Set(jsFiles)
  for (const existing of pluginsMap.keys()) {
    if (!activeSet.has(existing)) pluginsMap.delete(existing)
  }

  await Promise.all(jsFiles.map((fileName) => loadSinglePlugin(fileName, { rebuild: false })))
  rebuildPluginIndexes()
  startPluginWatcher()
  return cachedPluginList
}

function startPluginWatcher() {
  if (watchStarted) return
  watchStarted = true

  try {
    fs.watch(PLUGINS_DIR, (_eventType, filename) => {
      if (!filename || !String(filename).endsWith('.js')) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        cachedPrefixes = null
        cachedOwnerSets = null
        loadSinglePlugin(String(filename)).catch(() => {})
      }, 250)
      if (typeof reloadTimer.unref === 'function') reloadTimer.unref()
    })
  } catch {}
}

function findPluginForCommand(cmdName) {
  const target = String(cmdName || '').toLowerCase()
  const exactMatch = exactCommandIndex.get(target)
  if (exactMatch) return exactMatch

  for (let i = 0; i < regexCommandEntries.length; i++) {
    const entry = regexCommandEntries[i]
    for (let j = 0; j < entry.regexCmds.length; j++) {
      if (entry.regexCmds[j].test(target)) return entry
    }
  }
  return null
}

function syncLidFromRawKey(key = {}) {
  const pairs = [
    [key?.participant, key?.participantAlt || key?.participantPn],
    [key?.remoteJid, key?.remoteJidAlt || key?.remoteJidPn]
  ]
  for (let i = 0; i < pairs.length; i++) {
    const [a, b] = pairs[i]
    if (!a || !b) continue
    const sa = stripDevice(a)
    const sb = stripDevice(b)
    if (sa.endsWith('@lid')) registerLidMapping(sa, sb)
    else if (sb.endsWith('@lid')) registerLidMapping(sb, sa)
  }
}

function ensureDbRecords(db, chatJid, senderJid, pushName = 'User') {
  if (!db.users || typeof db.users !== 'object') db.users = {}
  if (!db.chats || typeof db.chats !== 'object') db.chats = {}
  if (!db.settings || typeof db.settings !== 'object') {
    db.settings = { self: false, antiCall: false }
  }

  const userKey = resolveLidForJid(senderJid) || stripDevice(senderJid)
  let user = null
  if (userKey) {
    user = getUserRecord(userKey, db)
    const existing = db.users[userKey]
    if (existing && typeof existing === 'object') {
      if (existing.hit === undefined) existing.hit = 0
      if (existing.premium === undefined) existing.premium = false
      if (existing.banned === undefined) existing.banned = false
      if (pushName && existing.name !== pushName) {
        existing.name = pushName
      }
      user = existing
    }
  }

  const chatKey = stripDevice(chatJid)
  if (chatKey && !db.chats[chatKey]) {
    db.chats[chatKey] = {
      mute: false,
      antiLink: false,
      welcome: false
    }
  }

  return {
    user,
    chat: chatKey ? db.chats[chatKey] : null
  }
}

export async function handleMessage(conn, rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'object') return

  syncLidFromRawKey(rawMessage.key || {})

  const m = smsg(conn, rawMessage)
  if (!m || !m.chat) return
  if (m.mtype === 'protocolMessage' || m.mtype === 'reactionMessage') return

  await printMessage(m, conn).catch(() => {})

  if (!cachedPluginList.length) {
    await loadPlugins()
  }

  const db = conn?.db || loadDatabase()
  const { user, chat } = ensureDbRecords(db, m.chat, m.sender, m.pushName)
  const isOwner = isBotOwner(m.sender, conn, rawMessage)

  if (db.settings?.self && !isOwner && !m.fromMe) {
    return
  }

  if (user?.banned && !isOwner) {
    return
  }

  const prefixes = getPrefixes()
  const body = String(m.text || m.body || '').trim()

  const baseExtra = {
    conn,
    args: [],
    text: '',
    usedPrefix: '',
    prefixes,
    command: '',
    plugins: cachedPluginList,
    db,
    chat,
    user,
    isAdmin: false,
    isOwner,
    dailyMoneyLimit: DAILY_MONEY_LIMIT
  }

  for (let i = 0; i < beforeHooks.length; i++) {
    const entry = beforeHooks[i]
    try {
      const stop = await entry.before.call(conn, m, baseExtra)
      if (stop === true) return
    } catch (err) {
      console.error('[PLUGIN BEFORE ERROR]', err?.message || err)
    }
  }

  const matchedPrefix = prefixes.find((p) => body.startsWith(p))
  if (!matchedPrefix) return

  const withoutPrefix = body.slice(matchedPrefix.length).trim()
  if (!withoutPrefix) return

  const [rawCmd, ...args] = withoutPrefix.split(/\s+/)
  const command = String(rawCmd || '').toLowerCase()
  const text = args.join(' ').trim()

  const targetPlugin = findPluginForCommand(command)
  if (!targetPlugin || !targetPlugin.runFn) return

  if (chat?.mute && !isOwner && !command.startsWith('unmute')) {
    return
  }

  if (targetPlugin.owner && !isOwner) {
    return m.reply('Perintah ini khusus untuk owner bot.')
  }

  if (targetPlugin.group && !m.isGroup) {
    return m.reply('Perintah ini hanya bisa digunakan di dalam grup.')
  }

  let isAdmin = false
  if (m.isGroup && (isOwner || targetPlugin.admin)) {
    isAdmin = isOwner || (await isGroupAdmin(conn, m.chat, m.sender))
  }

  if (targetPlugin.admin && m.isGroup && !isAdmin) {
    return m.reply('Perintah ini khusus untuk admin grup.')
  }

  if (targetPlugin.premium && !isOwner && !user?.premium) {
    return m.reply('Perintah ini khusus untuk user premium.')
  }

  if (user) {
    user.hit = Number(user.hit || 0) + 1
  }

  try {
    await invokePlugin(targetPlugin, conn, m, {
      ...baseExtra,
      args,
      text,
      usedPrefix: matchedPrefix,
      command,
      isAdmin
    })
    saveDatabase(db)
  } catch (err) {
    console.error(`[HANDLER ERROR] ${command}:`, err)
    await m
      .reply(`Terjadi kesalahan saat menjalankan *${matchedPrefix}${command}*: ${err?.message || err}`)
      .catch(() => {})
  }
}

export async function participantsUpdate(update = {}) {
  if (!cachedPluginList.length) {
    await loadPlugins()
  }
  const db = this?.db || loadDatabase()
  for (let i = 0; i < participantHooks.length; i++) {
    const entry = participantHooks[i]
    try {
      await entry.participantsUpdate.call(this, update, { conn: this, db })
    } catch (err) {
      console.error('[PARTICIPANTS UPDATE ERROR]', err?.message || err)
    }
  }
}

export async function deleteMessage(info = {}) {
  if (!cachedPluginList.length) {
    await loadPlugins()
  }
  const db = this?.db || loadDatabase()
  for (let i = 0; i < deleteHooks.length; i++) {
    const entry = deleteHooks[i]
    try {
      await entry.deleteMessage.call(this, info, { conn: this, db })
    } catch (err) {
      console.error('[DELETE MESSAGE ERROR]', err?.message || err)
    }
  }
}

export default {
  loadPlugins,
  handleMessage,
  participantsUpdate,
  deleteMessage
}