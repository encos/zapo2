import { exec } from 'child_process'
import { promisify } from 'util'

const execAsync = promisify(exec)

function extractCommandText(m, text) {
  const raw = String(text || m?.text || m?.body || '').trim()
  if (raw.startsWith('$')) {
    return raw.slice(1).trim()
  }
  return raw
}

let handler = async (m, { text, isOwner }) => {
  if (!isOwner) {
    return m.reply('Perintah ini khusus untuk owner bot.')
  }

  const cmd = extractCommandText(m, text)
  if (!cmd) {
    return m.reply('Masukkan perintah shell. Contoh: $ ls -la')
  }

  try {
    const { stdout, stderr } = await execAsync(cmd, {
      timeout: 60 * 1000,
      maxBuffer: 1024 * 1024 * 4
    })
    const output = (stdout || stderr || 'Selesai tanpa output.').trim()
    return m.reply(output.slice(0, 4000))
  } catch (err) {
    const output = (err?.stdout || err?.stderr || err?.message || 'Gagal menjalankan perintah.').trim()
    return m.reply(output.slice(0, 4000))
  }
}

handler.before = async function beforeExec(m, extra) {
  const body = String(m?.text || m?.body || '').trim()
  if (!/^\$\s*/.test(body)) return false

  if (!extra?.isOwner) {
    return true
  }

  const cmd = body.replace(/^\$\s*/, '').trim()
  await handler.call(this, m, { ...extra, text: cmd, command: '$', usedPrefix: '' })
  return true
}

handler.help = ['exec', '$ <command>']
handler.tags = ['owner']
handler.command = ['exec', '$']
handler.owner = true

export default handler