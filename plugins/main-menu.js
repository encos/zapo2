import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import config from '../config.js'
import { resolvePnFromLid } from '../lib/database.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function resolveMenuImagePath() {
  const candidates = [
    path.resolve(process.cwd(), 'menu.jpg'),
    path.resolve(__dirname, '../menu.jpg')
  ]
  return candidates.find((p) => fs.existsSync(p)) || null
}

function formatUptime(seconds = 0) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0))
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return [d && `${d}h`, h && `${h}j`, m && `${m}m`, `${s}d`].filter(Boolean).join(' ')
}

function getWibClock() {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(new Date())
}

function extractCommandLabels(command) {
  if (!command) return []
  if (Array.isArray(command)) {
    return command.flatMap((c) => extractCommandLabels(c))
  }
  if (command instanceof RegExp) {
    const body = command.source.replace(/^\^|\$$/g, '')
    const first = body.split('|')[0] || ''
    return first ? [first.replace(/\\/g, '')] : []
  }
  const str = String(command).trim()
  if (!str) return []
  const rxMatch = str.match(/^\/(.+)\/[gimsuy]*$/)
  if (rxMatch) {
    const first = rxMatch[1].replace(/^\^|\$$/g, '').split('|')[0] || ''
    return first ? [first.replace(/\\/g, '')] : []
  }
  return [str]
}

function collectCommands(plugins = [], filterTag = '') {
  const grouped = new Map()

  for (const entry of plugins) {
    if (!entry) continue
    const meta =
      typeof entry === 'function'
        ? entry
        : entry.def && typeof entry.def === 'object'
          ? { ...entry.def, ...entry }
          : entry

    const rawTags = Array.isArray(meta.tags) && meta.tags.length ? meta.tags : ['general']
    const helps =
      Array.isArray(meta.help) && meta.help.length
        ? meta.help
        : extractCommandLabels(meta.command)

    for (const rawTag of rawTags) {
      const tag = String(rawTag || 'general').toLowerCase().trim()
      if (!tag) continue
      if (filterTag && tag !== filterTag) continue

      if (!grouped.has(tag)) grouped.set(tag, new Set())
      for (const h of helps) {
        if (h) grouped.get(tag).add(String(h).trim())
      }
    }
  }

  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))
}

let handler = async (m, { conn, args, plugins = [], usedPrefix, db, user, isOwner }) => {
  const activeConn = conn || this
  const prefix =
    usedPrefix || (Array.isArray(config.prefix) ? config.prefix[0] : config.prefix) || '.'
  const filterTag = String(args?.[0] || '').toLowerCase().trim()
  const entries = collectCommands(plugins, filterTag)

  const senderJid = String(m.sender || '')
  const mappedPn = senderJid.endsWith('@lid') ? resolvePnFromLid(senderJid) : null
  const displayId = mappedPn ? `${senderJid} (+${mappedPn.split('@')[0]})` : senderJid || '-'

  const header = [
    `*${config.botName || 'ZapoPluginBot'} - Menu*`,
    `• *User:* ${m.pushName || user?.name || 'User'}`,
    `• *ID:* \`${displayId}\``,
    `• *Role:* ${isOwner ? 'Owner' : user?.premium ? 'Premium' : 'User'}`,
    `• *Hit:* ${user?.hit || 0}`,
    `• *Prefix:* \`${prefix}\``,
    `• *Mode:* ${db?.settings?.self ? 'Self' : 'Public'}`,
    `• *Waktu:* ${getWibClock()} WIB`,
    `• *Uptime:* ${formatUptime(process.uptime())}`,
    `• *Platform:* ${os.platform()} (${os.arch()})`
  ].join('\n')

  let textBody = `${header}\n\nKategori *${filterTag}* tidak ditemukan.`
  if (entries.length) {
    const sections = entries.map(([tag, cmds]) => {
      const list = [...cmds].map((cmd) => `  ◦ ${prefix}${cmd}`).join('\n')
      return `┌─ *${tag.toUpperCase()}*\n${list}\n└────────`
    })
    const footer = `\nKetik *${prefix}menu owner* untuk melihat kategori tertentu.`
    textBody = `${header}\n\n${sections.join('\n\n')}${filterTag ? '' : footer}`
  }

  const imagePath = resolveMenuImagePath()
  const quotedObj = m?.raw || m

  if (imagePath && typeof activeConn?.sendMessage === 'function') {
    try {
      const imageBuffer = await fs.promises.readFile(imagePath)
      await activeConn.sendMessage(
        m.chat,
        {
          image: imageBuffer,
          mimetype: 'image/jpeg',
          caption: textBody
        },
        { quoted: quotedObj }
      )
      return
    } catch (err) {
      console.error('[MENU IMAGE ERROR]', err?.message || err)
    }
  }

  await m.reply(textBody)
}

handler.help = ['menu']
handler.tags = ['main']
handler.command = ['menu']

export default handler