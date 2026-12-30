import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

function tmpPath(ext) {
  return path.join(
    os.tmpdir(),
    `zapo-exif-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`
  )
}

export async function imageToWebp(media) {
  const inFile = tmpPath('img')
  const outFile = tmpPath('webp')
  await fs.promises.writeFile(inFile, media)
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i', inFile,
      '-vf', 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      '-c:v', 'libwebp',
      '-loop', '0',
      '-preset', 'picture',
      '-q:v', '80',
      '-an',
      '-vsync', '0',
      outFile
    ])
    return await fs.promises.readFile(outFile)
  } finally {
    await fs.promises.rm(inFile, { force: true }).catch(() => {})
    await fs.promises.rm(outFile, { force: true }).catch(() => {})
  }
}

export async function videoToWebp(media) {
  const inFile = tmpPath('mp4')
  const outFile = tmpPath('webp')
  await fs.promises.writeFile(inFile, media)
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i', inFile,
      '-t', '8',
      '-vf', 'fps=12,scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
      '-c:v', 'libwebp',
      '-loop', '0',
      '-preset', 'default',
      '-compression_level', '4',
      '-q:v', '60',
      '-an',
      '-vsync', '0',
      outFile
    ], { timeout: 90000, maxBuffer: 10 * 1024 * 1024 })
    return await fs.promises.readFile(outFile)
  } finally {
    await fs.promises.rm(inFile, { force: true }).catch(() => {})
    await fs.promises.rm(outFile, { force: true }).catch(() => {})
  }
}

export async function writeExifImg(media, metadata = {}) {
  const webp = await imageToWebp(media)
  return writeExifBuffer(webp, metadata)
}

export async function writeExifVid(media, metadata = {}) {
  const webp = await videoToWebp(media)
  return writeExifBuffer(webp, metadata)
}

export async function writeExif(media, metadata = {}) {
  const rawBuffer = Buffer.isBuffer(media)
    ? media
    : Buffer.isBuffer(media?.data)
      ? media.data
      : Buffer.from(media || [])

  if (!rawBuffer.length) {
    throw new Error('Media WebP kosong untuk writeExif.')
  }

  return writeExifBuffer(rawBuffer, metadata)
}

async function writeExifBuffer(webpBuffer, metadata = {}) {
  const tmpIn = tmpPath('webp')
  const tmpOut = tmpPath('webp')
  const tmpExif = tmpPath('exif')
  await fs.promises.writeFile(tmpIn, webpBuffer)
  try {
    const json = JSON.stringify({
      'sticker-pack-id': metadata.packId || 'zapo-bot',
      'sticker-pack-name': metadata.packname || metadata.packName || 'ZapoBot',
      'sticker-pack-publisher': metadata.author || 'PluginWA',
      emojis: metadata.categories || metadata.emojis || ['🤖']
    })
    const exifAttr = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ])
    const jsonBuff = Buffer.from(json, 'utf-8')
    const exif = Buffer.concat([exifAttr, jsonBuff])
    exif.writeUIntLE(jsonBuff.length, 14, 4)

    await fs.promises.writeFile(tmpExif, exif)
    await execFileAsync('webpmux', ['-set', 'exif', tmpExif, tmpIn, '-o', tmpOut]).catch(async () => {
      await fs.promises.copyFile(tmpIn, tmpOut)
    })
    return await fs.promises.readFile(tmpOut)
  } finally {
    await fs.promises.rm(tmpIn, { force: true }).catch(() => {})
    await fs.promises.rm(tmpOut, { force: true }).catch(() => {})
    await fs.promises.rm(tmpExif, { force: true }).catch(() => {})
  }
}