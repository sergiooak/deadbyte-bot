import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { CommandContext, ResolvedDeadByteConfig } from '@deadbyte/runtime'
import webpmux from 'node-webpmux'
import { join } from 'pathe'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { normalizeConfigKey, parseToggleValue, setGroupConfigCommand } from '../src/commands/groups/group-config.command.js'
import { gemidaoCommand, muteStickerCommand, nextGemidaoIndex, stickerAutofixCommand, stickerSoundCommand } from '../src/commands/stickers/sticker-sound.command.js'
import { applyGroupMetadata } from '../src/commands/stickers/create-sticker.command.js'
import { createStickerSoundHelpers } from '../src/context/sticker-sound-context.js'
import { UserPreferencesService } from '../src/services/users/user-preferences.service.js'
import { parseGroupConfigBlock, serializeGroupConfig } from '../src/groups/group-config.parser.js'
import { StickerAudioCacheService } from '../src/services/stickers/sticker-audio-cache.service.js'
import { getSoundSha256, readStickerExif, resolveKeepAudio, sha256Base64 } from '../src/services/stickers/sticker-sound.js'
import type { WhatsappClientLike, WhatsappMessageLike } from '../src/whatsapp/whatsapp-adapter.js'

const audioMedia = { buffer: Buffer.from('ogg-audio'), mimeType: 'audio/ogg; codecs=opus' }

async function webpWithExif(json: Record<string, unknown>): Promise<Buffer> {
  const webp = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#f00' } }).webp().toBuffer()
  const image = new webpmux.Image()
  await image.load(webp)
  const payload = Buffer.from(JSON.stringify(json), 'utf8')
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
  header.writeUInt32LE(payload.length, 14)
  image.exif = Buffer.concat([header, payload])
  return (await image.save(null)) as Buffer
}

function createContext(options: {
  body?: string
  type?: string
  explicit?: boolean
  command?: string
  isGroup?: boolean
  quotedType?: string
  services?: Record<string, unknown>
}): CommandContext {
  const isGroup = options.isGroup ?? false
  const chatId = isGroup ? '123@g.us' : 'user@c.us'
  return {
    message: { id: 'message-1', from: chatId, body: options.body ?? '', hasMedia: options.type !== 'chat', type: options.type ?? 'chat' },
    quotedMessage: options.quotedType ? { id: 'quoted-1', from: chatId, body: '', hasMedia: true, type: options.quotedType } : undefined,
    chat: { id: chatId, isGroup },
    sender: { id: 'user@c.us' },
    parsedCommand: options.explicit
      ? { explicit: true, prefix: '!', rawName: options.command ?? '', normalizedName: options.command ?? '', argsText: '', source: 'message' }
      : undefined,
    permissions: { isOwner: false, isGroup, senderId: 'user@c.us', chatId },
    config: { commands: { 'sticker.create': { config: {} } } } as unknown as CommandContext['config'],
    services: options.services ?? {},
    reply: vi.fn(),
    replyWithSticker: vi.fn(),
    react: vi.fn()
  } as unknown as CommandContext
}

describe('resolveKeepAudio', () => {
  it('uses the group choice in groups and the person choice in private', () => {
    expect(resolveKeepAudio({ isGroup: true, groupSom: false, userSom: true, globalKeepAudio: true })).toBe(false)
    expect(resolveKeepAudio({ isGroup: false, groupSom: true, userSom: false, globalKeepAudio: true })).toBe(false)
  })

  it('falls back to the global default when nothing was chosen', () => {
    expect(resolveKeepAudio({ isGroup: true, globalKeepAudio: true })).toBe(true)
    expect(resolveKeepAudio({ isGroup: false, globalKeepAudio: false })).toBe(false)
  })
})

