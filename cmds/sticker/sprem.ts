import { generateWAMessageFromContent, proto } from "baileys"

export default {
  command: ['sprem', 'stickerpremium', 'premiumsticker'],
  category: 'owner',
  isOwner: true,
  run: async ({ sock, m, args, usedPrefix, command }) => {
    if (!m.quoted)
      return m.reply(
        `⭐ *Sticker Premium*\n\nResponde a un sticker para convertirlo en premium.\n\n> Uso: \`${usedPrefix}${command}\``
      )

    try {
      const q = m.quoted
      const msg = q.message?.stickerMessage || q.msg || q.stickerMessage

      if (!msg?.mediaKey)
        return m.reply('✘ No se pudieron leer los datos del sticker.')

      const stickerMessage = proto.Message.StickerMessage.fromObject({
        url: msg.url,
        fileSha256: msg.fileSha256,
        fileEncSha256: msg.fileEncSha256,
        mediaKey: msg.mediaKey,
        mimetype: msg.mimetype || 'image/webp',
        height: msg.height,
        width: msg.width,
        directPath: msg.directPath,
        fileLength: msg.fileLength,
        mediaKeyTimestamp: msg.mediaKeyTimestamp,
        isAnimated: true,
        stickerSentTs: Date.now(),
        isAvatar: false,
        isAiSticker: true,
        premium: 1,
        isLottie: false,
        accessibilityLabel: msg.accessibilityLabel || '',
        contextInfo: {
          stanzaId: m.key?.id,
          participant: m.key?.participant || m.sender,
          remoteJid: m.chat
        }
      })

      const number = args[0]?.replace(/[^0-9]/g, '')
      const targetJid = number ? `${number}@s.whatsapp.net` : m.chat

      const waMsg = generateWAMessageFromContent(
        targetJid,
        { stickerMessage },
        { userJid: sock.user?.id, quoted: m }
      )

      await sock.relayMessage(targetJid, waMsg.message, {
        messageId: waMsg.key.id
      })

      await sock.sendMessage(m.chat, { react: { text: '✅', key: m.key } })
    } catch (error) {
      console.error(error)
      await m.reply(`${error.message}`)
    }
  }
}