import fs from 'fs'
import path from 'path'
import { EventEmitter } from 'node:events'
import chalk from 'chalk'
import pino from 'pino'
import {
  WaClient,
  createStore,
  createNoopLogger,
  fetchLatestWaWebVersion as zapoFetchLatestWaWebVersion
} from 'zapo-js'
import * as storeSqlitePkg from '@zapo-js/store-sqlite'
import config from './config.js'
import { attach, protoType } from './lib/simple.js'
import {
  loadDatabase,
  saveDatabase,
  flushAllDatabases,
  setLidMapping,
  migrateUsersToLid
} from './lib/database.js'
import {
  cleanupExpiredLogs,
  startLogAutoCleanup,
  stopLogAutoCleanup
} from './lib/print.js'
import {
  loadPlugins,
  handleMessage,
  participantsUpdate,
  deleteMessage
} from './handler.js'
import {
  startAbsenReminderScheduler,
  stopAbsenReminderScheduler
} from './plugins/group-absen.js'
import {
  startUltahReminderScheduler,
  stopUltahReminderScheduler
} from './plugins/group-listultah.js'
import {
  startSholatReminderScheduler,
  stopSholatReminderScheduler
} from './plugins/info-jadwalsholat.js'

protoType()

const createSqliteStore =
  storeSqlitePkg.createSqliteStore ||
  storeSqlitePkg.default?.createSqliteStore ||
  storeSqlitePkg.default

function buildSqliteStore(storePath) {
  if (typeof createSqliteStore !== 'function') {
    throw new Error('createSqliteStore tidak ditemukan pada @zapo-js/store-sqlite')
  }
  const backend = createSqliteStore({ path: storePath })
  const store = createStore({
    backends: { sqlite: backend },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'none',
      threads: 'none',
      contacts: 'none'
    }
  })
  return { backend, store }
}

async function closeSqliteBackend(backend) {
  if (!backend) return
  for (const fnName of ['close', 'destroy', 'end', 'disconnect']) {
    if (typeof backend[fnName] === 'function') {
      try {
        await backend[fnName]()
      } catch {}
      break
    }
  }
}

function translateMessageEvent(ev) {
  const key = ev.key || {}
  return {
    key: {
      remoteJid: key.remoteJid || ev.chatJid,
      fromMe: !!key.fromMe,
      id: key.id || ev.stanzaId,
      participant: key.participant || ev.participant,
      ...(key.remoteJidAlt ? { remoteJidAlt: key.remoteJidAlt } : {}),
      ...(key.participantAlt ? { participantAlt: key.participantAlt } : {}),
      ...(key.remoteJidPn ? { remoteJidPn: key.remoteJidPn } : {}),
      ...(key.participantPn ? { participantPn: key.participantPn } : {})
    },
    message: ev.message,
    pushName: ev.pushName,
    messageTimestamp: ev.timestampSeconds ? { low: ev.timestampSeconds } : undefined
  }
}

async function getVersionString() {
  try {
    const res = await zapoFetchLatestWaWebVersion()
    if (Array.isArray(res?.parts)) return res.parts.join('.')
  } catch {}
  return '2.3000.10179'
}

function getConfiguredPairingNumber() {
  const candidates = [
    process.env.PAIRING_NUMBER,
    config.pairingNumber,
    ...(Array.isArray(config.pairingNumbers) ? config.pairingNumbers : [])
  ]
  for (const raw of candidates) {
    const cleaned = String(raw || '').replace(/\D/g, '')
    if (cleaned.length >= 10) return cleaned
  }
  return ''
}

async function resolvePairingNumber() {
  const configured = getConfiguredPairingNumber()
  if (configured) return configured

  const { default: readline } = await import('readline')
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(
      chalk.blueBright('Masukkan nomor WA (contoh 6281234567890): '),
      (ans) => {
        rl.close()
        resolve(String(ans || '').replace(/\D/g, ''))
      }
    )
  })
}

let isStarting = false
let reconnectTimer = null
let schedulersRunning = false
let activeConn = null
let pluginsLoaded = false

function startAllSchedulers(conn) {
  if (schedulersRunning) return
  schedulersRunning = true
  startLogAutoCleanup()
  startAbsenReminderScheduler(conn)
  startUltahReminderScheduler(conn)
  startSholatReminderScheduler(conn)
}