describe('group config "som"', () => {
  it('stays undefined until the group chooses, then round-trips', () => {
    expect(parseGroupConfigBlock('#db sticker').som).toBeUndefined()
    expect(serializeGroupConfig(parseGroupConfigBlock('#db sticker'))).not.toContain('som')
    expect(parseGroupConfigBlock('#db -som').som).toBe(false)
    expect(serializeGroupConfig(parseGroupConfigBlock('#db som'))).toContain(' som')
    expect(serializeGroupConfig(parseGroupConfigBlock('#db -som'))).toContain('-som')
  })

  it('accepts pack, author and sound as key aliases', () => {
    expect(normalizeConfigKey('pack')).toBe('pacote')
    expect(normalizeConfigKey('Author')).toBe('autor')
    expect(normalizeConfigKey('sound')).toBe('som')
    expect(normalizeConfigKey('pacote')).toBe('pacote')
  })

  it('reads on/off values for !set som', () => {
    expect(parseToggleValue('off')).toBe(false)
    expect(parseToggleValue('ON')).toBe(true)
    expect(parseToggleValue('nao')).toBe(false)
    expect(parseToggleValue('talvez')).toBeUndefined()
  })
})

describe('sticker EXIF sound hash', () => {
  it('finds sound-sha256 written by the official sticker maker', async () => {
    const webp = await webpWithExif({ 'is-from-sticker-maker': 1, 'sound-sha256': 'abc=' })
    expect(getSoundSha256(await readStickerExif(webp))).toBe('abc=')
  })

  it('returns undefined for stickers without it', async () => {
    const webp = await webpWithExif({ 'sticker-pack-name': 'x' })
    expect(getSoundSha256(await readStickerExif(webp))).toBeUndefined()
  })
})

describe('StickerAudioCacheService', () => {
  it('saves by sha256 and keeps only the newest files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deadbyte-audio-cache-'))
    const cache = new StickerAudioCacheService(dir, 2)
    const key = await cache.save(Buffer.from('a'))
    expect(key).toBe(sha256Base64(Buffer.from('a')))
    expect(await cache.get(key)).toEqual(Buffer.from('a'))
    await cache.save(Buffer.from('b'))
    await cache.save(Buffer.from('c'))
    expect(readdirSync(dir)).toHaveLength(2)
  })
})

describe('createStickerSoundHelpers', () => {
  function helpers(target: WhatsappMessageLike, options: { keepAudio?: boolean; hasAudioStream?: boolean; sendMessage?: WhatsappClientLike['sendMessage'] } = {}) {
    const sendMessage = vi.fn(options.sendMessage ?? (async () => undefined))
    const sound = createStickerSoundHelpers({
      client: { sendMessage } as unknown as WhatsappClientLike,
      config: { commands: { 'sticker.create': { config: { keepAudio: options.keepAudio ?? true } } } } as unknown as ResolvedDeadByteConfig,
      services: { ffmpeg: { extractStickerAudio: vi.fn(async () => ((options.hasAudioStream ?? true) ? Buffer.from('ogg') : undefined)) } },
      chatId: 'user@c.us',
      isGroup: false,
      senderId: 'user@c.us',
      rawTargetMessage: target,
      resolveTargetMedia: async () => ({ buffer: Buffer.from('video'), mimeType: 'video/mp4' })
    })
    return { sound, sendMessage }
  }

  it('keeps the sound of a sticker that already has one', async () => {
    const target = { from: 'x', type: 'sticker', downloadStickerAudio: async () => ({ data: audioMedia.buffer.toString('base64'), mimetype: audioMedia.mimeType }) }
    const { sound, sendMessage } = helpers(target)
    await sound.replyWithSticker(Buffer.from('webp'))
    expect(sendMessage.mock.calls[0][2]).toHaveProperty('stickerAudio')
  })

  it('uses the video sound only when sound is on and the video has audio', async () => {
    const video = { from: 'x', type: 'video', hasMedia: true }
    const on = helpers(video)
    await on.sound.replyWithSticker(Buffer.from('webp'))
    await on.sound.replyWithSticker(Buffer.from('webp-crop'))
    expect(on.sendMessage.mock.calls[0][2]).toHaveProperty('stickerAudio')
    expect(on.sendMessage.mock.calls[1][2]).toHaveProperty('stickerAudio')

    const off = helpers(video, { keepAudio: false })
    await off.sound.replyWithSticker(Buffer.from('webp'))
    expect(off.sendMessage.mock.calls[0][2]).not.toHaveProperty('stickerAudio')

    const mute = helpers(video, { hasAudioStream: false })
    await mute.sound.replyWithSticker(Buffer.from('webp'))
    expect(mute.sendMessage.mock.calls[0][2]).not.toHaveProperty('stickerAudio')
  })

  it('sends the sticker muted and warns once when the account has no sound stickers', async () => {
    let calls = 0
    const { sound, sendMessage } = helpers({ from: 'x', type: 'chat' }, {
      sendMessage: async (_chat, _content, opts) => {
        calls++
        if (opts && 'stickerAudio' in opts) throw new Error('Sound stickers are not enabled for this account')
        return undefined
      }
    })
    await sound.replyWithStickerAudio(Buffer.from('webp'), audioMedia)
    await sound.replyWithStickerAudio(Buffer.from('webp'), audioMedia)
    const warnings = sendMessage.mock.calls.filter((call) => typeof call[1] === 'string')
    expect(warnings).toHaveLength(1)
    // 1o envio: tenta com som, manda muda, avisa. 2o envio: tenta com som, manda muda.
    expect(calls).toBe(5)
  })
})

