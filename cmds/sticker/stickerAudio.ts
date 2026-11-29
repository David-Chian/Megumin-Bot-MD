import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { proto, generateWAMessageContent, generateWAMessageFromContent, downloadMediaMessage } from 'baileys'

const SESSION_TTL = 5 * 60 * 1000
const SESSION_CAP = 10
const MAX_STICKER_BYTES = 900 * 1024
const SAMPLE_SECONDS = 2
const RUNGS = [
  { fps: 12, side: 512, quality: 50 },
  { fps: 10, side: 512, quality: 40 },
  { fps: 10, side: 448, quality: 35 },
  { fps: 10, side: 384, quality: 30 },
  { fps: 10, side: 320, quality: 25 },
  { fps: 10, side: 256, quality: 20 },
  { fps: 10, side: 192, quality: 15 },
  { fps: 10, side: 160, quality: 10 },
  { fps: 10, side: 128, quality: 10 }
]
const MEM = (globalThis.SAUDIO_MEM ??= new Map())

const AYUDA =
  '🔊 *STICKER AUDIO*\n\n' +
  '*Modo video (recomendado):*\n' +
  '• Responde a un video con el comando\n' +
  '• O envía un video con el comando como texto\n' +
  '• El sticker animado y el audio salen del mismo video\n\n' +
  '*Modo directo:*\n' +
  '• Responde a un audio y envía una imagen/sticker con el comando\n' +
  '• Responde a una imagen/sticker y envía un audio con el comando\n\n' +
  '*Modo 2 pasos:*\n' +
  '1) Envía o responde una imagen/sticker con el comando\n' +
  '2) Envía o responde un audio con el comando\n\n' +
  '*reset* → cancela la sesión guardada'

function getMime(msg) {
  return String(msg?.mimetype || msg?.msg?.mimetype || '')
}

function getKind(msg) {
  if (!msg) return null
  const mime = getMime(msg)
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('image/')) return 'visual'
  return null
}

async function extractMedia(msg) {
  const kind = getKind(msg)
  if (!kind) return null
  try {
    let buf
    if (typeof msg.download === 'function') buf = await msg.download()
    else buf = await downloadMediaMessage(msg.fakeObj ?? msg, 'buffer', {})
    if (!buf?.length) return null
    return { kind, buf }
  } catch {
    return null
  }
}

function getSession(sender) {
  const s = MEM.get(sender)
  if (!s) return null
  if (Date.now() - s.ts > SESSION_TTL) {
    MEM.delete(sender)
    return null
  }
  return s
}

function setSession(sender, data) {
  if (MEM.size >= SESSION_CAP) MEM.delete(MEM.keys().next().value)
  data.ts = Date.now()
  MEM.set(sender, data)
}

function varint(n) {
  let v = BigInt(n)
  const out = []
  while (v > 127n) {
    out.push(Number((v & 127n) | 128n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

function ld(field, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  return Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf])
}

function toBuf(val) {
  if (!val) return Buffer.alloc(0)
  if (Buffer.isBuffer(val)) return val
  if (val instanceof Uint8Array) return Buffer.from(val)
  return Buffer.from(String(val), 'base64')
}

function mediaDomainInfo(keyBuf) {
  return ld(74, Buffer.concat([Buffer.from([0x08, 0x01]), ld(2, keyBuf)]))
}

function runFFmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args)
    const out = []
    let err = ''
    p.stdout.on('data', d => out.push(d))
    p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => {
      if (code !== 0) return reject(new Error(err.slice(-400) || `ffmpeg exit ${code}`))
      resolve(Buffer.concat(out))
    })
    p.stdin.on('error', () => {})
    p.stdin.end(input)
  })
}

async function withTmpFile(buf, fn) {
  const file = path.join(os.tmpdir(), `saudio_${Date.now()}_${randomBytes(4).toString('hex')}.bin`)
  await fs.promises.writeFile(file, buf)
  try {
    return await fn(file)
  } finally {
    await fs.promises.unlink(file).catch(() => {})
  }
}

function isWebp(b) {
  return b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'
}

function isVideoBuf(b) {
  if (b.length < 12) return false
  if (b.toString('ascii', 4, 8) === 'ftyp') return true
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true
  return b.toString('ascii', 0, 3) === 'GIF'
}

