import config from '../config.js'
import { writeExif } from '../lib/exif.js'

function parseWmText(text = '') {
  const [rawPack, rawAuthor] = String(text || '').split('|')
  const defaultPack = config.stickerPack?.packname || config.botName || 'ZapoBot'
  const defaultAuthor = config.stickerPack?.author || 'PluginWA'

  return {
    packname: (rawPack?.trim() || defaultPack).trim(),
    author: (rawAuthor !== undefined ? rawAuthor.trim() : defaultAuthor)
  }
}

function getStickerTarget(m) {
  const q = m?.quoted
  if (q) {
    const qType = String(q.mtype || '').toLowerCase()
    const isSticker =
      qType === 'stickermessage' ||
      Boolean(q.message?.stickerMessage || q.msg?.stickerMessage) ||
      String(q.mimetype || '').toLowerCase() === 'image/webp'
    if (isSticker && typeof q.download === 'function') {
      return { target: q, isQuoted: true }
    }
  }

  const mtype = String(m?.mtype || '').toLowerCase()
  if (mtype === 'stickermessage') {
    return { target: m, isQuoted: false }
  }

  return null
}

let handler = async (m, { conn, text = '', usedPrefix = '.', prefix = '.', command = 'wm' }) => {
  const activeConn = conn || this
  const activePrefix = usedPrefix || prefix || '.'
  const quotedObj = m?.raw || m

  const info = getStickerTarget(m)
  if (!info) {
    return m.reply(
      `Reply stiker dengan perintah:\n` +
        `• *${activePrefix}${command} Pack|Author*\n` +
        `• *${activePrefix}${command} PackBaru*`
    )
  }

  const { packname, author } = parseWmText(text)

  try {
    await m.react?.('⏳')

    const downloadFn = info.isQuoted ? m.quoted?.download : m.download
    if (typeof downloadFn !== 'function') {
      throw new Error('Fungsi download tidak tersedia pada pesan.')
    }

    const buffer = await downloadFn()
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error('Buffer stiker kosong atau gagal diunduh.')
    }

    const webpWithExif = await writeExif(buffer, { packname, author })
    if (!Buffer.isBuffer(webpWithExif) || !webpWithExif.length) {
      throw new Error('Gagal menulis metadata EXIF ke stiker.')
    }

    await activeConn.sendMessage(
      m.chat,
      {
        sticker: webpWithExif,
        mimetype: 'image/webp'
      },
      { quoted: quotedObj }
    )

    await m.react?.('✅')
  } catch (err) {
    await m.react?.('❌')
    await m.reply(`Gagal mengubah WM stiker: ${err?.message || err}`)
  }
}

handler.help = ['wm <pack|author>']
handler.tags = ['sticker']
handler.command = ['wm']

export default handler