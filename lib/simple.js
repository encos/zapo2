import { fileURLToPath } from 'url'
import path from 'path'
import fs from 'fs'
import util from 'util'
import crypto from 'node:crypto'
import chalk from 'chalk'
import { fileTypeFromBuffer } from 'file-type'

import {
  proto,
  isGroupJid,
  isLidJid,
  isUserJid,
  isNewsletterJid,
  toUserJid,
  normalizeRecipientJid,
  splitJid,
  WA_BROWSERS,
  WA_DISCONNECT_REASONS
} from 'zapo-js'

import { resolvePnFromLid } from './database.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TMP_DIR = path.join(__dirname, '../tmp/simple')
const TMP_MAX_AGE_MS = 60 * 60 * 1000
const TMP_CLEANUP_INTERVAL_MS = 15 * 60 * 1000
const TMP_CLEANUP_CONCURRENCY = 8

let exifModPromise = null
let converterModPromise = null

function loadExif() {
  if (!exifModPromise) exifModPromise = import('./exif.js')
  return exifModPromise
}

function loadConverter() {
  if (!converterModPromise) converterModPromise = import('./converter.js')
  return converterModPromise
}

function toBufferView(data) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  }
  return Buffer.from(data)
}

export const S_WHATSAPP_NET = 's.whatsapp.net'
export const WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60
export {
  proto,
  isGroupJid,
  isLidJid,
  isUserJid,
  isNewsletterJid,
  toUserJid,
  normalizeRecipientJid,
  splitJid,
  WA_BROWSERS,
  WA_DISCONNECT_REASONS
}

export const MessageType = {
  text: 'conversation',
  image: 'imageMessage',
  video: 'videoMessage',
  audio: 'audioMessage',
  sticker: 'stickerMessage',
  document: 'documentMessage',
  location: 'locationMessage',
  contact: 'contactMessage',
  contactsArray: 'contactsArrayMessage',
  liveLocation: 'liveLocationMessage',
  product: 'productMessage',
  order: 'orderMessage',
  list: 'listMessage',
  buttons: 'buttonsMessage',
  template: 'templateMessage',
  react: 'reactionMessage',
  edit: 'protocolMessage',
  extendedText: 'extendedTextMessage'
}

export const DisconnectReason = WA_DISCONNECT_REASONS
export const Browsers = WA_BROWSERS
export const WAMessageStubType = proto.WebMessageInfo?.StubType || {}
export const makeInMemoryStore = () => ({
  bindFromEventBus() {},
  bindToEventEmitter() {},
  toJSON() {
    return {}
  },
  fromJSON() {}
})
export const makeCacheableSignalKeyStore = (keys) => keys

const MEDIA_TYPE_MAP = {
  image: 'imageMessage',
  video: 'videoMessage',
  audio: 'audioMessage',
  document: 'documentMessage',
  sticker: 'stickerMessage',
  ptv: 'videoMessage',
  gif: 'videoMessage',
  ptt: 'audioMessage'
}