describe('sticker sound commands', () => {
  it('adds sound automatically to an audio replying to a sticker in private', async () => {
    expect(await stickerSoundCommand.match(createContext({ type: 'ptt', quotedType: 'sticker' }))).toBe(true)
  })

  it('needs auto sticker on in groups, or the explicit !som', async () => {
    const groupConfigs = { get: () => ({ sticker: false }) }
    expect(await stickerSoundCommand.match(createContext({ type: 'ptt', quotedType: 'sticker', isGroup: true, services: { groupConfigs } }))).toBe(false)
    expect(await stickerSoundCommand.match(createContext({ body: '!som', explicit: true, command: 'som', isGroup: true, services: { groupConfigs } }))).toBe(true)
  })

  it('!som on a sticker asks for the audio', async () => {
    const rawMessage = { from: 'x', type: 'chat' }
    const rawTargetMessage = { from: 'x', type: 'sticker', id: { _serialized: 'sticker-1' } }
    const sendReplyable = vi.fn()
    await stickerSoundCommand.run(createContext({ body: '!som', explicit: true, command: 'som', services: { rawMessage, rawTargetMessage, sendReplyable } }))
    expect(sendReplyable).toHaveBeenCalledWith(expect.any(String), { type: 'sticker.sound', payload: { visualMessageId: 'sticker-1' } })
  })

  it('!mudo resends a sound sticker without the audio', async () => {
    const replyWithStickerAudio = vi.fn()
    await muteStickerCommand.run(createContext({
      body: '!mudo', explicit: true, command: 'mudo',
      services: {
        rawTargetMessage: { from: 'x', type: 'sticker' },
        resolveTargetStickerAudio: async () => audioMedia,
        resolveTargetMedia: async () => ({ buffer: Buffer.from('webp'), mimeType: 'image/webp' }),
        replyWithStickerAudio
      }
    }))
    expect(replyWithStickerAudio).toHaveBeenCalledWith(Buffer.from('webp'), null, 'image/webp')
  })

  it('alternates the gemidao versions per chat', () => {
    expect([nextGemidaoIndex('a'), nextGemidaoIndex('a'), nextGemidaoIndex('a'), nextGemidaoIndex('a')]).toEqual([0, 1, 2, 0])
    expect(nextGemidaoIndex('b')).toBe(0)
  })

  it('!gemidao alone sends only the audio', async () => {
    const rawMessage = { from: 'x', type: 'chat', hasMedia: false }
    const replyWithVoice = vi.fn()
    await gemidaoCommand.run(createContext({ body: '!gemidao', explicit: true, command: 'gemidao', services: { rawMessage, rawTargetMessage: rawMessage, replyWithVoice } }))
    expect(replyWithVoice).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'audio/ogg; codecs=opus' }))
  })
})

