import os from 'os'
import config from '../config.js'

function formatDuration(seconds = 0) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0))
  const days = Math.floor(sec / 86400)
  const hours = Math.floor((sec % 86400) / 3600)
  const minutes = Math.floor((sec % 3600) / 60)
  const remSec = sec % 60

  const parts = []
  if (days) parts.push(`${days}h`)
  if (hours) parts.push(`${hours}j`)
  if (minutes) parts.push(`${minutes}m`)
  parts.push(`${remSec}d`)
  return parts.join(' ')
}

function formatBytes(bytes = 0) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = Number(bytes) || 0
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`
}

let handler = async (m, { conn, usedPrefix }) => {
  const start = Date.now()
  await m.react?.('⚡')

  const msgTsSeconds = Number(m.raw?.messageTimestamp?.low || m.raw?.messageTimestamp || 0)
  const speedMs = msgTsSeconds
    ? Math.max(0, Math.floor(Date.now() - msgTsSeconds * 1000))
    : Date.now() - start

  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedMem = totalMem - freeMem
  const procMem = process.memoryUsage().rss
  const cpus = os.cpus() || []
  const loadAvg = os.loadavg ? os.loadavg() : [0, 0, 0]

  const lines = [
    `*${config.botName || 'ZapoPluginBot'} - Ping*`,
    '',
    `• *Respon:* ${Date.now() - start} ms`,
    `• *Latensi Pesan:* ${speedMs} ms`,
    `• *Platform:* ${os.platform()} (${os.arch()})`,
    `• *Hostname:* ${os.hostname()}`,
    `• *CPU:* ${cpus[0]?.model?.trim() || 'Unknown'} (${cpus.length} core)`,
    `• *Load Avg:* ${loadAvg.map((n) => n.toFixed(2)).join(', ')}`,
    `• *RAM OS:* ${formatBytes(usedMem)} / ${formatBytes(totalMem)} (free ${formatBytes(freeMem)})`,
    `• *RAM Bot (RSS):* ${formatBytes(procMem)}`,
    `• *Uptime OS:* ${formatDuration(os.uptime())}`,
    `• *Uptime Bot:* ${formatDuration(process.uptime())}`,
    `• *Command:* ${usedPrefix}ping`
  ]

  await m.reply(lines.join('\n'))
}

handler.help = ['ping']
handler.tags = ['info']
handler.command = ['ping']

export default handler