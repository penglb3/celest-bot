import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface WordPair {
  id: number
  civil: string
  undercover: string
}

const file = fileURLToPath(new URL('../../data/words.json', import.meta.url))

export const WORD_PAIRS: readonly WordPair[] = JSON.parse(readFileSync(file, 'utf8')) as WordPair[]

/** 随机抽一组词；avoid 里放上一局用过的词组 id，尽量不连续重复 */
export function pickPair(avoid: readonly number[] = [], rng: () => number = Math.random): WordPair {
  const pool = WORD_PAIRS.filter((p) => !avoid.includes(p.id))
  const list = pool.length > 0 ? pool : WORD_PAIRS
  const index = Math.min(list.length - 1, Math.floor(rng() * list.length))
  const pair = list[index]
  if (!pair) throw new Error('词库为空')
  return pair
}

export function findPair(id: number): WordPair | undefined {
  return WORD_PAIRS.find((p) => p.id === id)
}