export async function cleanupTempDir(maxAgeMs = TMP_MAX_AGE_MS) {
  try {
    const entries = await fs.promises.readdir(TMP_DIR, { withFileTypes: true })
    const cutoff = Date.now() - maxAgeMs

    for (let i = 0; i < entries.length; i += TMP_CLEANUP_CONCURRENCY) {
      const batch = entries.slice(i, i + TMP_CLEANUP_CONCURRENCY)
      await Promise.all(
        batch.map(async (entry) => {
          const fullPath = path.join(TMP_DIR, entry.name)
          try {
            const stat = await fs.promises.lstat(fullPath)
            const ageRef = stat.mtimeMs || stat.birthtimeMs || 0
            if (ageRef > 0 && ageRef < cutoff) {
              await fs.promises.rm(fullPath, { recursive: true, force: true })
            }
          } catch (err) {
            if (err?.code !== 'ENOENT') {}
          }
        })
      )
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {}
  }
}

function startTempCleanupScheduler() {
  const g = globalThis
  if (g.__simpleTmpCleanupTimer) return

  cleanupTempDir().catch(() => {})
  const timer = setInterval(() => {
    cleanupTempDir().catch(() => {})
  }, TMP_CLEANUP_INTERVAL_MS)

  if (typeof timer.unref === 'function') timer.unref()
  g.__simpleTmpCleanupTimer = timer
}

function tmpFilePath(ext = 'bin') {
  const safeExt = String(ext || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin'
  return path.join(TMP_DIR, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${safeExt}`)
}

export function jidDecode(jid) {
  if (!jid) return null
  const m = String(jid).match(/^(.+)@(.+?)(?::(\d+))?$/)
  if (!m) return null
  return { user: m[1], server: m[2], device: m[3] ? parseInt(m[3], 10) : 0 }
}

export function areJidsSameUser(jid1, jid2) {
  const n1 = String(jid1 || '').split('@')[0].split(':')[0]
  const n2 = String(jid2 || '').split('@')[0].split(':')[0]
  return !!n1 && !!n2 && n1 === n2
}

export function generateMessageID() {
  const random = crypto.randomBytes(6).toString('hex')
  return '3EB0' + (Date.now() % 0xffffffff).toString(16).padStart(8, '0') + random.slice(0, 10)
}

async function inferMimetype(type, media) {
  if (typeof media === 'string' && /^https?:/i.test(media)) return undefined
  if (ArrayBuffer.isView(media)) {
    try {
      const ft = await fileTypeFromBuffer(toBufferView(media))
      if (ft?.mime) return ft.mime
    } catch {}
  }
  const map = {
    image: 'image/jpeg',
    video: 'video/mp4',
    audio: 'audio/mpeg',
    document: 'application/octet-stream',
    sticker: 'image/webp'
  }
  return map[type]
}

export async function resolveMedia(media) {
  if (ArrayBuffer.isView(media)) return toBufferView(media)
  if (media instanceof ArrayBuffer) return Buffer.from(media)

  if (typeof media === 'string') {
    if (/^data:.*?\/.*?;base64,/i.test(media)) {
      const commaIdx = media.indexOf(',')
      return Buffer.from(media.slice(commaIdx + 1), 'base64')
    }
    if (/^https?:\/\//i.test(media)) {
      const res = await fetch(media, { signal: AbortSignal.timeout(30000) })
      if (!res.ok) throw new Error(`Failed to fetch media: ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    }
    try {
      return await fs.promises.readFile(media)
    } catch (err) {
      if (err?.code === 'ENOENT') return media
      throw err
    }
  }
  if (media && typeof media === 'object' && media.url) return resolveMedia(media.url)
  return media
}

function unwrapQuotedMessage(quotedRaw) {
  if (!quotedRaw || typeof quotedRaw !== 'object') return null
  let cur = quotedRaw
  for (let i = 0; i < 4; i++) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message
    else break
  }
  const keys = Object.keys(cur).filter(
    (k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage'
  )
  const qType = keys[0] || Object.keys(cur)[0]
  if (!qType) return null
  const qContent = cur[qType] || {}
  return { qType, qContent, container: cur }
}

function wrapMediaSource(target, type) {
  if (!target || typeof target !== 'object') return null
  if (target.message && typeof target.message === 'object') {
    const keys = Object.keys(target.message).filter(
      (k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage'
    )
    if (keys.length) return target.message
  }
  for (const k of Object.keys(target)) {
    if (k.endsWith('Message') && target[k] && typeof target[k] === 'object') {
      return { [k]: target[k] }
    }
  }
  const cleanType = String(type || 'image').replace(/message$/i, '').toLowerCase()
  const key = MEDIA_TYPE_MAP[cleanType] || `${cleanType}Message`
  return { [key]: target }
}

function extractMediaFields(obj = {}) {
  const src = obj?.msg || obj?.message?.[obj?.mtype] || obj
  if (!src || typeof src !== 'object') return {}
  return {
    url: src.url,
    directPath: src.directPath,
    mediaKey: src.mediaKey,
    fileEncSha256: src.fileEncSha256,
    fileSha256: src.fileSha256,
    mimetype: src.mimetype,
    seconds: src.seconds
  }
}

class TtlCache {
  constructor(ttlMs = 24 * 60 * 60 * 1000, maxSize = 2048) {
    this.ttlMs = ttlMs
    this.maxSize = maxSize
    this.map = new Map()
  }
  get(key) {
    const entry = this.map.get(key)
    if (!entry) return null
    if (Date.now() > entry.exp) {
      this.map.delete(key)
      return null
    }
    return entry.val
  }
  has(key) {
    return this.get(key) !== null
  }
  set(key, val) {
    if (this.map.has(key)) this.map.delete(key)
    while (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    this.map.set(key, { val, exp: Date.now() + this.ttlMs })
  }
}

function buildMentionCandidates(conn, rawMentions = []) {
  const primary = new Set()
  const fallback = new Set()

  for (const raw of rawMentions) {
    const clean = conn.decodeJid(String(raw || '').trim())
    if (!clean) continue

    if (clean.endsWith('@lid')) {
      const pn = resolvePnFromLid(clean)
      if (pn && String(pn).endsWith('@s.whatsapp.net')) {
        const cleanPn = conn.decodeJid(String(pn).trim())
        primary.add(cleanPn)
        fallback.add(cleanPn)
      }
      fallback.add(clean)
      if (!primary.size) primary.add(clean)
    } else {
      primary.add(clean)
      fallback.add(clean)
    }
  }

  return {
    primary: [...primary],
    fallback: [...fallback]
  }
}

export function attach(conn) {
  startTempCleanupScheduler()
  if (!conn.isLid) conn.isLid = new TtlCache(24 * 60 * 60 * 1000, 2048)
  if (!conn._lidMiss) conn._lidMiss = new TtlCache(60 * 60 * 1000, 1024)
  if (!conn.chats) conn.chats = {}

  Object.defineProperties(conn, {
    decodeJid: {
      value(jid) {
        if (!jid) return jid
        if (/:\d+@/gi.test(jid)) {
          const decode = jidDecode(jid) || {}
          return (decode.user && decode.server && `${decode.user}@${decode.server}`) || jid
        }
        return jid
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    parseMention: {
      value(text = '') {
        return [...String(text).matchAll(/@(\d{5,16})(?!\d)/g)].map((m) => `${m[1]}@s.whatsapp.net`)
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    toMentionJid: {
      value(jid) {
        return jid ? conn.decodeJid(String(jid)) : null
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    normalizeMentionText: {
      value(text) {
        return text
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    getJid: {
      value(sender) {
        const jid = conn.decodeJid(sender)
        return conn.isLid?.get?.(jid) || jid
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    groupMetadata: {
      async value(jid) {
        if (typeof conn._client?.group?.queryGroupMetadata === 'function') {
          return conn._client.group.queryGroupMetadata(jid)
        }
        return conn._client?.groupMetadata?.(jid) || null
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    groupSettingUpdate: {
      async value(jid, setting) {
        if (typeof conn._client?.group?.setSetting === 'function') {
          if (setting === 'announcement') return conn._client.group.setSetting(jid, 'announcement', true)
          if (setting === 'not_announcement') return conn._client.group.setSetting(jid, 'announcement', false)
          return conn._client.group.setSetting(jid, setting, true)
        }
        return conn._client?.groupSettingUpdate?.(jid, setting)
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    loadMessage: {
      async value(messageID, chatJid) {
        if (!messageID) return null
        try {
          const msgsRepo = conn._store?.session?.(conn._sessionId)?.messages
          if (typeof msgsRepo?.getById === 'function') {
            const rec = await msgsRepo.getById(messageID)
            if (rec?.message) return rec
          }
          if (typeof msgsRepo?.get === 'function') {
            const rec = await msgsRepo.get(chatJid, messageID)
            if (rec?.message) return rec
          }
        } catch {}

        for (const chat of Object.values(conn.chats || {})) {
          const found = chat?.messages?.[messageID]
          if (found?.message) return found
        }
        return null
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    downloadM: {
      async value(m, type, saveToFile) {
        if (!m || typeof m !== 'object') return Buffer.alloc(0)

        const rawMsgObj = m.message || m.container || null
        const target = (rawMsgObj && m.mtype && rawMsgObj[m.mtype]) || m.msg || m
        const hasMeta = Boolean(target?.url || target?.directPath || target?.mediaKey || target?.fileEncSha256)
        if (!hasMeta) return Buffer.alloc(0)

        const wrapper = wrapMediaSource(
          rawMsgObj ? { message: rawMsgObj, mtype: m.mtype } : target,
          type || m.mtype
        )
        if (!wrapper) return Buffer.alloc(0)

        const client = conn._client || {}
        const msgApi = client.message || {}
        const mediaApi = client.media || {}

        const attempts = [
          () => (typeof msgApi.downloadBytes === 'function' ? msgApi.downloadBytes(wrapper) : null),
          () => (typeof msgApi.download === 'function' ? msgApi.download(wrapper) : null),
          () => (typeof msgApi.downloadMedia === 'function' ? msgApi.downloadMedia(wrapper) : null),
          () => (typeof mediaApi.download === 'function' ? mediaApi.download(target) : null),
          () => (typeof client.downloadMedia === 'function' ? client.downloadMedia(wrapper) : null)
        ]

        let bytes = null
        let lastErr = null
        for (const run of attempts) {
          try {
            const out = await run()
            if (out && (Buffer.isBuffer(out) ? out.length > 0 : out.byteLength > 0)) {
              bytes = out
              break
            }
          } catch (err) {
            lastErr = err
          }
        }

        if (!bytes) {
          if (lastErr) conn.logger?.warn?.(`downloadM gagal: ${lastErr?.message || lastErr}`)
          return Buffer.alloc(0)
        }

        const buffer = toBufferView(bytes)
        if (!buffer.length) return Buffer.alloc(0)

        if (saveToFile) {
          const ft = await fileTypeFromBuffer(buffer)
          await fs.promises.mkdir(TMP_DIR, { recursive: true })
          const filename = tmpFilePath(ft?.ext || 'bin')
          await fs.promises.writeFile(filename, buffer)
          return filename
        }
        return buffer
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    downloadContentFromMessage: {
      get() {
        return conn.downloadM
      },
      configurable: true
    },
    sendMessage: {
      async value(jid, content, options = {}) {
        jid = conn.decodeJid(jid)
        const zapMsg = conn?._client?.message

        const rawMentions = [
          ...(Array.isArray(content?.mentions) ? content.mentions : []),
          ...(Array.isArray(content?.mentionedJid) ? content.mentionedJid : []),
          ...(Array.isArray(options?.mentions) ? options.mentions : [])
        ]
        const { primary: primaryMentions, fallback: fallbackMentions } = buildMentionCandidates(conn, rawMentions)

        const quotedObj = options?.quoted?.raw || options?.quoted
        const rawQuoteKey = quotedObj?.key || quotedObj
        const quoteKey =
          rawQuoteKey && typeof rawQuoteKey === 'object'
            ? {
                remoteJid: rawQuoteKey.remoteJid ? conn.decodeJid(rawQuoteKey.remoteJid) : jid,
                ...(rawQuoteKey.id ? { id: rawQuoteKey.id } : {}),
                ...(rawQuoteKey.participant ? { participant: conn.decodeJid(rawQuoteKey.participant) } : {}),
                ...(typeof rawQuoteKey.fromMe === 'boolean' ? { fromMe: rawQuoteKey.fromMe } : {})
              }
            : undefined

        const isMediaWithoutQuote = content?.audio != null || content?.document != null
        const initialQuote = !isMediaWithoutQuote && quoteKey?.id ? quoteKey : undefined

        const sendWithFallback = async (targetPayload, useQuote, useMentions) => {
          const isObj = typeof targetPayload === 'object' && targetPayload !== null
          const baseCtx = isObj ? targetPayload.contextInfo : undefined

          const buildAttempt = (list, withQuote, mode) => {
            const payload = isObj ? { ...targetPayload } : targetPayload
            const opts = {}

            if (withQuote && useQuote) {
              opts.quote = useQuote
            }

            if (useMentions && list.length) {
              if (mode === 'full') {
                payload.mentions = list
                payload.mentionedJid = list
                payload.contextInfo = baseCtx ? { ...baseCtx, mentionedJid: list } : { mentionedJid: list }
                opts.mentions = list
                opts.mentionedJid = list
              } else if (mode === 'opts-only') {
                opts.mentions = list
                opts.mentionedJid = list
              } else if (mode === 'context-only') {
                payload.contextInfo = baseCtx ? { ...baseCtx, mentionedJid: list } : { mentionedJid: list }
              }
            } else if (isObj) {
              delete payload.mentions
              delete payload.mentionedJid
            }

            return { payload, opts }
          }

          const attempts = []
          if (useMentions && primaryMentions.length) {
            attempts.push(buildAttempt(primaryMentions, true, 'full'))
            attempts.push(buildAttempt(primaryMentions, false, 'full'))
            attempts.push(buildAttempt(primaryMentions, true, 'opts-only'))
            attempts.push(buildAttempt(primaryMentions, true, 'context-only'))
          }
          if (
            useMentions &&
            fallbackMentions.length &&
            fallbackMentions.join(',') !== primaryMentions.join(',')
          ) {
            attempts.push(buildAttempt(fallbackMentions, true, 'full'))
            attempts.push(buildAttempt(fallbackMentions, false, 'full'))
          }
          attempts.push(buildAttempt([], true, 'none'))
          attempts.push(buildAttempt([], false, 'none'))

          let lastErr = null
          for (const { payload, opts } of attempts) {
            try {
              return await zapMsg.send(jid, payload, opts)
            } catch (err) {
              lastErr = err
            }
          }
          throw lastErr
        }

        if (typeof zapMsg?.send === 'function') {
          let payload = content

          if (typeof content === 'string') {
            payload = { type: 'text', text: content }
          } else if (content?.document != null) {
            const media = await resolveMedia(content.document)
            const fileName = content.fileName || 'file.bin'
            const mimetype = content.mimetype || 'application/octet-stream'
            payload = {
              type: 'document',
              media,
              fileName,
              mimetype,
              ...(content.caption != null ? { caption: content.caption } : {})
            }
            try {
              const res = await sendWithFallback(payload, undefined, false)
              return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
            } catch {
              const uploaded =
                typeof zapMsg.upload === 'function'
                  ? await zapMsg.upload(media, { type: 'document', mimetype, fileName })
                  : null
              const fallbackPayload = uploaded
                ? { documentMessage: { ...uploaded, fileName, mimetype, caption: content.caption || '' } }
                : { document: toBufferView(media), fileName, mimetype, caption: content.caption || '' }
              const res = await zapMsg.send(jid, fallbackPayload)
              return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
            }
          } else if (content?.audio != null) {
            const media = await resolveMedia(content.audio)
            const mimetype = content.mimetype || 'audio/mpeg'
            payload = {
              type: 'audio',
              media,
              mimetype,
              ...(content.ptt != null ? { ptt: Boolean(content.ptt) } : {}),
              ...(content.fileName ? { fileName: content.fileName } : {})
            }
            const res = await sendWithFallback(payload, undefined, false)
            return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
          } else if (content?.sticker != null) {
            const media = await resolveMedia(content.sticker)
            payload = { type: 'sticker', media, mimetype: content.mimetype || 'image/webp' }
            const res = await sendWithFallback(payload, initialQuote, false)
            return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
          } else if (content?.image != null) {
            const media = await resolveMedia(content.image)
            payload = {
              type: 'image',
              media,
              mimetype: content.mimetype || (await inferMimetype('image', media)),
              ...(content.caption != null ? { caption: content.caption } : {})
            }
          } else if (content?.video != null) {
            const media = await resolveMedia(content.video)
            payload = {
              type: 'video',
              media,
              mimetype: content.mimetype || (await inferMimetype('video', media)),
              ...(content.caption != null ? { caption: content.caption } : {})
            }
          } else if (content?.react != null) {
            payload = { type: 'reaction', emoji: content.react.text || '', target: content.react.key }
            const res = await zapMsg.send(jid, payload)
            return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
          } else if (content?.text != null) {
            payload = { type: 'text', text: String(content.text) }
          }

          const res = await sendWithFallback(payload, initialQuote, fallbackMentions.length > 0)
          return { key: { remoteJid: jid, id: res?.id, fromMe: true }, ...(res || {}) }
        }

        const safeOptions = {
          ...options,
          quoted: isMediaWithoutQuote ? undefined : quotedObj,
          ...(fallbackMentions.length
            ? { mentions: primaryMentions.length ? primaryMentions : fallbackMentions }
            : {})
        }
        return conn._client?.sendMessage?.(jid, content, safeOptions)
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    reply: {
      value(jid, text = '', quoted, options = {}) {
        const parsed = conn.parseMention(text)
        const optMentions = Array.isArray(options?.mentions) ? options.mentions : []
        const mentions = parsed.length || optMentions.length ? [...new Set([...optMentions, ...parsed])] : []
        return conn.sendMessage(jid, { text, mentions, ...options }, { quoted })
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    sendSticker: {
      async value(jid, buffer, quoted, options = {}) {
        const input = toBufferView(await resolveMedia(buffer))
        const { writeExifImg, writeExifVid } = await loadExif()
        const webp = options.isVideo
          ? await writeExifVid(input, options)
          : await writeExifImg(input, options)
        return conn.sendMessage(jid, { sticker: webp, mimetype: 'image/webp' }, { quoted })
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    getFile: {
      async value(input) {
        const data = toBufferView(await resolveMedia(input))
        const ft = (await fileTypeFromBuffer(data)) || { mime: 'application/octet-stream', ext: 'bin' }
        return { data, ...ft }
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    sendFile: {
      async value(jid, media, filename = '', caption = '', quoted, ptt = false, options = {}) {
        const { data, mime, ext } = await conn.getFile(media)
        const safeName = filename || `file.${ext || 'bin'}`
        const isZip = /\.zip$/i.test(safeName) || /zip/i.test(mime)

        if (/audio/.test(mime) || /\.mp3$/i.test(safeName)) {
          if (ptt) {
            const { toPTT } = await loadConverter()
            const conv = await toPTT(data, ext)
            return conn.sendMessage(jid, {
              audio: conv.data,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: true,
              ...options
            })
          }
          return conn.sendMessage(jid, {
            audio: data,
            mimetype: options.mimetype || 'audio/mpeg',
            fileName: safeName,
            ...options
          })
        }
        if (/video/.test(mime)) {
          return conn.sendMessage(jid, { video: data, mimetype: mime, caption, ...options }, { quoted })
        }
        if (/image/.test(mime) && !isZip) {
          return conn.sendMessage(jid, { image: data, mimetype: mime, caption, ...options }, { quoted })
        }
        return conn.sendMessage(jid, {
          document: data,
          fileName: safeName,
          mimetype: isZip ? 'application/zip' : mime || 'application/octet-stream',
          caption,
          ...options
        })
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    serializeM: {
      value(m) {
        return smsg(conn, m)
      },
      writable: true,
      enumerable: true,
      configurable: true
    },
    logger: {
      value: {
        ...(conn.logger || {}),
        info: (...a) => console.log(chalk.green('[INFO]'), util.format(...a)),
        warn: (...a) => console.log(chalk.yellow('[WARN]'), util.format(...a)),
        error: (...a) => console.log(chalk.red('[ERROR]'), util.format(...a))
      },
      writable: true,
      enumerable: true,
      configurable: true
    }
  })

  return conn
}

export function smsg(conn, m) {
  if (!m) return m
  const key = m.key || {}
  const chat = conn.decodeJid ? conn.decodeJid(key.remoteJid || m.chatJid || '') : key.remoteJid || ''
  const isGroup = chat.endsWith('@g.us')
  const botId = conn.user?.id || conn.user?.jid || conn._client?.getCredentials?.()?.meJid || ''
  const rawSender = key.fromMe
    ? botId
    : key.participantAlt || key.participant || m.participant || key.remoteJidAlt || chat
  const sender = conn.decodeJid ? conn.decodeJid(rawSender) : rawSender

  const msgObj = m.message || {}
  const keys = Object.keys(msgObj).filter(
    (k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage'
  )
  const mtype = keys[0] || Object.keys(msgObj)[0] || 'conversation'
  const content = msgObj[mtype]
  const text =
    typeof content === 'string'
      ? content
      : content?.text || content?.caption || msgObj.conversation || msgObj.extendedTextMessage?.text || ''

  const contextInfo =
    content?.contextInfo ||
    msgObj.extendedTextMessage?.contextInfo ||
    msgObj.imageMessage?.contextInfo ||
    msgObj.videoMessage?.contextInfo ||
    {}

  const quotedInfo = unwrapQuotedMessage(contextInfo.quotedMessage)

  const out = {
    id: key.id || '',
    key,
    chat,
    sender,
    isGroup,
    fromMe: Boolean(key.fromMe),
    pushName: m.pushName || 'User',
    message: msgObj,
    mtype,
    msg: content,
    text,
    body: text,
    mentionedJid: contextInfo.mentionedJid || [],
    raw: m,
    reply: (replyText, options = {}) => conn.reply(chat, replyText, m, options),
    react: (emoji) => conn.sendMessage(chat, { react: { text: emoji, key } }),
    download: (saveToFile = false) =>
      conn.downloadM({ message: msgObj, mtype, msg: content }, mtype, saveToFile)
  }

  if (quotedInfo) {
    const { qType, qContent, container } = quotedInfo
    const metaFields = extractMediaFields(qContent)
    const quotedKey = {
      remoteJid: conn.decodeJid ? conn.decodeJid(contextInfo.remoteJid || chat) : contextInfo.remoteJid || chat,
      id: contextInfo.stanzaId || '',
      participant: conn.decodeJid
        ? conn.decodeJid(contextInfo.participant || chat)
        : contextInfo.participant || chat
    }

    out.quoted = {
      ...metaFields,
      key: quotedKey,
      mtype: qType,
      msg: qContent,
      id: contextInfo.stanzaId || '',
      chat: quotedKey.remoteJid,
      sender: quotedKey.participant,
      text: typeof qContent === 'string' ? qContent : qContent?.text || qContent?.caption || '',
      download: async (saveToFile = false) => {
        let buf = await conn.downloadM(
          { key: quotedKey, message: container, container, mtype: qType, msg: qContent },
          qType,
          saveToFile
        )
        if (
          (!Buffer.isBuffer(buf) || !buf.length) &&
          contextInfo.stanzaId &&
          typeof conn.loadMessage === 'function'
        ) {
          const stored = await conn.loadMessage(contextInfo.stanzaId, quotedKey.remoteJid).catch(() => null)
          if (stored?.message) {
            const storedInfo = unwrapQuotedMessage(stored.message) || {
              qType,
              qContent: stored.message[qType] || stored.message,
              container: stored.message
            }
            buf = await conn.downloadM(
              {
                key: stored.key || quotedKey,
                message: storedInfo.container,
                container: storedInfo.container,
                mtype: storedInfo.qType,
                msg: storedInfo.qContent
              },
              storedInfo.qType,
              saveToFile
            )
          }
        }
        return buf
      }
    }
  } else {
    out.quoted = null
  }

  return out
}

export function serializeMessage(conn, m) {
  return smsg(conn, m)
}

export async function isGroupAdmin(conn, groupJid, userJid) {
  try {
    if (!groupJid || !userJid) return false
    const meta = await conn.groupMetadata(groupJid)
    const participants = meta?.participants || []
    const target = String(userJid).split('@')[0].split(':')[0]
    const found = participants.find((p) => {
      const ids = [p?.id, p?.jid, p?.lid, p?.phoneNumber]
        .filter(Boolean)
        .map((j) => String(j).split('@')[0].split(':')[0])
      return ids.includes(target)
    })
    if (!found) return false
    return (
      found.admin === 'admin' ||
      found.admin === 'superadmin' ||
      Boolean(found.isAdmin || found.isSuperAdmin)
    )
  } catch {
    return false
  }
}

export function protoType() {
  String.prototype.decodeJid = function decodeJid() {
    if (/:\d+@/gi.test(this)) {
      const decode = jidDecode(this) || {}
      return ((decode.user && decode.server && `${decode.user}@${decode.server}`) || this).trim()
    }
    return this.trim()
  }
}

export default {
  makeWALegacySocket: attach,
  proto,
  MessageType,
  DisconnectReason,
  Browsers,
  WAMessageStubType,
  S_WHATSAPP_NET,
  WA_DEFAULT_EPHEMERAL,
  areJidsSameUser,
  jidDecode,
  generateMessageID,
  resolveMedia,
  makeInMemoryStore,
  makeCacheableSignalKeyStore,
  attach,
  smsg,
  serializeMessage,
  isGroupAdmin,
  protoType,
  cleanupTempDir
}