describe('pack and author per chat', () => {
  it('stores and clears private preferences', async () => {
    const prefs = new UserPreferencesService(join(mkdtempSync(join(tmpdir(), 'deadbyte-prefs-')), 'prefs.json'))
    await prefs.set('user@c.us', { autor: 'Sergio', som: false })
    expect(prefs.get('user@c.us')).toEqual({ autor: 'Sergio', som: false })
    await prefs.set('user@c.us', { autor: undefined })
    expect(prefs.get('user@c.us')).toEqual({ som: false })
  })

  it('!set reset in private clears sound, author and pack', async () => {
    const prefs = new UserPreferencesService(join(mkdtempSync(join(tmpdir(), 'deadbyte-prefs-')), 'prefs.json'))
    await prefs.set('user@c.us', { autor: 'Sergio', pacote: 'P', som: false })
    const ctx = createContext({ body: '!set reset', explicit: true, command: 'set', services: { userPreferences: prefs } })
    ;(ctx.parsedCommand as { argsText: string }).argsText = 'reset'
    await setGroupConfigCommand.run(ctx)
    expect(prefs.get('user@c.us')).toEqual({})
    expect(ctx.reply).toHaveBeenCalledTimes(1)
  })

  it('uses the person settings in private and the group settings in groups', () => {
    const base = { packName: 'DeadByte.com.br', packPublisher: 'bot de figurinhas' }
    const preferences = { get: () => ({ autor: 'Sergio', pacote: 'Meu pacote' }) } as unknown as UserPreferencesService
    const groupConfigs = { get: () => ({ autor: 'Grupo', pacote: undefined }) } as never
    expect(applyGroupMetadata(base, { isGroup: false, id: 'user@c.us' }, groupConfigs, { preferences, senderId: 'user@c.us' }))
      .toEqual({ packName: 'Meu pacote', packPublisher: 'Sergio' })
    expect(applyGroupMetadata(base, { isGroup: true, id: '123@g.us' }, groupConfigs, { preferences, senderId: 'user@c.us' }))
      .toEqual({ packName: 'DeadByte.com.br', packPublisher: 'Grupo' })
  })

  it('!mudo rewrites pack and author before resending', async () => {
    const replyWithStickerAudio = vi.fn()
    const reapplyMetadata = vi.fn(async () => Buffer.from('webp-with-default-exif'))
    await muteStickerCommand.run(createContext({
      body: '!mudo', explicit: true, command: 'mudo',
      services: {
        stickers: { reapplyMetadata },
        rawTargetMessage: { from: 'x', type: 'sticker' },
        resolveTargetStickerAudio: async () => audioMedia,
        resolveTargetMedia: async () => ({ buffer: Buffer.from('webp'), mimeType: 'image/webp' }),
        replyWithStickerAudio
      }
    }))
    expect(reapplyMetadata).toHaveBeenCalledWith(Buffer.from('webp'), expect.objectContaining({ packName: 'DeadByte.com.br' }))
    expect(replyWithStickerAudio).toHaveBeenCalledWith(Buffer.from('webp-with-default-exif'), null, 'image/webp')
  })
})

describe('sticker autofix', () => {
  async function run(cached: Buffer | undefined) {
    const webp = await webpWithExif({ 'is-from-sticker-maker': 1, 'sound-sha256': 'lost=' })
    const rawMessage = { from: 'x', type: 'sticker', hasMedia: true, hasStickerAudio: false, downloadMedia: async () => ({ data: webp.toString('base64'), mimetype: 'image/webp' }) }
    const replyWithStickerAudio = vi.fn()
    const ctx = createContext({ type: 'sticker', services: { rawMessage, replyWithStickerAudio, stickerAudioCache: { get: async () => cached } } })
    expect(await stickerAutofixCommand.match(ctx)).toBe(true)
    await stickerAutofixCommand.run(ctx)
    return { ctx, replyWithStickerAudio }
  }

  it('explains and resends the sticker when the lost sound is in the cache', async () => {
    const { ctx, replyWithStickerAudio } = await run(Buffer.from('cached-audio'))
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(replyWithStickerAudio).toHaveBeenCalledWith(expect.any(Buffer), expect.objectContaining({ buffer: Buffer.from('cached-audio') }))
  })

  it('does nothing when it cannot fix it', async () => {
    const { ctx, replyWithStickerAudio } = await run(undefined)
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(replyWithStickerAudio).not.toHaveBeenCalled()
  })

  it('ignores stickers that already have sound', async () => {
    const ctx = createContext({ type: 'sticker', services: { rawMessage: { from: 'x', type: 'sticker', hasStickerAudio: true } } })
    expect(await stickerAutofixCommand.match(ctx)).toBe(false)
  })
})
