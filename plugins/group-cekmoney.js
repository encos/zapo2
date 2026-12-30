import {
  DAILY_MONEY_LIMIT,
  getRemainingDailyMoney,
  getUserRecord,
  resolveLidForJid,
  resolvePnFromLid,
  saveDatabase
} from '../lib/database.js'

function stripDevice(jid = '') {
  return String(jid || '').replace(/:\d+@/, '@').trim()
}

function toMentionJid(jid = '') {
  const clean = stripDevice(jid)
  if (!clean) return ''
  if (clean.endsWith('@lid')) {
    return resolvePnFromLid(clean) || clean
  }
  return clean
}

function normalizeTargetJid(m, args = []) {
  const mentioned = Array.isArray(m?.mentionedJid) ? m.mentionedJid[0] : ''
  const quotedSender = m?.quoted?.sender || m?.quoted?.key?.participant || ''
  const rawArg = String(args[0] || '').replace(/\D/g, '')

  let candidate = mentioned || quotedSender || m?.sender || ''
  if (!mentioned && !quotedSender && rawArg.length >= 8) {
    candidate = `${rawArg}@s.whatsapp.net`
  }

  const clean = stripDevice(candidate)
  return resolveLidForJid(clean) || clean
}

let handler = async (m, { conn, db, args = [], usedPrefix = '.', command = 'cekmoney', isAdmin = false, isOwner = false }) => {
  const activeConn = conn || this
  const cmd = String(command || 'cekmoney').toLowerCase()

  if (cmd === 'cekmoney') {
    const targetJid = normalizeTargetJid(m, args)
    if (!targetJid) return m.reply('Target tidak ditemukan.')

    const user = getUserRecord(targetJid, db)
    const remaining = getRemainingDailyMoney(targetJid, db)
    const mentionJid = toMentionJid(targetJid)
    const number = stripDevice(mentionJid).split('@')[0]
    const label = user?.name || number

    const text =
      `*💰 CEK MONEY*\n\n` +
      `• *User:* ${label} (@${number})\n` +
      `• *Saldo Money:* ${user?.money ?? 0}\n` +
      `• *Diperoleh Hari Ini:* ${user?.moneyDaily?.earned ?? 0} / ${DAILY_MONEY_LIMIT}\n` +
      `• *Sisa Kuota Hari Ini:* ${remaining}`

    return activeConn.sendMessage(
      m.chat,
      { text, mentions: mentionJid ? [mentionJid] : [] },
      { quoted: m?.raw || m }
    )
  }

  if (cmd === 'resetmoney') {
    if (m.isGroup && !isAdmin && !isOwner) {
      return m.reply('Perintah ini khusus untuk admin grup.')
    }

    const sub = String(args[0] || '').toLowerCase()
    const targetDb = db || {}
    targetDb.users = targetDb.users && typeof targetDb.users === 'object' ? targetDb.users : {}

    if (sub === 'all' || sub === 'semua') {
      if (!isOwner) {
        return m.reply('Reset money semua user hanya bisa dilakukan oleh owner bot.')
      }

      let count = 0
      for (const key of Object.keys(targetDb.users)) {
        const rec = getUserRecord(key, targetDb)
        if (!rec) continue
        rec.money = 0
        rec.moneyDaily = { date: rec.moneyDaily.date, earned: 0 }
        count += 1
      }

      await saveDatabase(targetDb, { immediate: true }).catch(() => {})
      return m.reply(`✅ Money & kuota harian seluruh user (${count} akun) berhasil direset ke *0*.`)
    }

    const targetJid = normalizeTargetJid(m, args)
    if (!targetJid) {
      return m.reply(
        `Format: *${usedPrefix}resetmoney @user* (atau reply pesan user)\n` +
          `Owner: *${usedPrefix}resetmoney all*`
      )
    }

    const rec = getUserRecord(targetJid, targetDb)
    const prevMoney = rec?.money ?? 0
    rec.money = 0
    rec.moneyDaily = { date: rec.moneyDaily.date, earned: 0 }

    await saveDatabase(targetDb, { immediate: true }).catch(() => {})

    const mentionJid = toMentionJid(targetJid)
    const number = stripDevice(mentionJid).split('@')[0]
    return activeConn.sendMessage(
      m.chat,
      {
        text:
          `✅ Money milik *@${number}* berhasil direset.\n` +
          `• *Saldo Sebelumnya:* ${prevMoney}\n` +
          `• *Saldo Sekarang:* 0\n` +
          `• *Kuota Harian:* 0 / ${DAILY_MONEY_LIMIT}`,
        mentions: mentionJid ? [mentionJid] : []
      },
      { quoted: m?.raw || m }
    )
  }
}

handler.help = ['cekmoney', 'resetmoney']
handler.tags = ['group']
handler.command = /^(cekmoney|resetmoney)$/i

export default handler