import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

function tmpPath(ext) {
  return path.join(os.tmpdir(), `zapo-conv-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`)
}

async function ffmpegConvert(buffer, args, ext) {
  const input = tmpPath(ext)
  const output = tmpPath(args.includes('libopus') ? 'opus' : 'mp4')
  await fs.promises.writeFile(input, buffer)
  try {
    await execFileAsync('ffmpeg', ['-y', '-i', input, ...args, output])
    const data = await fs.promises.readFile(output)
    return { data, filename: output }
  } finally {
    await fs.promises.rm(input, { force: true }).catch(() => {})
  }
}

export function toAudio(buffer, ext = 'mp3') {
  return ffmpegConvert(buffer, ['-vn', '-ac', '2', '-b:a', '128k', '-c:a', 'libopus'], ext)
}

export function toPTT(buffer, ext = 'mp3') {
  return ffmpegConvert(buffer, ['-vn', '-ac', '1', '-c:a', 'libopus', '-b:a', '48k'], ext)
}

export function toVideo(buffer, ext = 'mp4') {
  return ffmpegConvert(buffer, ['-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-c:a', 'aac'], ext)
}