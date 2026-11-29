import { defineCommand, type CommandContext } from '@deadbyte/runtime'
import { resolveGroupAdminState } from '../../groups/group-admins.js'
import {
  GROUP_CONFIG_BOOLEAN_KEYS,
  GROUP_CONFIG_OPTIONAL_BOOLEAN_KEYS,
  GROUP_CONFIG_STRING_KEYS,
  type GroupConfig,
  type GroupConfigBooleanKey,
  type GroupConfigOptionalBooleanKey,
  type GroupConfigStringKey
} from '../../groups/group-config.types.js'
import type { GroupConfigService } from '../../groups/group-config.service.js'
import { groupMessages } from '../../messages/group.messages.js'
import { stickerSoundMessages } from '../../messages/sticker-sound.messages.js'
import type { UserPreferencesService } from '../../services/users/user-preferences.service.js'
import { matchesCommandAlias } from '../../utils/commands.js'
import type { WhatsappChatLike, WhatsappClientLike } from '../../whatsapp/whatsapp-adapter.js'

type GroupConfigCommandServices = {
  groupConfigs?: GroupConfigService
  userPreferences?: UserPreferencesService
  rawChat?: WhatsappChatLike
  whatsappClient?: WhatsappClientLike
}

type ToggleKey = GroupConfigBooleanKey | GroupConfigOptionalBooleanKey

const TOGGLE_KEYS: readonly ToggleKey[] = [...GROUP_CONFIG_BOOLEAN_KEYS, ...GROUP_CONFIG_OPTIONAL_BOOLEAN_KEYS]
const BOOLEAN_SET = new Set<string>(TOGGLE_KEYS)
const STRING_SET = new Set<string>(GROUP_CONFIG_STRING_KEYS)
const BOOLEAN_OPTIONS = TOGGLE_KEYS.join(', ')
const STRING_OPTIONS = [...GROUP_CONFIG_STRING_KEYS, ...GROUP_CONFIG_OPTIONAL_BOOLEAN_KEYS].join(', ')
const ON_VALUES = new Set(['on', 'sim', 'ligar', 'ligado', 'ativar', 'true', '1'])
const OFF_VALUES = new Set(['off', 'nao', 'não', 'desligar', 'desligado', 'desativar', 'false', '0'])

/** Apelidos das chaves do `!set`, `!on` e `!off` (mesmos do bloco #db da descricao). */
const CONFIG_KEY_ALIASES: Record<string, string> = {
  pack: 'pacote',
  package: 'pacote',
  author: 'autor',
  sound: 'som',
  audio: 'som',
  autosticker: 'sticker'
}

/** Normaliza a chave digitada: minusculas e apelidos (ex.: `pack` -> `pacote`). */
export function normalizeConfigKey(raw: string | undefined): string | undefined {
  const key = raw?.trim().toLowerCase()
  if (!key) return undefined
  return CONFIG_KEY_ALIASES[key] ?? key
}

/** Le "on"/"off" (e sinonimos) do `!set som off`. */
export function parseToggleValue(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return undefined
  if (ON_VALUES.has(normalized)) return true
  if (OFF_VALUES.has(normalized)) return false
  return undefined
}

/** Chaves que a pessoa configura no privado. */
const PRIVATE_KEYS = new Set(['som', 'autor', 'pacote'])

/**
 * Conversa privada nao tem descricao: `som`, `autor` e `pacote` valem para a pessoa
 * e ficam no UserPreferencesService. Devolve true quando a mensagem era do privado (tratada aqui).
 * `toggle` vem do !on/!off/!set som; `text` vem do !set autor/pacote.
 */