function stopAllSchedulers() {
  if (!schedulersRunning) return
  schedulersRunning = false
  stopLogAutoCleanup()
  stopAbsenReminderScheduler()
  stopUltahReminderScheduler()
  stopSholatReminderScheduler()
}

async function cleanupActiveInstance() {
  stopAllSchedulers()
  if (!activeConn) return
  const oldConn = activeConn
  activeConn = null
  try {
    oldConn.ev?.removeAllListeners?.()
    oldConn._client?.removeAllListeners?.()
    await oldConn._client?.disconnect?.()
  } catch {}
  await closeSqliteBackend(oldConn._sqliteBackend)
  await flushAllDatabases().catch(() => {})
  if (oldConn.chats) {
    for (const k of Object.keys(oldConn.chats)) delete oldConn.chats[k]
  }
}

export async function startBot() {
  if (isStarting) return activeConn
  isStarting = true

  try {
    await cleanupActiveInstance()
    await cleanupExpiredLogs().catch(() => {})

    const sessionDir = path.resolve(config.sessionDir || './session')
    const storePath = config.storeDbFile
      ? path.resolve(config.storeDbFile)
      : path.join(sessionDir, 'state.sqlite')

    fs.mkdirSync(path.dirname(storePath), { recursive: true })
    const sessionId = path.basename(sessionDir)

    const currentDb = loadDatabase()
    await saveDatabase(currentDb, { immediate: true })

    if (!pluginsLoaded) {
      await loadPlugins()
      pluginsLoaded = true
    }

    const { backend, store } = buildSqliteStore(storePath)
    const logger = pino({ level: 'silent' })
    if (typeof logger.child !== 'function') logger.child = () => createNoopLogger()

    const version = await getVersionString()

    let mediaConfig = {}
    if (config.enableMediaProcessor) {
      try {
        const mediaUtils = await import('@zapo-js/media-utils')
        if (typeof mediaUtils.createMediaProcessor === 'function') {
          mediaConfig = {
            media: {
              processor: mediaUtils.createMediaProcessor(),
              generateThumbnail: true,
              generateWaveform: false,
              normalizeVoiceNote: false
            }
          }
        }
      } catch {}
    }

    const client = new WaClient(
      {
        store,
        sessionId,
        version,
        markOnlineOnConnect: true,
        recoverFromClientTooOld: true,
        deviceBrowser: 'chrome',
        ...mediaConfig
      },
      logger
    )

    const baseConn = {
      _client: client,
      _sqliteBackend: backend,
      _store: store,
      _sessionId: sessionId,
      store,
      db: currentDb,
      ev: new EventEmitter(),
      logger,
      chats: {},
      user: null,
      disconnect: async () => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        await cleanupActiveInstance()
      }
    }

    const conn = attach(baseConn)
    conn.ev.setMaxListeners(25)
    activeConn = conn

    const syncUser = () => {
      const creds = client.getCredentials?.()
      if (creds?.meJid) {
        const cleanJid = conn.decodeJid(creds.meJid)
        conn.user = {
          id: creds.meJid,
          jid: cleanJid,
          lid: creds.meLid ? conn.decodeJid(creds.meLid) : undefined,
          name: creds.meDisplayName || creds.pushName || config.botName || 'Bot'
        }
        if (creds.meLid && cleanJid.endsWith('@s.whatsapp.net')) {
          setLidMapping(creds.meLid, cleanJid, { save: false })
        }
      }
    }

    client.on('connection', (ev = {}) => {
      if (ev.status === 'open') {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        syncUser()
        startAllSchedulers(conn)
        console.log(chalk.green(`[BOT] ${config.botName || 'Bot'} terhubung!`))
        conn.ev.emit('connection.update', { connection: 'open', isNewLogin: !!ev.isNewLogin })
      } else if (ev.status === 'close') {
        console.log(chalk.yellow(`[BOT] Koneksi tertutup (${ev.reason || ev.code || 'unknown'}).`))
        stopAllSchedulers()
        conn.ev.emit('connection.update', { connection: 'close', isLogout: !!ev.isLogout })
        if (!ev.isLogout && !reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            startBot().catch((e) => console.error('[RECONNECT ERROR]', e))
          }, 3000)
        }
      } else {
        conn.ev.emit('connection.update', { connection: 'connecting' })
      }
    })

    client.on('auth_pairing_required', () => {
      client._zapoPairingReady = true
    })

    client.on('auth_pairing_code', ({ code }) => {
      if (code) console.log(chalk.bgGreen.black(' PAIRING CODE '), chalk.white(code))
    })

    client.on('auth_paired', ({ credentials }) => {
      syncUser()
      conn.ev.emit('creds.update', credentials)
    })

    client.on('lid_mapping', (updates) => {
      const list = Array.isArray(updates) ? updates : updates ? [updates] : []
      let updated = false
      for (const item of list) {
        const lid = item?.lid || item?.lidJid
        const pn = item?.pn || item?.phoneJid || item?.phoneNumber
        if (lid && pn) {
          conn.isLid?.set?.(conn.decodeJid(lid), conn.decodeJid(pn))
          if (setLidMapping(lid, pn, { save: false })) updated = true
        }
      }
      if (updated && migrateUsersToLid(currentDb)) {
        saveDatabase(currentDb)
      }
      conn.ev.emit('lid-mapping.update', list)
    })

    client.on('message', (ev) => {
      const rawMsg = translateMessageEvent(ev)
      if (!rawMsg?.message && !rawMsg?.key?.id) return
      conn.ev.emit('messages.upsert', { messages: [rawMsg], type: 'notify' })
    })

    client.on('group', (ev = {}) => {
      const gid = ev.groupJid || ev.chatJid
      if (!gid || !Array.isArray(ev.participants) || !ev.participants.length) return
      conn.ev.emit('group-participants.update', {
        id: gid,
        participants: ev.participants,
        action: ev.action,
        author: ev.authorJid
      })
    })

    client.on('message_protocol', (ev = {}) => {
      const pm = ev.protocolMessage
      if (!pm || (pm.type !== 'REVOKE' && pm.type !== 0)) return
      const key = pm.key || {}
      conn.ev.emit('message.delete', {
        remoteJid: key.remoteJid || ev.key?.remoteJid,
        fromMe: !!key.fromMe,
        id: key.id,
        participant: key.participantAlt || key.participant || ev.key?.participant
      })
    })

    conn.ev.on('messages.upsert', async ({ messages, type } = {}) => {
      if (type !== 'notify' || !Array.isArray(messages)) return
      for (const msg of messages) {
        try {
          await handleMessage(conn, msg)
        } catch (err) {
          console.error('[HANDLER ERROR]', err?.message || err)
        }
      }
    })

    conn.ev.on('group-participants.update', async (update) => {
      try {
        await participantsUpdate.call(conn, update)
      } catch (err) {
        console.error('[GROUP UPDATE ERROR]', err?.message || err)
      }
    })

    conn.ev.on('message.delete', async (info) => {
      try {
        await deleteMessage.call(conn, info)
      } catch (err) {
        console.error('[DELETE ERROR]', err?.message || err)
      }
    })

    await client.connect()

    await new Promise((r) => setTimeout(r, 1500))
    syncUser()
    startAllSchedulers(conn)

    const state = client.getState ? client.getState() : {}
    const creds = client.getCredentials ? client.getCredentials() : null
    const isRegistered = Boolean(state?.registered || creds?.meJid)

    if (!isRegistered) {
      if (!client._zapoPairingReady) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 15000)
          client.once('auth_pairing_required', () => {
            clearTimeout(timer)
            client._zapoPairingReady = true
            resolve()
          })
        })
      }

      const cleanNumber = await resolvePairingNumber()

      if (cleanNumber.length >= 10) {
        const reqPairing =
          typeof client.requestPairingCode === 'function'
            ? client.requestPairingCode.bind(client)
            : client.auth?.requestPairingCode?.bind(client.auth)

        if (!reqPairing) {
          throw new Error('requestPairingCode tidak tersedia pada WaClient / client.auth')
        }

        console.log(chalk.cyan(`[PAIRING] Meminta kode untuk ${cleanNumber}...`))
        const code = await reqPairing(cleanNumber)
        const formatted = typeof code === 'string' ? code.match(/.{1,4}/g)?.join('-') || code : code
        console.log(chalk.bgGreen.black(' YOUR PAIRING CODE '), chalk.bold(formatted))
      }
    }

    return conn
  } finally {
    isStarting = false
  }
}

setInterval(() => {
  if (activeConn?.chats) {
    const keys = Object.keys(activeConn.chats)
    if (keys.length > 200) {
      for (const k of keys) delete activeConn.chats[k]
    }
  }
  if (global.gc) {
    try {
      global.gc()
    } catch {}
  }
}, 30 * 60 * 1000).unref()

export default startBot