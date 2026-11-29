import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface Theme {
  id: string
  name: string
}

export interface WordPair {
  id: number
  theme: string
  civil: string
  undercover: string
}

// 词库不入库（见 .gitignore）：生产环境用 CELEST_WORDS_FILE 指向 /etc/celest-bot/words.json
const file = process.env.CELEST_WORDS_FILE
  || fileURLToPath(new URL('../../data/words.json', import.meta.url))
const data = JSON.parse(readFileSync(file, 'utf8')) as { themes: Theme[]; pairs: WordPair[] }

export const THEMES: readonly Theme[] = data.themes
export const WORD_PAIRS: readonly WordPair[] = data.pairs

export function themeName(id: string | null | undefined): string | null {
  if (!id) return null
  return THEMES.find((t) => t.id === id)?.name ?? null
}

export interface PickOptions {
  /** null / undefined = 随机主题 */
  theme?: string | null
  /** 上一局用过的词组 id，尽量避开 */
  avoid?: readonly number[]
  rng?: () => number
}

/** 按主题抽一组词；同主题里尽量避开最近用过的词组 */
export function pickPair(options: PickOptions = {}): WordPair {
  const { theme = null, avoid = [], rng = Math.random } = options
  const themed = theme ? WORD_PAIRS.filter((p) => p.theme === theme) : WORD_PAIRS
  const base = themed.length > 0 ? themed : WORD_PAIRS
  const fresh = base.filter((p) => !avoid.includes(p.id))
  const pool = fresh.length > 0 ? fresh : base
  const index = Math.min(pool.length - 1, Math.floor(rng() * pool.length))
  const pair = pool[index]
  if (!pair) throw new Error('词库为空')
  return pair
}

export function findPair(id: number): WordPair | undefined {
  return WORD_PAIRS.find((p) => p.id === id)
}
