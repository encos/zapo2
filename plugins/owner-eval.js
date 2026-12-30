import util from 'util'

function extractCode(m, text) {
  const raw = String(text || m?.text || m?.body || '').trim()
  if (raw.startsWith('=>')) return raw.slice(2).trim()
  if (raw.startsWith('>')) return raw.slice(1).trim()
  return raw
}

async function runEval(m, { conn, text, db, chat, user, args, plugins, isOwner }) {
  if (!isOwner) {
    return m.reply('Perintah ini khusus untuk owner bot.')
  }

  const codeText = extractCode(m, text)
  if (!codeText) {
    return m.reply('Masukkan kode JS untuk di-eval. Contoh: => 1 + 1')
  }

  try {
    const trimmed = codeText.trim()
    const hasTopLevelAwait = /\bawait\b/.test(trimmed)
    const isStatement = /^(const|let|var|if|for|while|switch|try|class|function)\b/.test(trimmed)

    const evalExpr = hasTopLevelAwait || isStatement
      ? `(async () => {\n${trimmed}\n})()`
      : `(${trimmed})`

    // Variabel lokal di-scope agar bisa diakses langsung di eval (m, conn, db, dll.)
    let result = await eval(evalExpr)
    if (typeof result !== 'string') {
      result = util.inspect(result, { depth: 2 })
    }
    return m.reply(String(result || 'undefined').slice(0, 4000))
  } catch (err) {
    const errText = err?.stack || err?.message || String(err)
    return m.reply(`Error:\n${errText.slice(0, 4000)}`)
  }
}

let handler = async (m, extra) => runEval(m, extra)

handler.before = async function beforeEval(m, extra) {
  const body = String(m?.text || m?.body || '').trim()
  if (!/^(?:=>|>)\s*/.test(body)) return false

  if (!extra?.isOwner) {
    return true
  }

  const codeText = body.replace(/^(?:=>|>)\s*/, '').trim()
  await runEval(m, { ...extra, text: codeText, command: '=>', usedPrefix: '' })
  return true
}

handler.help = ['eval', '=> <code>']
handler.tags = ['owner']
handler.command = ['eval', '=>', '>']
handler.owner = true

export default handler