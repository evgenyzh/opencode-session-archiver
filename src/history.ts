import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { SQLInputValue } from "node:sqlite"
import { changesSummary, summaryProblem } from "./compaction.js"

export type SqlValue = string | number | null

export type SqlStatement = {
  all(...params: SqlValue[]): Array<Record<string, SqlValue>>
}

export type SqliteDatabase = {
  query(sql: string): SqlStatement
  run(sql: string, ...params: SqlValue[]): unknown
  exec(sql: string): void
  close(): void
}

export type PurgeStrategy = "keep-tail" | "embedded-recent" | "summary-only"

export type HistoryPurge = {
  sessionID: string
  compactionID: string
  /** On a failed refresh only V2 rows with a proven message boundary may be pruned. */
  prefixOnly: boolean
  /** Messages with seq below this value are summarized history and can be deleted. */
  boundarySeq: number
  /** The first message that must survive: the keepID tail start or the compaction itself. */
  keepStartID: string
  strategy: PurgeStrategy
  messages: number
  messageBytes: number
  parts: number
  partBytes: number
  /** Messages kept between keepID and the compaction. Zero unless strategy is keep-tail. */
  tailMessages: number
  tailBytes: number
  /** Recent transcript embedded inside pre-2.1 compaction messages. */
  embeddedRecentBytes: number
  events: number
  eventBytes: number
  eventBoundarySeq: number | null
  legacyMessages: number
  legacyMessageBytes: number
  legacyParts: number
  legacyPartBytes: number
  bytes: number
}

export type HistoryInspection = {
  sessionID: string
  totalMessages: number
  totalBytes: number
  compactionID?: string
  boundaryProblem?: string
  strategy?: PurgeStrategy
  /** True when no user-visible content follows the latest completed summary. */
  current: boolean
  needsCompaction: boolean
  deletableMessages: number
  deletableBytes: number
  tailMessages: number
  tailBytes: number
  embeddedRecentBytes: number
  clean: boolean
}

export function resolveDatabasePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  const dataDir =
    env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
      ? join(env.XDG_DATA_HOME, "opencode")
      : join(home, ".local", "share", "opencode")
  const configured = env.OPENCODE_DB
  if (configured === ":memory:") return undefined
  if (configured) return isAbsolute(configured) ? configured : join(dataDir, configured)
  return join(dataDir, "opencode.db")
}

export type DatabaseOpenResult =
  | { readonly ok: true; readonly database: SqliteDatabase }
  | { readonly ok: false; readonly reason: string }

type BunSqliteModule = {
  Database: new (filename: string) => SqliteDatabase
}

function fromNodeDatabase(database: import("node:sqlite").DatabaseSync): SqliteDatabase {
  return {
    query: (sql) => ({
      all: (...params: SqlValue[]) =>
        database.prepare(sql).all(...(params as SQLInputValue[])) as Array<Record<string, SqlValue>>,
    }),
    run: (sql, ...params) => database.prepare(sql).run(...(params as SQLInputValue[])),
    exec: (sql) => database.exec(sql),
    close: () => database.close(),
  }
}

function configure(database: SqliteDatabase): SqliteDatabase {
  database.exec("PRAGMA busy_timeout = 5000")
  database.exec("PRAGMA foreign_keys = ON")
  return database
}