async function handlePrivateConfig(
  ctx: CommandContext,
  key: string | undefined,
  input: { toggle?: boolean; text?: string }
): Promise<boolean> {
  if (ctx.chat.isGroup) return false

  // `!set reset`: som, autor e pacote voltam ao padrao
  if (key === 'reset') {
    const preferences = servicesOf(ctx).userPreferences
    if (!preferences) {
      await ctx.reply(groupMessages.configUnavailable)
      return true
    }
    await preferences.set(ctx.sender.id, { som: undefined, autor: undefined, pacote: undefined })
    await ctx.reply(stickerSoundMessages.privateReset)
    return true
  }

  if (!key || !PRIVATE_KEYS.has(key)) {
    await ctx.reply(stickerSoundMessages.privateOptions)
    return true
  }
  const preferences = servicesOf(ctx).userPreferences
  if (!preferences) {
    await ctx.reply(groupMessages.configUnavailable)
    return true
  }

  if (key === 'som') {
    if (input.toggle === undefined) {
      await ctx.reply(stickerSoundMessages.soundValueInvalid)
      return true
    }
    await preferences.set(ctx.sender.id, { som: input.toggle })
    await ctx.reply(stickerSoundMessages.privateSoundUpdated(input.toggle))
    return true
  }

  // autor/pacote: texto vazio volta ao padrao
  const text = input.text?.trim() || undefined
  await preferences.set(ctx.sender.id, { [key]: text })
  await ctx.reply(stickerSoundMessages.privateMetadataUpdated(key, text))
  return true
}

function servicesOf(ctx: CommandContext): GroupConfigCommandServices {
  return ctx.services as GroupConfigCommandServices
}

async function requireGroupAdmin(ctx: CommandContext): Promise<{ ok: boolean; service?: GroupConfigService; chat?: WhatsappChatLike }> {
  const services = servicesOf(ctx)
  const client = services.whatsappClient
  const service = services.groupConfigs
  if (!client || !service) {
    await ctx.reply(groupMessages.configUnavailable)
    return { ok: false }
  }

  const admin = await resolveGroupAdminState(ctx, client, services.rawChat)
  if (!admin.isGroup) {
    await ctx.reply(groupMessages.groupOnly)
    return { ok: false }
  }
  if (!admin.isSenderAdmin) {
    return { ok: false }
  }
  if (!admin.isBotAdmin) {
    await ctx.reply(groupMessages.configBotAdminRequired)
    return { ok: false }
  }

  return { ok: true, service, chat: admin.chat ?? services.rawChat }
}

function splitArgs(ctx: CommandContext): string[] {
  return ctx.parsedCommand?.argsText.trim().split(/\s+/).filter(Boolean) ?? []
}

function formatGroupConfig(config: GroupConfig): string {
  // `som` (opcional) aparece nas opcoes de texto, com "padrao global" quando indefinido
  const enabled = GROUP_CONFIG_BOOLEAN_KEYS.filter((key) => config[key])
  const disabled = GROUP_CONFIG_BOOLEAN_KEYS.filter((key) => !config[key])
  const optionalOptions = GROUP_CONFIG_OPTIONAL_BOOLEAN_KEYS.map((key) => {
    const value = config[key]
    return `*${key}:* ${value === undefined ? '(padrão global)' : value ? 'ligado' : 'desligado'}`
  })
  const textOptions = [
    ...GROUP_CONFIG_STRING_KEYS.map((key) => `*${key}:* ${config[key] ?? '(padrão global)'}`),
    ...optionalOptions
  ].join('\n')

  return groupMessages.configSummary(
    enabled.length ? enabled.map((key) => `*${key}*`).join(', ') : '{nenhum|nadinha, emocionante}',
    disabled.map((key) => `*${key}*`).join(', '),
    textOptions
  )
}

async function updateConfig(ctx: CommandContext, mutate: (config: GroupConfig) => GroupConfig | undefined): Promise<void> {
  const access = await requireGroupAdmin(ctx)
  if (!access.ok || !access.service || !access.chat) return

  const current = await access.service.ensureLoaded(access.chat)
  const next = mutate({ ...current })
  if (!next) return

  await access.service.updateDescription(access.chat, next)
  await ctx.reply(groupMessages.configUpdated)
}

