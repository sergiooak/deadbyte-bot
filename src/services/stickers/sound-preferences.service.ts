import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'pathe'

type SoundPreferencesFile = {
  /** Preferencia de som por pessoa (id do WhatsApp). Indefinido segue o padrao global. */
  users: Record<string, { som?: boolean }>
}

/**
 * Preferencias de figurinha com som no privado.
 * Grupos guardam a opcao `som` na descricao; conversa privada nao tem descricao,
 * entao o `!set som off` no privado fica salvo aqui, ao lado da sessao.
 */
export class SoundPreferencesService {
  private data: SoundPreferencesFile

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8')) as SoundPreferencesFile
      this.data.users ??= {}
    } catch {
      this.data = { users: {} }
    }
  }

  getUserSound(userId: string): boolean | undefined {
    return this.data.users[userId]?.som
  }

  async setUserSound(userId: string, value: boolean): Promise<void> {
    this.data.users[userId] = { ...this.data.users[userId], som: value }
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(this.file, JSON.stringify(this.data, null, 2), 'utf8')
  }
}
