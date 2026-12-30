import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import config from '../config.js'

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message))
      resolve(stdout)
    })
  })
}

export async function bufferToWebp(inputBuffer, isVideo = false) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapo-sticker-'))
  const inputPath = path.join(tmpDir, isVideo ? 'input.mp4' : 'input.img')
  const outputPath = path.join(tmpDir, 'output.webp')

  fs.writeFileSync(inputPath, inputBuffer)

  const args = isVideo
    ? [
        '-y',
        '-i', inputPath,
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:-1:-1:color=0x00000000',
        '-vcodec', 'libwebp',
        '-loop', '0',
        '-preset', 'default',
        '-an',
        '-vsync', '0',
        outputPath
      ]
    : [
        '-y',
        '-i', inputPath,
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=0x00000000',
        '-vcodec', 'libwebp',
        outputPath
      ]

  try {
    await runFfmpeg(args)
    return fs.readFileSync(outputPath)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export async function sendSticker(conn, jid, buffer, isVideo = false, quoted = null) {
  const webp = await bufferToWebp(buffer, isVideo)
  return conn.sendMessage(
    jid,
    {
      sticker: webp,
      packname: config.stickerPack.packname,
      author: config.stickerPack.author
    },
    quoted ? { quoted } : {}
  )
}