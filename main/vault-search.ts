/**
 * Word search over the index (OpenWaggle #622, decision 24): FTS5 ranks passages by BM25, a page's
 * title counting more than its text, and each page shows by its best passage. Every word of the
 * query must match first; when that finds too few pages, pages matching some of the words follow,
 * ranked below. Words match as prefixes, so "spreadsheet" finds "spreadsheets", and `日本語` finds
 * the run of characters the tokenizer keeps as one word (`日本語のメモ`). Meaning results, when
 * there are any (`vault-meaning.ts`), join by reciprocal rank fusion.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import type { ScopeFolders } from '../shared/layout.ts'

const TITLE_WEIGHT = 4
const TEXT_WEIGHT = 1
/** Passages fetched per page asked for, so pages with several matching passages still fill it. */
const PASSAGES_PER_PAGE = 8
const MIN_PASSAGES = 50
const LIKE_ESCAPE = '\\'
/** Reciprocal rank fusion's constant: a page ranked first in one search scores 1/61. */
const FUSION_K = 60

/** One page a search found: where it is, its best passage, and its score, higher first. */
export interface PageHit {
  readonly path: string
  readonly passageId: number
  readonly passage: string
  readonly score: number
}

export interface SearchInput {
  readonly query: string
  readonly folders: ScopeFolders
  readonly limit: number
  readonly accept: (pagePath: string) => boolean
}

interface HitRow {
  readonly id: number
  readonly path: string
  readonly text: string
  readonly rank: number
}

/** The words of a query, each a quoted FTS5 prefix term, so no operator gets through. */
export function queryTerms(query: string) {
  return (query.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => `"${word}"*`)
}

function likePrefix(folder: string) {
  const escaped = folder
    .toLowerCase()
    .replace(/[\\%_]/g, (character) => `${LIKE_ESCAPE}${character}`)
  return `${escaped}/%`
}

/** SQL that keeps passages of pages in the searched folders (by `path_key`), with its values. */
export function pathCondition(folders: ScopeFolders, column: string) {
  const inFolder = `(${column} = ? OR ${column} LIKE ? ESCAPE '${LIKE_ESCAPE}')`
  const conditions: string[] = []
  const params: string[] = []
  if (folders.within !== null) {
    conditions.push(
      folders.within.length === 0 ? '0' : `(${folders.within.map(() => inFolder).join(' OR ')})`,
    )
    for (const folder of folders.within) params.push(folder.toLowerCase(), likePrefix(folder))
  }
  for (const folder of folders.outside) {
    conditions.push(`NOT ${inFolder}`)
    params.push(folder.toLowerCase(), likePrefix(folder))
  }
  return { sql: conditions.length === 0 ? '1' : conditions.join(' AND '), params }
}

/** Whether a page's path lies in the searched folders, as `pathCondition` says in SQL. */
export function inFolders(folders: ScopeFolders, pagePath: string) {
  const key = pagePath.toLowerCase()
  const within = (folder: string) => {
    const lower = folder.toLowerCase()
    return key === lower || key.startsWith(`${lower}/`)
  }
  if (folders.within !== null && !folders.within.some(within)) return false
  return !folders.outside.some(within)
}

async function matchingPassages(
  db: ExtensionSqliteDatabase,
  match: string,
  folders: ScopeFolders,
  limit: number,
) {
  const condition = pathCondition(folders, 'p.path_key')
  return db.query<HitRow>(
    `SELECT p.id AS id, p.path AS path, p.text AS text,
       bm25(passages_fts, ${String(TITLE_WEIGHT)}, ${String(TEXT_WEIGHT)}) AS rank
     FROM passages_fts JOIN passages p ON p.id = passages_fts.rowid
     WHERE passages_fts MATCH ? AND ${condition.sql}
     ORDER BY rank LIMIT ?`,
    [match, ...condition.params, Math.max(MIN_PASSAGES, limit * PASSAGES_PER_PAGE)],
  )
}

/** Each page once, by its best passage, in rank order, among pages `accept` lets through. */
function bestPerPage(rows: readonly HitRow[], accept: (pagePath: string) => boolean) {
  const hits = new Map<string, PageHit>()
  for (const row of rows) {
    if (hits.has(row.path) || !accept(row.path)) continue
    hits.set(row.path, { path: row.path, passageId: row.id, passage: row.text, score: -row.rank })
  }
  return [...hits.values()]
}

/** Pages whose words match the query, best first, at most `limit`. */
export async function wordSearch(db: ExtensionSqliteDatabase, input: SearchInput) {
  const terms = queryTerms(input.query)
  if (terms.length === 0) return []
  const every = bestPerPage(
    await matchingPassages(db, terms.join(' AND '), input.folders, input.limit),
    input.accept,
  )
  if (every.length >= input.limit || terms.length === 1) return every.slice(0, input.limit)
  const found = new Set(every.map((hit) => hit.path))
  const some = bestPerPage(
    await matchingPassages(db, terms.join(' OR '), input.folders, input.limit),
    (pagePath) => !found.has(pagePath) && input.accept(pagePath),
  )
  return [...every, ...some].slice(0, input.limit)
}

/** Reciprocal rank fusion of word and meaning results; the word passage shows when there is one. */
export function fused(word: readonly PageHit[], meaning: readonly PageHit[], limit: number) {
  if (meaning.length === 0) return word.slice(0, limit)
  const scores = new Map<string, { hit: PageHit; score: number }>()
  for (const hits of [word, meaning]) {
    hits.forEach((hit, rank) => {
      const current = scores.get(hit.path)
      const score = (current?.score ?? 0) + 1 / (FUSION_K + rank + 1)
      scores.set(hit.path, { hit: current?.hit ?? hit, score })
    })
  }
  return [...scores.values()]
    .toSorted((left, right) => right.score - left.score)
    .slice(0, limit)
    .map(({ hit, score }) => ({ ...hit, score }))
}
