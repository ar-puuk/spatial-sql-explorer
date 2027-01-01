// Statement allowlist (spec 002, FR-013; contracts/statement-policy.md).
// Fails closed: anything not explicitly allowed is refused with a reason the
// user can act on. This is one of two independent layers. The engine is also
// locked down (no file/network access outside the source directory, no
// extension loading, configuration locked; research §2), so a gap here still
// can't reach the file system, the network or the settings.
import { tokenize, type Token } from './scanner.js'
import { levenshtein } from './distance.js'

export type StatementClass =
  | { allowed: true; kind: 'query' }
  | { allowed: true; kind: 'utility' }
  | { allowed: true; kind: 'tempDdl'; action: 'create' | 'drop'; object: 'table' | 'view'; name: string }
  | { allowed: false; reason: string }

export const REFUSAL = {
  createNotTemp: 'Only temporary tables and views can be created; they live in this viewer only. Use CREATE TEMP TABLE …',
  protectedName: "`layer` is the opened file and can't be replaced or dropped.",
  modify: "Spatial Explorer doesn't modify data. Create a temp table from a query instead.",
  export: 'Queries here only read. To save a result as a file, use Export in the bottom panel.',
  extensions: "Extensions and other databases can't be used here.",
  explain: 'EXPLAIN works on queries here, like EXPLAIN SELECT …',
  unsupported: "This statement isn't supported in Spatial Explorer.",
} as const

/** A first word that isn't SQL at all: most often a typo, so say which word and suggest one. */
export function unknownKeywordReason(word: string): string {
  const w = word.toUpperCase()
  const near = SUGGESTIONS.find((k) => levenshtein(w, k) <= (k.length >= 4 ? 2 : 1))
  return near
    ? `"${word}" isn't a SQL statement keyword. Did you mean ${near}?`
    : `"${word}" isn't a SQL statement keyword. Queries start with SELECT, FROM or WITH.`
}

const QUERY_STARTS = new Set(['SELECT', 'FROM', 'VALUES', 'TABLE', 'PIVOT', 'UNPIVOT'])
const UTILITY_STARTS = new Set(['DESCRIBE', 'SHOW', 'SUMMARIZE'])
const EXPLAIN_OPTIONS = new Set(['ANALYZE', 'ANALYSE', 'VERBOSE', 'FORMAT'])
const MODIFY = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'ALTER', 'TRUNCATE'])
const EXPORT = new Set(['COPY', 'EXPORT'])
const EXTENSIONS = new Set(['INSTALL', 'LOAD', 'ATTACH', 'DETACH', 'USE', 'FORCE'])
/** Statements the engine knows but Spatial Explorer doesn't run. */
const KNOWN_UNSUPPORTED = new Set([
  'SET', 'RESET', 'PRAGMA', 'CALL', 'CHECKPOINT', 'VACUUM', 'ANALYZE', 'IMPORT', 'BEGIN', 'START', 'TRANSACTION',
  'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'COMMENT', 'UPDATE', 'GRANT', 'REVOKE',
])
/** What a typo'd first word is compared against, most common first. */
const SUGGESTIONS = ['SELECT', 'FROM', 'WITH', 'CREATE', 'DROP', 'DESCRIBE', 'SUMMARIZE', 'EXPLAIN', 'SHOW', 'VALUES', 'TABLE', 'PIVOT', 'UNPIVOT']
/** Top-level words that turn a WITH … into something other than a query. */
const WITH_WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'COPY', 'CREATE', 'DROP', 'ALTER'])

const refuse = (reason: string): StatementClass => ({ allowed: false, reason })

function isProtected(name: string, protectedNames: string[]): boolean {
  const n = name.toLowerCase()
  return n.startsWith('__se_') || protectedNames.some((p) => p.toLowerCase() === n)
}

/** Reads a possibly dotted object name (`a`, `"A b"`, `temp.main.x`), returning its last part. */
function readName(tokens: Token[], i: number): { name: string; next: number } | null {
  let name: string | null = null
  let j = i
  while (j < tokens.length && (tokens[j].type === 'word' || tokens[j].type === 'quoted')) {
    name = tokens[j].text
    j++
    if (tokens[j]?.type === 'punct' && tokens[j].text === '.') j++
    else break
  }
  return name === null ? null : { name, next: j }
}

