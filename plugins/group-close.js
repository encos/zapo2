let handler = async (m, { conn }) => {
  await conn.groupSettingUpdate(m.chat, 'announcement')
  await m.reply('Grup berhasil ditutup. Hanya admin yang dapat mengirim pesan.')
}

handler.help = ['close']
handler.tags = ['group']
handler.command = ['close']
handler.group = true
handler.admin = true

export default handler