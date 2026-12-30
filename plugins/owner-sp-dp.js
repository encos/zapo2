import fs from 'fs'
import path from 'path'
import vm from 'vm'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pluginsDir = path.resolve(__dirname)
const MAX_INLINE_CHARS = 3900

let _syntaxError = null
let _syntaxErrorChecked = false

async function getSyntaxErrorChecker() {
  if (_syntaxErrorChecked) return _syntaxError
  _syntaxErrorChecked = true
  try {
    const mod = await import('syntax-error')
    _syntaxError = mod.default || mod
  } catch {
    _syntaxError = null
  }
  return _syntaxError
}

async function checkEsmSyntax(code, fileName) {
  const checker = await getSyntaxErrorChecker()
  if (typeof checker === 'function') {
    const err = checker(code, fileName, {
      sourceType: 'module',
      allowAwaitOutsideFunction: true
    })
    if (err) {
      return {
        ok: false,
        message: String(err.message || err),
        line: err.line,
        column: err.column
      }
    }
  }

  if (typeof vm.SourceTextModule === 'function') {
    try {
      const mod = new vm.SourceTextModule(code, { identifier: fileName })
      if (typeof mod.link === 'function') {
        // Hanya validasi parse; tidak dieksekusi di sini
      }
    } catch (err) {
      return {
        ok: false,
        message: err?.message || String(err)
      }
    }
  }

  return { ok: true }
}

function resolvePluginFile(rawName = '') {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)?plugins\//i, '')

  if (!cleaned) return null

  const baseName = path.basename(cleaned)
  if (!/^[a-zA-Z0-9._-]+$/.test(baseName)) return null

  const fileName = baseName.endsWith('.js') ? baseName : `${baseName}.js`
  const fullPath = path.resolve(pluginsDir, fileName)

  if (!fullPath.startsWith(pluginsDir + path.sep)) return null
  return { fileName, fullPath }
}

function extractCodeFromMessage(m, text = '') {
  if (m?.quoted) {
    const qText =
      m.quoted.text ||
      m.quoted.caption ||
      m.quoted.conversation ||
      m.quoted.extendedTextMessage?.text ||
      ''
    if (String(qText).trim()) {
      return String(qText)
        .replace(/^```(?:js|javascript|esm)?\s*/i, '')
        .replace(/\s*```$/i, '')
    }
  }

  const trimmed = String(text || '').trim()
  if (!trimmed) return ''

  const fenceMatch = trimmed.match(/```(?:js|javascript|esm)?\s*([\s\S]*?)```/i)
  if (fenceMatch) return fenceMatch[1].trim()

  const firstSpace = trimmed.indexOf(' ')
  if (firstSpace !== -1) {
    const afterName = trimmed.slice(firstSpace + 1).trim()
    if (afterName.includes('\n') || afterName.startsWith('import ') || afterName.startsWith('let ')) {
      return afterName
    }
  }

  return ''
}

function formatSize(bytes = 0) {
  const b = Number(bytes) || 0
  if (b < 1024) return `${b} B`
  return `${(b / 1024).toFixed(1)} KB`
}

function readFlagsFromSource(source = '') {
  const flags = []
  if (/handler\.owner\s*=\s*true/i.test(source)) flags.push('owner')
  if (/handler\.group\s*=\s*true/i.test(source)) flags.push('group')
  if (/handler\.admin\s*=\s*true/i.test(source)) flags.push('admin')
  return flags.length ? ` [${flags.join(', ')}]` : ''
}

