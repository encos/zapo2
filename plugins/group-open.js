let handler = async (m, { conn }) => {
  await conn.groupSettingUpdate(m.chat, 'not_announcement')
  await m.reply('Grup berhasil dibuka. Semua anggota dapat mengirim pesan.')
}

handler.help = ['open']
handler.tags = ['group']
handler.command = ['open']
handler.group = true
handler.admin = true

export default handler