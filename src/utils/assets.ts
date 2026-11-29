import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Caminho de um arquivo de `src/assets`.
 * Funciona rodando o fonte (tsx: este arquivo fica em `src/utils`) e o build
 * (`node dist/cli/index.mjs`: tudo vira um arquivo so em `dist/cli`).
 * Antes cada comando usava `../../../assets`, que no build apontava para `<raiz>/assets`.
 */
export function resolveAssetPath(name: string): string {
  const candidates = [
    join(here, '..', 'assets', name), // fonte: src/utils -> src/assets
    join(here, '..', '..', 'src', 'assets', name), // build: dist/cli -> src/assets
    join(process.cwd(), 'src', 'assets', name) // ultimo recurso: raiz do repositorio
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!
}
