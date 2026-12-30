import { isGroupAdmin } from '../lib/simple.js'
import { resolveLidForJid, resolvePnFromLid } from '../lib/database.js'

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function normalizeUserKey(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  return resolveLidForJid(clean) || clean
}

function getBotIdSet(conn) {
  const raw = [
    conn?.user?.id,
    conn?.user?.jid,
    conn?.user?.lid,
    conn?._client?.getCredentials?.()?.meJid,
    conn?._client?.getCredentials?.()?.meLid
  ]
  const set = new Set()
  for (const jid of raw) {
    const clean = stripDevice(jid)
    if (!clean) continue
    set.add(clean)
    const norm = normalizeUserKey(clean)
    if (norm) set.add(norm)
    const pn = resolvePnFromLid(clean)
    if (pn) set.add(stripDevice(pn))
  }
  return set
}

function getParticipantIds(p) {
  if (!p) return []
  if (typeof p === 'string') {
    const clean = stripDevice(p)
    return clean ? [clean, normalizeUserKey(clean)].filter(Boolean) : []
  }
  const ids = [p.id, p.jid, p.lid, p.phoneNumber].map(stripDevice).filter(Boolean)
  const expanded = new Set(ids)
  for (const id of ids) {
    const norm = normalizeUserKey(id)
    if (norm) expanded.add(norm)
    const pn = resolvePnFromLid(id)
    if (pn) expanded.add(stripDevice(pn))
  }
  return [...expanded]
}

function pickMentionTarget(p) {
  if (typeof p === 'string') {
    const clean = stripDevice(p)
    const pn = clean.endsWith('@lid') ? resolvePnFromLid(clean) : null
    const target = pn && stripDevice(pn).endsWith('@s.whatsapp.net') ? stripDevice(pn) : clean
    return { target, raw: clean }
  }

  const pnField = stripDevice(p?.phoneNumber || p?.jid || '')
  const lidField = stripDevice(p?.lid || '')
  const idField = stripDevice(p?.id || '')

  const mappedPn =
    (pnField.endsWith('@s.whatsapp.net') && pnField) ||
    (lidField.endsWith('@lid') ? stripDevice(resolvePnFromLid(lidField) || '') : '') ||
    (idField.endsWith('@lid') ? stripDevice(resolvePnFromLid(idField) || '') : '')

  const raw = lidField || idField || pnField
  const target = mappedPn || idField || lidField || pnField
  return { target, raw }
}

async function getGroupMetadataSafe(conn, chatId) {
  if (!conn?.groupMetadata || !chatId) return { subject: 'Grup', participants: [] }
  try {
    const meta = await conn.groupMetadata(chatId)
    return {
      subject: meta?.subject || 'Grup',
      participants: Array.isArray(meta?.participants) ? meta.participants : []
    }
  } catch {
    return { subject: 'Grup', participants: [] }
  }
}

function collectMentionTargets(participants, conn, { includeBot = false } = {}) {
  const botIds = includeBot ? new Set() : getBotIdSet(conn)
  const seen = new Set()
  const targets = []

  for (const p of participants || []) {
    const pIds = getParticipantIds(p)
    if (!pIds.length) continue
    if (!includeBot && pIds.some((id) => botIds.has(id))) continue

    const { target, raw } = pickMentionTarget(p)
    const dedupKey = target || raw
    if (!dedupKey || seen.has(dedupKey)) continue
    seen.add(dedupKey)
    targets.push({ target: dedupKey, raw: raw || dedupKey })
  }

  return targets
}

async function sendMentionedText(conn, chatId, text, entries, quoted) {
  const primaryMentions = [
    ...new Set((entries || []).map((e) => stripDevice(e?.target || e)).filter(Boolean))
  ]
  const fallbackMentions = [
    ...new Set(
      (entries || [])
        .flatMap((e) => [stripDevice(e?.target || e), stripDevice(e?.raw || e)])
        .filter(Boolean)
    )
  ]

  try {
    return await conn.sendMessage(
      chatId,
      {
        text,
        mentions: primaryMentions,
        mentionedJid: primaryMentions
      },
      {
        ...(quoted ? { quoted } : {}),
        mentions: primaryMentions
      }
    )
  } catch {
    return conn.sendMessage(
      chatId,
      {
        text,
        mentions: fallbackMentions,
        mentionedJid: fallbackMentions
      },
      {
        ...(quoted ? { quoted } : {}),
        mentions: fallbackMentions
      }
    )
  }
}

let handler = async (m, { conn, args, text, usedPrefix, command, participants, isAdmin, isOwner }) => {
  const hasAdmin = Boolean(isOwner || isAdmin || (m.isGroup && (await isGroupAdmin(conn, m.chat, m.sender))))
  if (!hasAdmin) {
    return m.reply('❌ Perintah ini hanya dapat digunakan oleh *Admin Grup*!')
  }

  const meta = await getGroupMetadataSafe(conn, m.chat)
  const groupParticipants = Array.isArray(participants) && participants.length ? participants : meta.participants
  if (!groupParticipants.length) {
    return m.reply('⚠️ Gagal mengambil daftar member grup.')
  }

  const includeBot = args.includes('--all') || args.includes('-a')
  const pesan = (text || '')
    .replace(/(^|\s)(--all|-a)(?=\s|$)/g, ' ')
    .trim() || 'Panggilan untuk semua member grup'

  const entries = collectMentionTargets(groupParticipants, conn, { includeBot })
  if (!entries.length) {
    return m.reply('⚠️ Tidak ada member yang bisa di-tag.')
  }

  const list = entries
    .map((entry, i) => `║ ${i + 1}. @${stripDevice(entry.target).split('@')[0]}`)
    .join('\n')

  const caption = `*📣 TAG ALL MEMBER*

*Group:* ${meta.subject}
*Pesan:* ${pesan}

╔══「 *Daftar Member* 」
║ Total: ${entries.length} member
${list}
╚════════════`

  return sendMentionedText(conn, m.chat, caption, entries, m.raw || m)
}

handler.help = ['tagall [pesan]']
handler.tags = ['group']
handler.command = ['tagall']
handler.group = true

export default handler