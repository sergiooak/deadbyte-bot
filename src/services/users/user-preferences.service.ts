import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'pathe'

/** Preferencias de uma pessoa no privado. Indefinido segue o padrao global. */
export type UserPreferences = {
  som?: boolean
  autor?: string
  pacote?: string
}

type UserPreferencesFile = {
  users: Record<string, UserPreferences>
}

/**
 * Preferencias por pessoa, usadas no privado.
 * Grupos guardam `som`, `autor` e `pacote` na descricao; conversa privada nao tem descricao,
 * entao o `!set` no privado fica salvo aqui, ao lado da sessao.
 */
export class UserPreferencesService {
  private data: UserPreferencesFile

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8')) as UserPreferencesFile
      this.data.users ??= {}
    } catch {
      this.data = { users: {} }
    }
  }

  get(userId: string): UserPreferences {
    return this.data.users[userId] ?? {}
  }

  /** Atualiza as preferencias. Valor `undefined` volta ao padrao global. */
  async set(userId: string, patch: UserPreferences): Promise<UserPreferences> {
    const next: UserPreferences = { ...this.data.users[userId], ...patch }
    for (const key of Object.keys(next) as Array<keyof UserPreferences>) {
      if (next[key] === undefined || next[key] === '') delete next[key]
    }
    this.data.users[userId] = next
    await mkdir(dirname(this.file), { recursive: true })
    await writeFile(this.file, JSON.stringify(this.data, null, 2), 'utf8')
    return next
  }
}
