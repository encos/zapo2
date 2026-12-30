import config from '../config.js'
import { writeExifImg, writeExifVid } from '../lib/exif.js'

const MAX_VIDEO_SECONDS = 15

function parsePackAuthor(text = '') {
  const [rawPack, rawAuthor] = String(text || '').split('|')
  return {
    packname: (rawPack || config.stickerPack?.packname || 'ZapoBot').trim(),
    author: (rawAuthor || config.stickerPack?.author || 'PluginWA').trim()
  }
}

function getMediaTarget(m) {
  if (m?.quoted) {
    const qType = String(m.quoted.mtype || '').toLowerCase()
    const isVid = qType === 'videomessage' || Boolean(m.quoted.seconds)
    const isImg = qType === 'imagemessage' || (!isVid && Boolean(m.quoted.jpegThumbnail))
    if (isImg || isVid || typeof m.quoted.download === 'function') {
      return {
        target: m.quoted,
        isVideo: isVid,
        seconds: Number(m.quoted.seconds || 0),
        isQuoted: true
      }
    }
  }

  const mtype = String(m?.mtype || '').toLowerCase()
  if (mtype === 'imagemessage' || mtype === 'videomessage') {
    return {
      target: m,
      isVideo: mtype === 'videomessage',
      seconds: Number(m.msg?.seconds || 0),
      isQuoted: false
    }
  }

  return null
}

let handler = async (m, { conn, text, usedPrefix }) => {
  const info = getMediaTarget(m)
  if (!info) {
    return m.reply(
      `Reply gambar atau video dengan perintah *${usedPrefix}s* (opsional: *${usedPrefix}s Pack|Author*).`
    )
  }

  if (info.isVideo && info.seconds > MAX_VIDEO_SECONDS) {
    return m.reply(`Durasi video maksimal *${MAX_VIDEO_SECONDS} detik*.`)
  }

  const { packname, author } = parsePackAuthor(text)

  try {
    await m.react?.('⏳')

    const downloadFn = info.isQuoted ? m.quoted?.download : m.download
    if (typeof downloadFn !== 'function') {
      throw new Error('Fungsi download tidak tersedia pada pesan.')
    }

    const buffer = await downloadFn()
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      const hasMeta = Boolean(info.target?.url || info.target?.directPath || info.target?.mediaKey)
      throw new Error(
        `Buffer kosong (type=${info.target?.mtype || 'unknown'}, meta=${hasMeta ? 'ada' : 'kosong'}).`
      )
    }

    const meta = { packname, author }
    const webpBuffer = info.isVideo
      ? await writeExifVid(buffer, meta)
      : await writeExifImg(buffer, meta)

    if (!Buffer.isBuffer(webpBuffer) || !webpBuffer.length) {
      throw new Error('Gagal mengonversi media ke WebP.')
    }

    const quotedObj = m.raw || m

    if (!info.isVideo && typeof conn?.sendSticker === 'function') {
      try {
        await conn.sendSticker(m.chat, webpBuffer, quotedObj, {
          packname,
          author,
          isVideo: false
        })
      } catch {
        await conn.sendMessage(
          m.chat,
          { sticker: webpBuffer, mimetype: 'image/webp' },
          { quoted: quotedObj }
        )
      }
    } else {
      await conn.sendMessage(
        m.chat,
        { sticker: webpBuffer, mimetype: 'image/webp' },
        { quoted: quotedObj }
      )
    }

    await m.react?.('✅')
  } catch (err) {
    await m.react?.('❌')
    await m.reply(`Gagal membuat stiker: ${err?.message || err}`)
  }
}

handler.help = ['sticker']
handler.tags = ['sticker']
handler.command = ['s', 'sticker']

export default handler