async function toOpus(input) {
  if (input.subarray(0, 4).toString('ascii') === 'OggS') return input

  let wav
  try {
    wav = await withTmpFile(input, file => runFFmpeg([
      '-v', 'error',
      '-i', file,
      '-map', '0:a:0',
      '-vn', '-sn', '-dn',
      '-map_metadata', '-1',
      '-af', 'aresample=async=1:first_pts=0',
      '-ac', '1',
      '-ar', '48000',
      '-c:a', 'pcm_s16le',
      '-f', 'wav',
      'pipe:1'
    ]))
  } catch (e) {
    if (String(e.message).includes('matches no streams')) throw new Error('El video no tiene audio.')
    throw e
  }

  return runFFmpeg([
    '-v', 'error',
    '-i', 'pipe:0',
    '-map_metadata', '-1',
    '-c:a', 'libopus',
    '-b:a', '64k',
    '-ar', '48000',
    '-ac', '1',
    '-f', 'ogg',
    'pipe:1'
  ], wav)
}

function probeDuration(file) {
  return new Promise(resolve => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      file
    ])
    let out = ''
    p.stdout.on('data', d => { out += d })
    p.on('error', () => resolve(0))
    p.on('close', () => resolve(parseFloat(out) || 0))
  })
}

async function videoToWebp(input) {
  return withTmpFile(input, async file => {
    const out = `${file}.webp`

    const encode = async (rung, from, length) => {
      const args = ['-v', 'error', '-y']
      if (from > 0) args.push('-ss', String(from))
      args.push('-i', file)
      if (length) args.push('-t', String(length))
      args.push(
        '-vf', `fps=${rung.fps},scale=${rung.side}:${rung.side}:force_original_aspect_ratio=decrease,format=rgba,pad=${rung.side}:${rung.side}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        '-an',
        '-c:v', 'libwebp',
        '-loop', '0',
        '-q:v', String(rung.quality),
        '-compression_level', '4',
        '-f', 'webp',
        out
      )
      await runFFmpeg(args)
      return (await fs.promises.stat(out)).size
    }

    try {
      const duration = await probeDuration(file)
      let idx = 0

      if (duration > SAMPLE_SECONDS * 2) {
        const from = Math.max(0, duration / 2 - SAMPLE_SECONDS / 2)
        for (; idx < RUNGS.length - 1; idx++) {
          const size = await encode(RUNGS[idx], from, SAMPLE_SECONDS)
          if (size * (duration / SAMPLE_SECONDS) <= MAX_STICKER_BYTES * 0.9) break
        }
      }

      for (; idx < RUNGS.length; idx++) {
        const size = await encode(RUNGS[idx])
        if (size <= MAX_STICKER_BYTES) return await fs.promises.readFile(out)
      }

      throw new Error('El video es demasiado largo para comprimirlo en un sticker.')
    } finally {
      await fs.promises.unlink(out).catch(() => {})
    }
  })
}

async function toWebp(input) {
  if (isWebp(input)) return input
  if (isVideoBuf(input)) return videoToWebp(input)
  return runFFmpeg([
    '-v', 'error',
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    '-c:v', 'libwebp',
    '-f', 'webp',
    'pipe:1'
  ], input)
}

function firstFrameLength(b) {
  let offset = 12
  while (offset + 8 <= b.length) {
    const fourcc = b.toString('ascii', offset, offset + 4)
    const size = b.readUInt32LE(offset + 4)
    offset += 8 + size + (size % 2)
    if (fourcc === 'ANMF') return offset
  }
  return null
}

function parseWebp(b) {
  if (!isWebp(b)) throw new Error('WebP inválido')
  const c = b.toString('ascii', 12, 16)
  if (c === 'VP8 ') {
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, isAnimated: false }
  }
  if (c === 'VP8L') {
    return {
      width: 1 + (b[21] | ((b[22] & 0x3f) << 8)),
      height: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)),
      isAnimated: false
    }
  }
  if (c === 'VP8X') {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), isAnimated: (b[20] & 2) !== 0 }
  }
  throw new Error('Chunk WebP no soportado')
}

async function getMeta(sock, m) {
  const botId = sock.user.id.split(':')[0] + '@s.whatsapp.net'
  const botSettings = await getSettings(botId)
  const botname = botSettings?.namebot || ''
  const user = await getUser(m.sender)
  const name = user?.name || m.pushName || 'Usuario'
  const hasCustomMeta = !!user?.metadatos
  const pack = user?.metadatos || `♯𝐓꯭̱𝔥̱𝑒̱ . ㌦‥ꪱ꯭̱ꪆ꯭̱í̱α꯭̱ო꯭̱ꤩꤨօ꯭̱ղ꯭̱꤬ძ ̱  ──͟͞🄱̱ǿ̱𝔱…ꤩꤨ‧💎`
  const author = hasCustomMeta
    ? (user.metadatos2 || '')
    : `Socket:\n↳@${botname}\n👹Usuario:\n↳@${name}`
  return { pack, author }
}

function riffChunk(fourcc, data) {
  const head = Buffer.alloc(8)
  head.write(fourcc, 0, 4, 'ascii')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

function buildExif(pack, author) {
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': randomBytes(16).toString('hex'),
    'sticker-pack-name': pack,
    'sticker-pack-publisher': author,
    emojis: []
  }), 'utf-8')
  const exif = Buffer.concat([
    Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]),
    json
  ])
  exif.writeUInt32LE(json.length, 14)
  return exif
}

function addExif(webp, pack, author) {
  const { width, height } = parseWebp(webp)
  const chunks = []
  let offset = 12
  while (offset + 8 <= webp.length) {
    const fourcc = webp.toString('ascii', offset, offset + 4)
    const size = webp.readUInt32LE(offset + 4)
    chunks.push({ fourcc, data: webp.subarray(offset + 8, offset + 8 + size) })
    offset += 8 + size + (size % 2)
  }

  const vp8x = chunks.find(c => c.fourcc === 'VP8X')
  const rest = chunks.filter(c => c.fourcc !== 'VP8X' && c.fourcc !== 'EXIF')

  let header
  if (vp8x) {
    header = Buffer.from(vp8x.data)
    header[0] |= 0x08
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x08 | (rest.some(c => c.fourcc === 'VP8L' || c.fourcc === 'ALPH') ? 0x10 : 0)
    header.writeUIntLE(width - 1, 4, 3)
    header.writeUIntLE(height - 1, 7, 3)
  }

  const body = Buffer.concat([
    Buffer.from('WEBP', 'ascii'),
    riffChunk('VP8X', header),
    ...rest.map(c => riffChunk(c.fourcc, c.data)),
    riffChunk('EXIF', buildExif(pack, author))
  ])

  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 4, 'ascii')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}

async function react(sock, m, text) {
  await sock.sendMessage(m.chat, { react: { text, key: m.key } }).catch(() => {})
}

async function crearStickerAudio(sock, m, audioBuf, visualBuf) {
  await react(sock, m, '⏳')

  try {
    const { pack, author } = await getMeta(sock, m)
    const [opusBuf, rawSticker] = await Promise.all([toOpus(audioBuf), toWebp(visualBuf)])
    const stickerBuf = addExif(rawSticker, pack, author)
    const webp = parseWebp(stickerBuf)

    const [audioContent, stickerContent] = await Promise.all([
      generateWAMessageContent(
        { audio: opusBuf, mimetype: 'audio/ogg; codecs=opus', ptt: false },
        { upload: sock.waUploadToServer }
      ),
      generateWAMessageContent(
        { sticker: stickerBuf },
        { upload: sock.waUploadToServer }
      )
    ])

    const a = audioContent.audioMessage
    const s = stickerContent.stickerMessage
    const aKey = toBuf(a.mediaKey)
    const sKey = toBuf(s.mediaKey)

    const audioBytes = Buffer.concat([
      Buffer.from(proto.Message.AudioMessage.encode({
        url: a.url,
        mimetype: 'audio/ogg; codecs=opus',
        fileSha256: toBuf(a.fileSha256),
        fileEncSha256: toBuf(a.fileEncSha256),
        fileLength: a.fileLength ?? opusBuf.length,
        mediaKey: aKey,
        directPath: a.directPath,
        mediaKeyTimestamp: a.mediaKeyTimestamp || Math.floor(Date.now() / 1000)
      }).finish()),
      ld(17, mediaDomainInfo(aKey))
    ])

    const stickerBase = Buffer.concat([
      Buffer.from(proto.Message.StickerMessage.encode({
        url: s.url,
        fileSha256: toBuf(s.fileSha256),
        fileEncSha256: toBuf(s.fileEncSha256),
        mediaKey: sKey,
        mimetype: 'image/webp',
        height: webp.height,
        width: webp.width,
        directPath: s.directPath,
        fileLength: s.fileLength ?? stickerBuf.length,
        mediaKeyTimestamp: s.mediaKeyTimestamp || Math.floor(Date.now() / 1000),
        firstFrameLength: webp.isAnimated ? firstFrameLength(stickerBuf) || undefined : undefined,
        isAnimated: webp.isAnimated,
        stickerSentTs: Date.now()
      }).finish()),
      ld(17, Buffer.concat([mediaDomainInfo(sKey), ld(82, varint(13001))]))
    ])

    const futureProofBody = ld(1, ld(26, Buffer.concat([stickerBase, ld(26, audioBytes)])))
    const rawField134 = ld(134, futureProofBody)
    const secret = randomBytes(32)
    const secretHex = secret.toString('hex')

    const generated = generateWAMessageFromContent(m.chat, {
      extendedTextMessage: { text: ' ' },
      messageContextInfo: { messageSecret: secret }
    }, { userJid: sock.user.id })

    const originalEncode = proto.Message.encode
    proto.Message.encode = function (msg, w) {
      const msgSecret = msg?.messageContextInfo?.messageSecret
      if (msgSecret && toBuf(msgSecret).toString('hex') === secretHex) {
        const out = originalEncode.call(this, { messageContextInfo: msg.messageContextInfo }, w)
        if (out && typeof out.uint32 === 'function') {
          out.uint32((134 << 3) | 2).bytes(futureProofBody)
          return out
        }
        if (out instanceof Uint8Array) return Buffer.concat([Buffer.from(out), rawField134])
        return out
      }
      return originalEncode.call(this, msg, w)
    }

    try {
      await sock.relayMessage(m.chat, generated.message, {
        messageId: generated.key.id,
        additionalAttributes: { type: 'text' }
      })
    } finally {
      proto.Message.encode = originalEncode
    }

    await react(sock, m, '✅')
  } catch (e) {
    await react(sock, m, '❎')
    return m.reply(`✘ Error al crear el Sticker Audio:\n${String(e.message || e).slice(0, 300)}`)
  }
}

export default {
  command: ['saudio', 'sa', 'stickeraudio'],
  category: 'sticker',
  run: async ({ sock, m, text }) => {
    const raw = (text || '').trim().toLowerCase()
    if (/^(reset|del|delete|cancel|cancelar|borrar)$/.test(raw)) {
      MEM.delete(m.sender)
      return m.reply('🗑️ Sesión de Sticker Audio eliminada.')
    }

    const [qMedia, mMedia] = await Promise.all([
      extractMedia(m.quoted),
      extractMedia(m)
    ])

    let audioBuf = null
    let visualBuf = null
    let videoBuf = null

    for (const item of [qMedia, mMedia]) {
      if (!item) continue
      if (item.kind === 'audio' && !audioBuf) audioBuf = item.buf
      if (item.kind === 'visual' && !visualBuf) visualBuf = item.buf
      if (item.kind === 'video' && !videoBuf) videoBuf = item.buf
    }

    if (videoBuf) {
      MEM.delete(m.sender)
      return crearStickerAudio(sock, m, audioBuf || videoBuf, visualBuf || videoBuf)
    }

    const saved = getSession(m.sender) || { audioBuf: null, visualBuf: null }
    if (audioBuf) saved.audioBuf = audioBuf
    if (visualBuf) saved.visualBuf = visualBuf

    if (saved.audioBuf && saved.visualBuf) {
      MEM.delete(m.sender)
      return crearStickerAudio(sock, m, saved.audioBuf, saved.visualBuf)
    }

    if (saved.audioBuf || saved.visualBuf) {
      setSession(m.sender, saved)
      return m.reply(saved.audioBuf
        ? '✅ Audio guardado. Ahora envía o responde una *imagen o sticker* con el comando.\n⏳ La sesión dura 5 minutos.'
        : '✅ Imagen/sticker guardado. Ahora envía o responde un *audio/nota de voz* con el comando.\n⏳ La sesión dura 5 minutos.')
    }

    return m.reply(AYUDA)
  }
}