export const showGroupConfigCommand = defineCommand({
  id: 'group.config',
  group: 'group',
  name: 'Configuração do grupo',
  description: 'Lista as opções ativas da configuração visível na descrição do grupo.',
  aliases: ['config'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 1,
  supports: {
    private: false,
    groups: true,
    implicit: false
  },
  configFields: [],
  match(ctx) {
    return matchesCommandAlias(ctx, 'group.config', showGroupConfigCommand.aliases)
  },
  async run(ctx) {
    const services = servicesOf(ctx)
    const chat = services.rawChat
    if (!ctx.chat.isGroup || !chat || !services.groupConfigs) {
      await ctx.reply(groupMessages.groupOnly)
      return
    }

    const config = await services.groupConfigs.ensureLoaded(chat)
    await ctx.reply(formatGroupConfig(config))
  }
})

export const enableGroupConfigCommand = defineCommand({
  id: 'group.config-on',
  group: 'group',
  name: 'Ligar configuração do grupo',
  description: 'Liga uma opção booleana da configuração do grupo.',
  aliases: ['ativar', 'ligar', 'on'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 2,
  supports: {
    private: true,
    groups: true,
    implicit: false
  },
  configFields: [],
  match(ctx) {
    return matchesCommandAlias(ctx, 'group.config-on', enableGroupConfigCommand.aliases)
  },
  async run(ctx) {
    const key = normalizeConfigKey(splitArgs(ctx)[0]) as ToggleKey | undefined
    if (await handlePrivateConfig(ctx, key, { toggle: true })) return
    if (!key || !BOOLEAN_SET.has(key)) {
      await ctx.reply(groupMessages.booleanOptionInvalid(BOOLEAN_OPTIONS))
      return
    }

    await updateConfig(ctx, (config) => {
      config[key] = true
      return config
    })
  }
})

export const disableGroupConfigCommand = defineCommand({
  id: 'group.config-off',
  group: 'group',
  name: 'Desligar configuração do grupo',
  description: 'Desliga uma opção booleana da configuração do grupo.',
  aliases: ['desativar', 'desligar', 'off'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 3,
  supports: {
    private: true,
    groups: true,
    implicit: false
  },
  configFields: [],
  match(ctx) {
    return matchesCommandAlias(ctx, 'group.config-off', disableGroupConfigCommand.aliases)
  },
  async run(ctx) {
    const key = normalizeConfigKey(splitArgs(ctx)[0]) as ToggleKey | undefined
    if (await handlePrivateConfig(ctx, key, { toggle: false })) return
    if (!key || !BOOLEAN_SET.has(key)) {
      await ctx.reply(groupMessages.booleanOptionInvalid(BOOLEAN_OPTIONS))
      return
    }

    await updateConfig(ctx, (config) => {
      config[key] = false
      return config
    })
  }
})

export const setGroupConfigCommand = defineCommand({
  id: 'group.config-set',
  group: 'group',
  name: 'Definir configuração do grupo',
  description: 'Define uma opção textual da configuração do grupo.',
  aliases: ['definir', 'setar', 'set'],
  enabledByDefault: true,
  ownerOnlyByDefault: false,
  order: 4,
  supports: {
    private: true,
    groups: true,
    implicit: false
  },
  configFields: [],
  match(ctx) {
    return matchesCommandAlias(ctx, 'group.config-set', setGroupConfigCommand.aliases)
  },
  async run(ctx) {
    const [typedKey, ...valueParts] = splitArgs(ctx)
    const rawKey = normalizeConfigKey(typedKey)

    // `!set som off`: liga/desliga tambem pelo !set (no privado vale para a pessoa)
    if (rawKey && BOOLEAN_SET.has(rawKey)) {
      const value = parseToggleValue(valueParts[0])
      if (await handlePrivateConfig(ctx, rawKey, { toggle: value })) return
      if (value === undefined) {
        await ctx.reply(rawKey === 'som' ? stickerSoundMessages.soundValueInvalid : groupMessages.booleanOptionInvalid(BOOLEAN_OPTIONS))
        return
      }
      const toggleKey = rawKey as ToggleKey
      await updateConfig(ctx, (config) => {
        config[toggleKey] = value
        return config
      })
      return
    }
    if (await handlePrivateConfig(ctx, rawKey, { text: valueParts.join(' ') })) return

    const key = rawKey as GroupConfigStringKey | undefined
    if (!key || !STRING_SET.has(key)) {
      await ctx.reply(groupMessages.stringOptionInvalid(STRING_OPTIONS))
      return
    }

    await updateConfig(ctx, (config) => {
      config[key] = valueParts.join(' ')
      return config
    })
  }
})