/**
 * EXPLAIN ANALYZE runs the statement it explains, so that statement has to be
 * one that only reads. `rest` is what follows the word EXPLAIN.
 */
function classifyExplained(rest: Token[], protectedNames: string[]): StatementClass {
  const word = (i: number): string => (rest[i]?.type === 'word' ? rest[i].text.toUpperCase() : '')
  let i = 0
  // `EXPLAIN (ANALYZE, FORMAT json) …`: options, unlike the parenthesis that opens a query.
  if (rest[0]?.type === 'lparen' && EXPLAIN_OPTIONS.has(word(1))) {
    while (i < rest.length && rest[i].type !== 'rparen') i++
    i++
  } else while (EXPLAIN_OPTIONS.has(word(i))) i++
  const explained = classifyTokens(rest.slice(i), protectedNames)
  if (!explained.allowed) return explained
  return explained.kind === 'tempDdl' ? refuse(REFUSAL.explain) : { allowed: true, kind: 'utility' }
}

export function classifyStatement(text: string, protectedNames: string[]): StatementClass {
  return classifyTokens(tokenize(text), protectedNames)
}

function classifyTokens(tokens: Token[], protectedNames: string[]): StatementClass {
  const upper = (i: number): string => (tokens[i]?.type === 'word' ? tokens[i].text.toUpperCase() : '')

  // `(SELECT 1) UNION (SELECT 2)`: look past leading parentheses.
  let first = 0
  while (tokens[first]?.type === 'lparen') first++
  const head = upper(first)
  if (!head) return refuse(REFUSAL.unsupported)

  if (QUERY_STARTS.has(head)) return { allowed: true, kind: 'query' }
  if (UTILITY_STARTS.has(head)) return { allowed: true, kind: 'utility' }
  if (head === 'EXPLAIN') return classifyExplained(tokens.slice(first + 1), protectedNames)

  if (head === 'WITH') {
    let depth = 0
    for (let i = first + 1; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.type === 'lparen') depth++
      else if (t.type === 'rparen') depth--
      else if (depth === 0 && t.type === 'word') {
        const w = t.text.toUpperCase()
        if (WITH_WRITES.has(w)) return refuse(w === 'COPY' ? REFUSAL.export : REFUSAL.modify)
      }
    }
    return { allowed: true, kind: 'query' }
  }

  if (head === 'CREATE') {
    let i = first + 1
    if (upper(i) === 'OR' && upper(i + 1) === 'REPLACE') i += 2
    const temp = upper(i) === 'TEMP' || upper(i) === 'TEMPORARY'
    if (temp) i++
    const object = upper(i)
    if (object !== 'TABLE' && object !== 'VIEW') return refuse(REFUSAL.unsupported)
    i++
    if (upper(i) === 'IF' && upper(i + 1) === 'NOT' && upper(i + 2) === 'EXISTS') i += 3
    const named = readName(tokens, i)
    if (named && isProtected(named.name, protectedNames)) return refuse(REFUSAL.protectedName)
    if (!temp) return refuse(REFUSAL.createNotTemp)
    if (!named) return refuse(REFUSAL.unsupported)
    return { allowed: true, kind: 'tempDdl', action: 'create', object: object === 'TABLE' ? 'table' : 'view', name: named.name }
  }

  if (head === 'DROP') {
    let i = first + 1
    const object = upper(i)
    if (object !== 'TABLE' && object !== 'VIEW') return refuse(REFUSAL.unsupported)
    i++
    if (upper(i) === 'IF' && upper(i + 1) === 'EXISTS') i += 2
    const named = readName(tokens, i)
    if (!named) return refuse(REFUSAL.unsupported)
    if (isProtected(named.name, protectedNames)) return refuse(REFUSAL.protectedName)
    return { allowed: true, kind: 'tempDdl', action: 'drop', object: object === 'TABLE' ? 'table' : 'view', name: named.name }
  }

  if (MODIFY.has(head)) return refuse(REFUSAL.modify)
  if (EXPORT.has(head)) return refuse(REFUSAL.export)
  if (EXTENSIONS.has(head)) return refuse(REFUSAL.extensions)
  if (KNOWN_UNSUPPORTED.has(head)) return refuse(REFUSAL.unsupported)
  // Still refused (fail closed), but naming the word helps more than "not supported".
  return refuse(unknownKeywordReason(tokens[first].text))
}