export async function openLocalDatabase(path: string): Promise<DatabaseOpenResult> {
  if (!existsSync(path)) return { ok: false, reason: `database file not found at ${path}` }

  const failures: string[] = []
  const runtime = globalThis as { Bun?: unknown }
  if (typeof runtime.Bun !== "undefined") {
    try {
      const specifier = "bun:sqlite"
      const module = (await import(specifier)) as BunSqliteModule
      // Bun 1.4.x rejects `{ create: false }` with "bad parameter or other API misuse".
      // The existsSync check above already guarantees the file is present, so the default
      // create behaviour is safe and opens the existing database read-write.
      return { ok: true, database: configure(new module.Database(path)) }
    } catch (error) {
      failures.push(`bun:sqlite: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  try {
    const specifier = "node:sqlite"
    const module = (await import(specifier)) as typeof import("node:sqlite")
    return { ok: true, database: configure(fromNodeDatabase(new module.DatabaseSync(path))) }
  } catch (error) {
    failures.push(`node:sqlite: ${error instanceof Error ? error.message : String(error)}`)
  }

  return { ok: false, reason: failures.join("; ") }
}

function row<T extends Record<string, SqlValue>>(database: SqliteDatabase, sql: string, params: SqlValue[]): T | undefined {
  return database.query(sql).all(...params)[0] as T | undefined
}

function hasTable(database: SqliteDatabase, name: string): boolean {
  return (
    database.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(name).length > 0
  )
}

type ParsedCompaction = {
  status?: string
  keepID?: unknown
  recentChars: number
  problem?: string
}

function parseCompaction(data: string): ParsedCompaction {
  try {
    const parsed = JSON.parse(data) as {
      status?: unknown
      summary?: unknown
      native?: { messages?: unknown }
      providerContext?: unknown
      recent?: unknown
      metadata?: { keepID?: unknown; recent?: unknown }
    }
    const recent =
      typeof parsed.recent === "string"
        ? parsed.recent
        : typeof parsed.metadata?.recent === "string"
          ? parsed.metadata.recent
          : undefined
    return {
      status: typeof parsed.status === "string" ? parsed.status : undefined,
      keepID: parsed.metadata?.keepID,
      recentChars: recent?.length ?? 0,
      problem: summaryProblem(parsed),
    }
  } catch {
    return { recentChars: 0 }
  }
}

type StoredCompaction = {
  id: string
  seq: number
  data: string
  parsed: ParsedCompaction
}

function latestCompletedCompaction(database: SqliteDatabase, sessionID: string): StoredCompaction | undefined {
  const rows = database
    .query("SELECT id, seq, data FROM session_message WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC")
    .all(sessionID) as Array<{ id: string; seq: number; data: string }>
  for (const entry of rows) {
    const parsed = parseCompaction(String(entry.data))
    if (parsed.status === "completed") return { ...entry, data: String(entry.data), parsed }
  }
  return undefined
}

type Boundary = {
  compactionSeq: number
  boundarySeq: number
  keepStartID: string
  strategy: PurgeStrategy
  embeddedRecentBytes: number
  problem?: string
}

function resolveBoundary(
  database: SqliteDatabase,
  sessionID: string,
  compaction: StoredCompaction,
): Boundary {
  let boundarySeq = compaction.seq
  let keepStartID = compaction.id
  let strategy: PurgeStrategy = "summary-only"
  let problem = compaction.parsed.problem

  if (typeof compaction.parsed.keepID === "string") {
    const keep = row<{ seq: SqlValue }>(
      database,
      "SELECT seq FROM session_message WHERE session_id = ? AND id = ?",
      [sessionID, compaction.parsed.keepID],
    )?.seq
    if (typeof keep === "number" && keep < compaction.seq) {
      boundarySeq = keep
      keepStartID = compaction.parsed.keepID
      strategy = "keep-tail"
    } else {
      problem = "Cannot verify the compaction keepID"
    }
  } else if (compaction.parsed.keepID !== undefined) {
    problem = "Invalid compaction keepID"
  }

  if (strategy !== "keep-tail" && compaction.parsed.recentChars > 0) {
    strategy = "embedded-recent"
  }

  return {
    compactionSeq: compaction.seq,
    boundarySeq,
    keepStartID,
    strategy,
    embeddedRecentBytes: compaction.parsed.recentChars,
    problem,
  }
}

function countMessages(
  database: SqliteDatabase,
  sessionID: string,
  boundarySeq: number,
  compactionID: string,
): { messages: number; bytes: number } {
  const result = row<{ messages: SqlValue; bytes: SqlValue }>(
    database,
    "SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM session_message WHERE session_id = ? AND seq < ? AND id != ?",
    [sessionID, boundarySeq, compactionID],
  )
  return {
    messages: typeof result?.messages === "number" ? result.messages : 0,
    bytes: typeof result?.bytes === "number" ? result.bytes : 0,
  }
}

function countTail(
  database: SqliteDatabase,
  sessionID: string,
  boundarySeq: number,
  compactionSeq: number,
): { messages: number; bytes: number } {
  const result = row<{ messages: SqlValue; bytes: SqlValue }>(
    database,
    "SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM session_message WHERE session_id = ? AND seq >= ? AND seq < ?",
    [sessionID, boundarySeq, compactionSeq],
  )
  return {
    messages: typeof result?.messages === "number" ? result.messages : 0,
    bytes: typeof result?.bytes === "number" ? result.bytes : 0,
  }
}

function countParts(
  database: SqliteDatabase,
  sessionID: string,
  boundarySeq: number,
  compactionID: string,
): { parts: number; bytes: number } {
  if (!hasTable(database, "session_part")) return { parts: 0, bytes: 0 }
  const result = row<{ parts: SqlValue; bytes: SqlValue }>(
    database,
    `SELECT COUNT(*) AS parts, COALESCE(SUM(LENGTH(sp.data)), 0) AS bytes
       FROM session_part sp
       JOIN session_message sm ON sm.id = sp.message_id
      WHERE sp.session_id = ? AND sm.seq < ? AND sm.id != ?`,
    [sessionID, boundarySeq, compactionID],
  )
  return {
    parts: typeof result?.parts === "number" ? result.parts : 0,
    bytes: typeof result?.bytes === "number" ? result.bytes : 0,
  }
}

function countLegacy(
  database: SqliteDatabase,
  table: "message" | "part",
  sessionID: string,
): { count: number; bytes: number } {
  if (!hasTable(database, table)) return { count: 0, bytes: 0 }
  const result = row<{ count: SqlValue; bytes: SqlValue }>(
    database,
    `SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM ${table} WHERE session_id = ?`,
    [sessionID],
  )
  return {
    count: typeof result?.count === "number" ? result.count : 0,
    bytes: typeof result?.bytes === "number" ? result.bytes : 0,
  }
}

function countEvents(
  database: SqliteDatabase,
  sessionID: string,
  compactionID: string,
  keepStartID: string,
  strategy: PurgeStrategy,
): { boundary: number | null; events: number; bytes: number } {
  if (!hasTable(database, "event")) return { boundary: null, events: 0, bytes: 0 }
  const marker = strategy === "keep-tail" ? keepStartID : compactionID
  const boundary = row<{ boundary: SqlValue }>(
    database,
    "SELECT MIN(seq) AS boundary FROM event WHERE aggregate_id = ? AND instr(data, ?) > 0",
    [sessionID, marker],
  )?.boundary
  if (typeof boundary !== "number") return { boundary: null, events: 0, bytes: 0 }
  const result = row<{ events: SqlValue; bytes: SqlValue }>(
    database,
    "SELECT COUNT(*) AS events, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM event WHERE aggregate_id = ? AND seq < ?",
    [sessionID, boundary],
  )
  return {
    boundary,
    events: typeof result?.events === "number" ? result.events : 0,
    bytes: typeof result?.bytes === "number" ? result.bytes : 0,
  }
}

export function prepareHistoryPurge(
  database: SqliteDatabase,
  sessionID: string,
  compactionID: string,
  prefixOnly = false,
): HistoryPurge | undefined {
  const stored = row<{ seq: SqlValue; data: SqlValue }>(
    database,
    "SELECT seq, data FROM session_message WHERE session_id = ? AND id = ? AND type = 'compaction'",
    [sessionID, compactionID],
  )
  if (typeof stored?.seq !== "number") return undefined

  const compaction: StoredCompaction = {
    id: compactionID,
    seq: stored.seq,
    data: String(stored.data),
    parsed: parseCompaction(String(stored.data)),
  }
  if (compaction.parsed.status !== "completed") return undefined
  const boundary = resolveBoundary(database, sessionID, compaction)
  if (boundary.problem) throw new Error(`${boundary.problem}; nothing was deleted`)
  const deleted = countMessages(database, sessionID, boundary.boundarySeq, compactionID)
  const tail =
    boundary.strategy === "keep-tail"
      ? countTail(database, sessionID, boundary.boundarySeq, boundary.compactionSeq)
      : { messages: 0, bytes: 0 }
  const parts = countParts(database, sessionID, boundary.boundarySeq, compactionID)
  const legacyMessages = prefixOnly ? { count: 0, bytes: 0 } : countLegacy(database, "message", sessionID)
  const legacyParts = prefixOnly ? { count: 0, bytes: 0 } : countLegacy(database, "part", sessionID)
  const events = prefixOnly
    ? { boundary: null, events: 0, bytes: 0 }
    : countEvents(database, sessionID, compactionID, boundary.keepStartID, boundary.strategy)

  return {
    sessionID,
    compactionID,
    prefixOnly,
    boundarySeq: boundary.boundarySeq,
    keepStartID: boundary.keepStartID,
    strategy: boundary.strategy,
    messages: deleted.messages,
    messageBytes: deleted.bytes,
    parts: parts.parts,
    partBytes: parts.bytes,
    tailMessages: tail.messages,
    tailBytes: tail.bytes,
    embeddedRecentBytes: boundary.strategy === "embedded-recent" ? boundary.embeddedRecentBytes : 0,
    events: events.events,
    eventBytes: events.bytes,
    eventBoundarySeq: events.boundary,
    legacyMessages: legacyMessages.count,
    legacyMessageBytes: legacyMessages.bytes,
    legacyParts: legacyParts.count,
    legacyPartBytes: legacyParts.bytes,
    bytes:
      deleted.bytes +
      parts.bytes +
      events.bytes +
      legacyMessages.bytes +
      legacyParts.bytes,
  }
}

export function hasMessage(database: SqliteDatabase, sessionID: string, messageID: string): boolean {
  return (
    row(database, "SELECT 1 AS ok FROM session_message WHERE session_id = ? AND id = ?", [sessionID, messageID]) !==
    undefined
  )
}

function isCurrentSummary(database: SqliteDatabase, sessionID: string, summarySeq: number): boolean {
  const after = database.query(
    `SELECT DISTINCT type, CASE WHEN type = 'compaction' AND json_valid(data) THEN json_extract(data, '$.status') END AS status
       FROM session_message WHERE session_id = ? AND seq > ?`,
  ).all(sessionID, summarySeq)
  return !after.some((entry) => changesSummary(String(entry.type), entry.status))
}

export function inspectHistory(database: SqliteDatabase, sessionID: string): HistoryInspection {
  const total = row<{ messages: SqlValue; bytes: SqlValue }>(
    database,
    "SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM session_message WHERE session_id = ?",
    [sessionID],
  )
  const totalMessages = typeof total?.messages === "number" ? total.messages : 0
  const totalBytes = typeof total?.bytes === "number" ? total.bytes : 0
  const compaction = latestCompletedCompaction(database, sessionID)
  if (!compaction) {
    return {
      sessionID,
      totalMessages,
      totalBytes,
      current: false,
      needsCompaction: totalMessages > 0,
      deletableMessages: totalMessages,
      deletableBytes: totalBytes,
      tailMessages: 0,
      tailBytes: 0,
      embeddedRecentBytes: 0,
      clean: totalMessages === 0,
    }
  }

  const boundary = resolveBoundary(database, sessionID, compaction)
  const deleted = boundary.problem
    ? { messages: 0, bytes: 0 }
    : countMessages(database, sessionID, boundary.boundarySeq, compaction.id)
  const tail =
    boundary.strategy === "keep-tail"
      ? countTail(database, sessionID, boundary.boundarySeq, boundary.compactionSeq)
      : { messages: 0, bytes: 0 }
  const current = isCurrentSummary(database, sessionID, compaction.seq)

  return {
    sessionID,
    totalMessages,
    totalBytes,
    compactionID: compaction.id,
    boundaryProblem: boundary.problem,
    strategy: boundary.problem ? undefined : boundary.strategy,
    current,
    needsCompaction: !current,
    deletableMessages: deleted.messages,
    deletableBytes: deleted.bytes,
    tailMessages: tail.messages,
    tailBytes: tail.bytes,
    embeddedRecentBytes: boundary.strategy === "embedded-recent" ? boundary.embeddedRecentBytes : 0,
    clean: current && !boundary.problem && deleted.messages === 0,
  }
}

export function purgeHistory(database: SqliteDatabase, purge: HistoryPurge, options: { requireCurrent?: boolean } = {}): void {
  const partsTable = hasTable(database, "session_part")
  database.exec("BEGIN IMMEDIATE")
  try {
    // The TUI confirmation (or another writer) may have changed the checkpoint since planning.
    const latest = latestCompletedCompaction(database, purge.sessionID)
    const boundary = latest && resolveBoundary(database, purge.sessionID, latest)
    if (
      latest?.id !== purge.compactionID ||
      boundary?.problem ||
      boundary?.keepStartID !== purge.keepStartID ||
      boundary.boundarySeq !== purge.boundarySeq
    ) {
      throw new Error("The compaction boundary changed before pruning; nothing was deleted")
    }
    if (options.requireCurrent && !isCurrentSummary(database, purge.sessionID, latest.seq)) {
      throw new Error("New conversation followed the summary before pruning; nothing was deleted")
    }
    const prefix = row(database, "SELECT COUNT(*) AS count FROM session_message WHERE session_id = ? AND seq < ?", [
      purge.sessionID, purge.boundarySeq,
    ])
    if (prefix?.count !== purge.messages) throw new Error("The planned message prefix changed before pruning; nothing was deleted")
    if (partsTable) {
      database.run(
        `DELETE FROM session_part
          WHERE session_id = ?
            AND message_id IN (
              SELECT id FROM session_message WHERE session_id = ? AND seq < ? AND id != ?
            )`,
        purge.sessionID,
        purge.sessionID,
        purge.boundarySeq,
        purge.compactionID,
      )
    }
    database.run(
      "DELETE FROM session_message WHERE session_id = ? AND seq < ? AND id != ?",
      purge.sessionID,
      purge.boundarySeq,
      purge.compactionID,
    )
    if (purge.legacyParts > 0) database.run("DELETE FROM part WHERE session_id = ?", purge.sessionID)
    if (purge.legacyMessages > 0) database.run("DELETE FROM message WHERE session_id = ?", purge.sessionID)
    if (purge.eventBoundarySeq !== null && purge.events > 0) {
      database.run("DELETE FROM event WHERE aggregate_id = ? AND seq < ?", purge.sessionID, purge.eventBoundarySeq)
    }
    database.exec("COMMIT")
  } catch (error) {
    try {
      database.exec("ROLLBACK")
    } catch {
      // The transaction is already closed; surface the original failure.
    }
    throw error
  }
}

export function checkpoint(database: SqliteDatabase): void {
  database.exec("PRAGMA wal_checkpoint(PASSIVE)")
}

export function vacuumDatabase(database: SqliteDatabase): void {
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  database.exec("VACUUM")
}