let handler = async (m, { conn, command, args, text, usedPrefix }) => {
  const cmd = String(command || '').toLowerCase()

  if (cmd === 'lp' || cmd === 'listplugin') {
    if (!fs.existsSync(pluginsDir)) {
      return m.reply('Folder `plugins/` belum ada.')
    }

    const entries = await fs.promises.readdir(pluginsDir, { withFileTypes: true })
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))

    if (!files.length) {
      return m.reply('Tidak ada file `.js` di folder `plugins/`.')
    }

    const rows = await Promise.all(
      files.map(async (fileName, idx) => {
        const fullPath = path.join(pluginsDir, fileName)
        const stat = await fs.promises.stat(fullPath).catch(() => null)
        const content = await fs.promises.readFile(fullPath, 'utf-8').catch(() => '')
        const flags = readFlagsFromSource(content)
        return `${idx + 1}. \`${fileName}\` (${formatSize(stat?.size)})${flags}`
      })
    )

    return m.reply(`*Daftar Plugin (${files.length} file)*\n\n${rows.join('\n')}`)
  }

  const targetArg = args[0] || ''
  const target = resolvePluginFile(targetArg)

  if (!target) {
    return m.reply(
      [
        '*Format salah.*',
        `• List: *${usedPrefix}lp*`,
        `• Ambil: *${usedPrefix}gp nama-plugin*`,
        `• Simpan: *${usedPrefix}sp nama-plugin* (reply kode / pakai code block)`,
        `• Hapus: *${usedPrefix}dp nama-plugin*`,
        `Contoh: *${usedPrefix}gp ping* atau *${usedPrefix}sp test-fitur*`
      ].join('\n')
    )
  }

  const { fileName, fullPath } = target

  if (cmd === 'gp' || cmd === 'getplugin') {
    if (!fs.existsSync(fullPath)) {
      return m.reply(`Plugin *${fileName}* tidak ditemukan di folder \`plugins/\`.`)
    }

    const content = await fs.promises.readFile(fullPath, 'utf-8')
    if (content.length <= MAX_INLINE_CHARS) {
      return m.reply(`*File:* \`plugins/${fileName}\`\n\`\`\`js\n${content}\n\`\`\``)
    }

    const buffer = Buffer.from(content, 'utf-8')
    if (typeof conn?.sendFile === 'function') {
      return conn.sendFile(
        m.chat,
        buffer,
        fileName,
        `Isi \`plugins/${fileName}\` (${formatSize(buffer.length)})`,
        m.raw || m
      )
    }

    if (typeof conn?.sendMessage === 'function') {
      return conn.sendMessage(
        m.chat,
        {
          document: buffer,
          fileName,
          mimetype: 'application/javascript',
          caption: `Isi \`plugins/${fileName}\` (${formatSize(buffer.length)})`
        },
        { quoted: m.raw || m }
      )
    }

    return m.reply(`File *${fileName}* terlalu panjang (${content.length} karakter) untuk dikirim sebagai teks.`)
  }

  if (cmd === 'sp' || cmd === 'saveplugin') {
    const code = extractCodeFromMessage(m, text)
    if (!code) {
      return m.reply(`Reply pesan berisi kode plugin atau sertakan kode setelah *${usedPrefix}${cmd} ${fileName}*.`)
    }

    const check = await checkEsmSyntax(code, fileName)
    if (!check.ok) {
      const loc = check.line ? ` (baris ${check.line}${check.column ? `:${check.column}` : ''})` : ''
      return m.reply(
        `Dibatalkan: syntax error pada *${fileName}*${loc}:\n\`\`\`\n${check.message.slice(0, 1500)}\n\`\`\``
      )
    }

    await fs.promises.mkdir(pluginsDir, { recursive: true })
    await fs.promises.writeFile(fullPath, code, 'utf-8')
    return m.reply(`Syntax valid. Plugin *${fileName}* berhasil disimpan ke \`plugins/${fileName}\`.`)
  }

  if (cmd === 'dp' || cmd === 'delplugin') {
    if (!fs.existsSync(fullPath)) {
      return m.reply(`Plugin *${fileName}* tidak ditemukan di folder \`plugins/\`.`)
    }

    await fs.promises.unlink(fullPath)
    return m.reply(`Plugin *${fileName}* berhasil dihapus dari \`plugins/\`.`)
  }
}

handler.help = ['lp', 'gp', 'sp', 'dp']
handler.tags = ['owner']
handler.command = ['lp','gp','sp','dp']
handler.owner = true

export default handler