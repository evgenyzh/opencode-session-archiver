#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { stdin, stdout } from "node:process"
import { createInterface } from "node:readline/promises"
import {
  OpenCode,
  type OpenCodeClient,
  type SessionInfo,
} from "@opencode/client"
import { applyArchive, planArchivePurge, prepareArchive } from "./archive.js"
import {
  hasMessage,
  inspectHistory,
  openLocalDatabase,
  resolveDatabasePath,
  vacuumDatabase,
  type HistoryInspection,
  type SqliteDatabase,
} from "./history.js"

const NAME = "opencode-session-archiver"

class UsageError extends Error {}

type Flags = {
  help?: boolean
  version?: boolean
  all?: boolean
  yes?: boolean
  dryRun?: boolean
  json?: boolean
  quiet?: boolean
  keepChildren?: boolean
  vacuum?: boolean
  db?: string
  server?: string
  password?: string
  olderThan?: string
  minSize?: string
  project?: string
  directory?: string
  search?: string
  limit?: string
  concurrency?: string
}

const BOOLEAN_FLAGS: Record<string, keyof Flags> = {
  all: "all",
  yes: "yes",
  "dry-run": "dryRun",
  json: "json",
  quiet: "quiet",
  "keep-children": "keepChildren",
  vacuum: "vacuum",
  help: "help",
  version: "version",
}

const VALUE_FLAGS: Record<string, keyof Flags> = {
  db: "db",
  server: "server",
  password: "password",
  "older-than": "olderThan",
  "min-size": "minSize",
  project: "project",
  directory: "directory",
  search: "search",
  limit: "limit",
  concurrency: "concurrency",
}

function parse(argv: string[]): { command: string; ids: string[]; flags: Flags } {
  const flags: Flags = {}
  const positionals: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string
    if (argument === "--") {
      positionals.push(...argv.slice(index + 1))
      break
    }
    if (argument === "-h") {
      flags.help = true
      continue
    }
    if (argument === "-v") {
      flags.version = true
      continue
    }
    if (argument === "-y") {
      flags.yes = true
      continue
    }
    if (argument.startsWith("--")) {
      const equals = argument.indexOf("=")
      const name = equals >= 0 ? argument.slice(2, equals) : argument.slice(2)
      const boolean = BOOLEAN_FLAGS[name]
      if (boolean !== undefined) {
        ;(flags as Record<string, unknown>)[boolean] = true
        continue
      }
      const valueKey = VALUE_FLAGS[name]
      if (valueKey === undefined) throw new UsageError(`unknown option --${name}`)
      const value = equals >= 0 ? argument.slice(equals + 1) : argv[++index]
      if (value === undefined || value === "") throw new UsageError(`--${name} requires a value`)
      ;(flags as Record<string, unknown>)[valueKey] = value
      continue
    }
    if (argument.startsWith("-")) throw new UsageError(`unknown option ${argument}`)
    positionals.push(argument)
  }
  const command = positionals.shift() ?? ""
  return { command, ids: positionals, flags }
}

function version(): string {
  try {
    const packageJSON = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown
    }
    return typeof packageJSON.version === "string" ? packageJSON.version : "unknown"
  } catch {
    return "unknown"
  }
}

function help(): string {
  return `Usage:
  ${NAME} list [options]
  ${NAME} archive <sessionID...> [options]
  ${NAME} archive --all [filters] [options]
  ${NAME} vacuum [--db <path>]

Commands:
  list                     Show top-level sessions, history to delete, and the recent tail to keep.
  archive                  Compact (natively) and prune the selected sessions.
  vacuum                   Run SQLite VACUUM manually; the archive command never does it implicitly.

Filters (archive --all and list):
  --older-than <12h|30d|6w|ISO-date>   Only sessions whose last update is older.
  --min-size <10MB>                    Only sessions with at least this much removable history.
  --project <projectID>                Restrict to an OpenCode project.
  --directory <path>                   Restrict to a project directory.
  --search <text>                      Server-side title search.
  --limit <n>                          Keep at most n sessions after filtering.

Archive options:
  --all                    Select every matching top-level session (required with filters).
  --dry-run                Print the plan and change nothing.
  --yes, -y                Skip the interactive confirmation (required when stdin is not a TTY).
  --keep-children          Do not delete subagent child sessions.
  --concurrency <1-4>      Sessions processed in parallel. Default: 1.
  --vacuum                 Run VACUUM once after all sessions finish.
  --json                   Print machine-readable output. Actual runs still need --yes.

Common options:
  --db <path>              Local OpenCode database (default: OPENCODE_DB/XDG_DATA_HOME).
  --server <url>           OpenCode background service URL (default: service.json).
  --password <password>    Background service password (default: service.json).
  --quiet                  Suppress progress output.
  --help, -h               Show this help.
  --version, -v            Show the version.

How it works:
  The archiver asks OpenCode to compact the session natively. It then deletes only
  the history that the compaction replaced. The native summary and the recent tail
  that OpenCode still sends to the model are kept. If a refresh fails, only the
  prefix covered by a verified previous summary can be pruned. All children stay.

Examples:
  ${NAME} list --older-than 30d
  ${NAME} archive ses_abc ses_def --yes
  ${NAME} archive --all --older-than 90d --dry-run
  ${NAME} archive --all --older-than 60d --min-size 10MB --yes
  ${NAME} vacuum`
}

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseDuration(value: string, now: number = Date.now()): number {
  const match = /^(\d+(?:\.\d+)?)\s*([hdw])$/i.exec(value.trim())
  if (match !== null) {
    const amount = Number(match[1])
    const unit = (match[2] ?? "").toLowerCase()
    const milliseconds = unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 604_800_000
    return now - amount * milliseconds
  }
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) {
    throw new UsageError(`invalid --older-than value: ${value} (use 12h, 30d, 6w, or an ISO date)`)
  }
  return parsed
}

function parseSize(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(value.trim())
  if (match === null) throw new UsageError(`invalid --min-size value: ${value} (for example 10MB)`)
  const unit = (match[2] ?? "b").toLowerCase()
  const multiplier =
    unit === "gb" ? 1024 * 1024 * 1024 : unit === "mb" ? 1024 * 1024 : unit === "kb" ? 1024 : 1
  return Number(match[1]) * multiplier
}

function parsePositiveInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) throw new UsageError(`--${name} must be a positive integer`)
  return parsed
}

function stateDirectory(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return env.XDG_STATE_HOME !== undefined && isAbsolute(env.XDG_STATE_HOME)
    ? join(env.XDG_STATE_HOME, "opencode")
    : join(home, ".local", "state", "opencode")
}

type ServiceConfig = {
  url: string
  password: string
}

function serviceConfig(flags: Flags): ServiceConfig {
  let stored: { url?: unknown; password?: unknown } = {}
  try {
    stored = JSON.parse(readFileSync(join(stateDirectory(), "service.json"), "utf8")) as {
      url?: unknown
      password?: unknown
    }
  } catch {
    // The service file is optional when both URL and password are provided.
  }
  const url = flags.server ?? (typeof stored.url === "string" ? stored.url : undefined)
  const password = flags.password ?? (typeof stored.password === "string" ? stored.password : undefined)
  if (url === undefined) {
    throw new Error(
      "OpenCode background service is not running. Start it with `opencode service start`, or pass --server/--password.",
    )
  }
  if (password === undefined) {
    throw new Error("No background service password found. Pass --password or start the background service.")
  }
  const parsed = new URL(url)
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "")
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) {
    throw new Error(`Refusing a non-local OpenCode server (${hostname}): the local database cannot be pruned.`)
  }
  return { url, password }
}

function makeClient(config: ServiceConfig): OpenCodeClient {
  return OpenCode.make({
    baseUrl: config.url,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${config.password}`).toString("base64")}`,
    },
  })
}

type Candidate = {
  id: string
  title: string
  updated: number
  session?: SessionInfo
  inspection?: HistoryInspection
  active: boolean
  error?: string
}

async function fetchSessions(client: OpenCodeClient, flags: Flags): Promise<SessionInfo[]> {
  const sessions: SessionInfo[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 1000; page += 1) {
    const response = await client.session.list(
      cursor === undefined
        ? {
            limit: 200,
            order: "desc",
            search: flags.search,
            directory: flags.directory,
            project: flags.project,
          }
        : { limit: 200, cursor },
    )
    sessions.push(...response.data)
    const next = response.cursor.next
    if (next === undefined || next === null || response.data.length === 0) break
    if (seen.has(next)) throw new Error("OpenCode returned a repeated session cursor")
    seen.add(next)
    cursor = next
  }
  return sessions
}

function candidateFromSession(session: SessionInfo, inspection: HistoryInspection, active: boolean): Candidate {
  return {
    id: session.id,
    title: session.title ?? "(untitled)",
    updated: session.time.updated,
    session,
    inspection,
    active,
    error: inspection.current ? inspection.boundaryProblem : undefined,
  }
}

async function selectCandidates(
  client: OpenCodeClient,
  database: SqliteDatabase,
  flags: Flags,
  ids: string[],
): Promise<Candidate[]> {
  const active = await client.session.active()

  if (ids.length > 0) {
    const result: Candidate[] = []
    for (const id of ids) {
      try {
        const session = await client.session.get({ sessionID: id })
        if (session.parentID !== undefined) {
          result.push({
            id,
            title: session.title ?? "(untitled)",
            updated: session.time.updated,
            session,
            active: active[id] !== undefined,
            error: "child session; archive the root session instead",
          })
          continue
        }
        result.push(candidateFromSession(session, inspectHistory(database, id), active[id] !== undefined))
      } catch (error) {
        result.push({
          id,
          title: "(not found)",
          updated: 0,
          active: false,
          error: errorMessage(error),
        })
      }
    }
    return result
  }

  const cutoff = flags.olderThan === undefined ? undefined : parseDuration(flags.olderThan)
  const minSize = flags.minSize === undefined ? undefined : parseSize(flags.minSize)
  const limit = flags.limit === undefined ? undefined : parsePositiveInteger(flags.limit, "limit")
  const result: Candidate[] = []

  for (const session of await fetchSessions(client, flags)) {
    if (session.parentID !== undefined) continue
    if (cutoff !== undefined && session.time.updated >= cutoff) continue
    let inspection: HistoryInspection
    try {
      inspection = inspectHistory(database, session.id)
    } catch (error) {
      result.push({
        id: session.id,
        title: session.title ?? "(untitled)",
        updated: session.time.updated,
        session,
        active: active[session.id] !== undefined,
        error: `could not read local history: ${errorMessage(error)}`,
      })
      continue
    }
    const removable = inspection.needsCompaction ? inspection.totalBytes : inspection.deletableBytes
    if (minSize !== undefined && removable < minSize) continue
    result.push(candidateFromSession(session, inspection, active[session.id] !== undefined))
    if (limit !== undefined && result.length >= limit) break
  }

  return result
}

function candidateState(candidate: Candidate): string {
  if (candidate.error !== undefined) return "error"
  if (candidate.active) return "active"
  const inspection = candidate.inspection
  if (inspection === undefined || inspection.totalMessages === 0) return "empty"
  if (inspection.clean) return "clean"
  if (inspection.needsCompaction) return "compact"
  return "ready"
}

function candidateRemovable(candidate: Candidate): number {
  const inspection = candidate.inspection
  if (inspection === undefined) return 0
  return inspection.needsCompaction ? inspection.totalBytes : inspection.deletableBytes
}

function fallbackMessages(candidate: Candidate): number {
  const inspection = candidate.inspection
  if (!inspection?.needsCompaction || !inspection.compactionID || inspection.boundaryProblem) return 0
  return inspection.deletableMessages
}

function candidateTail(candidate: Candidate): string {
  const inspection = candidate.inspection
  if (inspection === undefined || inspection.compactionID === undefined) return "-"
  if (inspection.strategy === "keep-tail") {
    return `${inspection.tailMessages} msg / ${humanBytes(inspection.tailBytes)}`
  }
  if (inspection.strategy === "embedded-recent") {
    return `embedded / ${humanBytes(inspection.embeddedRecentBytes)}`
  }
  return "summary only"
}

function candidateJSON(candidate: Candidate): Record<string, unknown> {
  const inspection = candidate.inspection
  const prefix = fallbackMessages(candidate)
  return {
    id: candidate.id,
    title: candidate.title,
    updated: candidate.updated,
    active: candidate.active,
    state: candidateState(candidate),
    error: candidate.error,
    messages: inspection?.totalMessages ?? 0,
    historyBytes: inspection?.totalBytes ?? 0,
    deletableMessages: inspection?.deletableMessages ?? 0,
    deletableBytes: inspection?.deletableBytes ?? 0,
    removableBytes: candidateRemovable(candidate),
    needsCompaction: inspection?.needsCompaction ?? true,
    clean: inspection?.clean ?? false,
    keepsTail: inspection?.strategy === "keep-tail",
    tailMessages: inspection?.tailMessages ?? 0,
    tailBytes: inspection?.tailBytes ?? 0,
    embeddedRecentBytes: inspection?.embeddedRecentBytes ?? 0,
    strategy: inspection?.strategy,
    compactionID: inspection?.compactionID,
    onCompactionFailure: inspection?.needsCompaction ? {
      action: prefix > 0 ? "prune-previous-prefix" : "leave-unchanged",
      deletableMessages: prefix,
      keepChildren: true,
    } : undefined,
  }
}

function printCandidates(candidates: Candidate[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(candidates.map(candidateJSON), null, 2))
    return
  }
  if (candidates.length === 0) {
    console.log("No sessions matched.")
    return
  }
  const header = [
    "ID".padEnd(30),
    "UPDATED".padEnd(10),
    "MSGS".padStart(6),
    "DELETABLE".padStart(10),
    "TAIL".padStart(22),
    "STATE".padEnd(8),
    "TITLE",
  ].join(" ")
  console.log(header)
  console.log("-".repeat(header.length))
  for (const candidate of candidates) {
    const inspection = candidate.inspection
    const deletable =
      candidate.error !== undefined
        ? "-"
        : `${inspection?.needsCompaction ? "~" : ""}${humanBytes(candidateRemovable(candidate))}`
    const updated =
      candidate.updated > 0 ? new Date(candidate.updated).toISOString().slice(0, 10) : "-"
    console.log(
      [
        candidate.id.padEnd(30),
        updated.padEnd(10),
        String(inspection?.totalMessages ?? 0).padStart(6),
        deletable.padStart(10),
        candidateTail(candidate).padStart(22),
        candidateState(candidate).padEnd(8),
        candidate.error ?? candidate.title.slice(0, 60),
      ].join(" "),
    )
  }
}

async function openDatabase(flags: Flags): Promise<{ path: string; database: SqliteDatabase }> {
  const path = flags.db ?? resolveDatabasePath()
  if (path === undefined) throw new Error("OPENCODE_DB points to :memory:, so there is no database file to prune.")
  const opened = await openLocalDatabase(path)
  if (!opened.ok) throw new Error(`Local OpenCode database unavailable: ${opened.reason} (${path})`)
  return { path, database: opened.database }
}

async function listCommand(flags: Flags): Promise<void> {
  if (flags.limit !== undefined) parsePositiveInteger(flags.limit, "limit")
  if (flags.olderThan !== undefined) parseDuration(flags.olderThan)
  if (flags.minSize !== undefined) parseSize(flags.minSize)
  const client = makeClient(serviceConfig(flags))
  const opened = await openDatabase(flags)
  try {
    const candidates = await selectCandidates(client, opened.database, flags, [])
    printCandidates(candidates, flags.json === true)
  } finally {
    opened.database.close()
  }
}

type ResultStatus = "archived" | "partial" | "skipped" | "failed"

type ArchiveResult = {
  id: string
  title: string
  status: ResultStatus
  messages: number
  bytes: number
  tailMessages: number
  tailBytes: number
  note?: string
  error?: string
}

function resultFromCandidate(candidate: Candidate, status: ResultStatus, note: string): ArchiveResult {
  return {
    id: candidate.id,
    title: candidate.title,
    status,
    messages: 0,
    bytes: 0,
    tailMessages: candidate.inspection?.tailMessages ?? 0,
    tailBytes: candidate.inspection?.tailBytes ?? 0,
    note,
  }
}

async function archiveOne(
  client: OpenCodeClient,
  database: SqliteDatabase,
  candidate: Candidate,
  flags: Flags,
): Promise<ArchiveResult> {
  try {
    const prepared = await prepareArchive(client, candidate.id)
    const purge = planArchivePurge(database, prepared)
    const nothingToPrune =
      purge.messages === 0 &&
      purge.parts === 0 &&
      purge.events === 0 &&
      purge.legacyMessages === 0 &&
      purge.legacyParts === 0
    if (nothingToPrune) {
      return {
        id: candidate.id,
        title: candidate.title,
        status: "skipped",
        messages: 0,
        bytes: 0,
        tailMessages: purge.tailMessages,
        tailBytes: purge.tailBytes,
        note: "already clean",
      }
    }

    await applyArchive(client, database, prepared, purge, flags.keepChildren)

    return {
      id: candidate.id,
      title: candidate.title,
      status: purge.prefixOnly ? "partial" : "archived",
      messages: purge.messages,
      bytes: purge.bytes,
      tailMessages: purge.tailMessages,
      tailBytes: purge.tailBytes,
      note: prepared.fallbackNote,
    }
  } catch (error) {
    return {
      id: candidate.id,
      title: candidate.title,
      status: "failed",
      messages: 0,
      bytes: 0,
      tailMessages: candidate.inspection?.tailMessages ?? 0,
      tailBytes: candidate.inspection?.tailBytes ?? 0,
      error: errorMessage(error),
    }
  }
}

async function preflight(
  client: OpenCodeClient,
  database: SqliteDatabase,
  candidate: Candidate,
): Promise<string | undefined> {
  if (candidate.active) return "session is still active"
  if (candidate.error) return candidate.error
  if (candidate.inspection === undefined) return "local history could not be inspected"
  if (candidate.inspection.clean && !candidate.inspection.needsCompaction) return "already clean"
  try {
    const latest = await client.message.list({ sessionID: candidate.id, limit: 1, order: "desc" })
    const latestID = latest.data[0]?.id
    if (latestID === undefined) return "session is empty"
    if (candidate.inspection.totalMessages === 0 || !hasMessage(database, candidate.id, latestID)) {
      return "local database is out of sync with OpenCode; refusing to compact a session that cannot be pruned"
    }
    return undefined
  } catch (error) {
    return `could not verify the local database: ${errorMessage(error)}`
  }
}

async function confirmArchive(count: number, flags: Flags): Promise<boolean> {
  if (flags.yes === true) return true
  if (flags.json === true) {
    throw new UsageError("--json requires --yes for an actual archive run")
  }
  if (stdin.isTTY !== true) {
    throw new UsageError("confirmation requires a TTY; pass --yes to archive non-interactively")
  }
  const readline = createInterface({ input: stdin, output: stdout })
  try {
    const answer = await readline.question(`Archive ${count} session(s)? [y/N] `)
    return /^y(?:es)?$/i.test(answer.trim())
  } finally {
    readline.close()
  }
}

function archivePlanJSON(plans: Candidate[], skipped: ArchiveResult[], flags: Flags): Record<string, unknown> {
  const needsCompaction = plans.filter((candidate) => candidate.inspection?.needsCompaction === true).length
  const deletable = plans.reduce((sum, candidate) => sum + candidateRemovable(candidate), 0)
  const tail = plans.reduce(
    (sum, candidate) =>
      sum + (candidate.inspection?.tailBytes ?? 0) + (candidate.inspection?.embeddedRecentBytes ?? 0),
    0,
  )
  return {
    dryRun: flags.dryRun === true,
    planned: plans.map(candidateJSON),
    skipped,
    totals: {
      sessions: plans.length,
      needsCompaction,
      deletableBytes: deletable,
      keptRecentBytes: tail,
    },
  }
}

function printArchivePlan(plans: Candidate[], skipped: ArchiveResult[], flags: Flags): void {
  const needsCompaction = plans.filter((candidate) => candidate.inspection?.needsCompaction === true).length
  const deletable = plans.reduce((sum, candidate) => sum + candidateRemovable(candidate), 0)
  const tail = plans.reduce(
    (sum, candidate) =>
      sum + (candidate.inspection?.tailBytes ?? 0) + (candidate.inspection?.embeddedRecentBytes ?? 0),
    0,
  )
  console.log(`Archive plan: ${plans.length} session(s)`)
  console.log(`  reuse a current summary: ${plans.length - needsCompaction}`)
  console.log(`  native compaction: ${needsCompaction}${needsCompaction > 0 ? " (new or refresh; uses the session model and tokens)" : ""}`)
  console.log(`  summarized history to delete: ~${humanBytes(deletable)}`)
  console.log(`  recent context to keep: ~${humanBytes(tail)}`)
  if (needsCompaction > 0) {
    const fallback = plans.filter((candidate) => fallbackMessages(candidate) > 0)
    const messages = fallback.reduce((sum, candidate) => sum + fallbackMessages(candidate), 0)
    console.log(`  if refresh fails: ${fallback.length} session(s) can prune only their previous prefix (${messages} message(s) total); otherwise nothing is deleted`)
  }
  console.log(`  children: ${flags.keepChildren === true ? "kept" : "removed on full archive; kept on partial archive"}`)
  for (const item of skipped) {
    console.log(`  skipped ${item.id}: ${item.note ?? item.error ?? item.status}`)
  }
}

async function archiveCommand(ids: string[], flags: Flags): Promise<void> {
  if (ids.length > 0 && flags.all === true) {
    throw new UsageError("use session IDs or --all, not both")
  }
  if (ids.length === 0 && flags.all !== true) {
    throw new UsageError("archive requires session IDs or --all")
  }
  if (flags.limit !== undefined) parsePositiveInteger(flags.limit, "limit")
  if (flags.olderThan !== undefined) parseDuration(flags.olderThan)
  if (flags.minSize !== undefined) parseSize(flags.minSize)
  const concurrency =
    flags.concurrency === undefined ? 1 : parsePositiveInteger(flags.concurrency, "concurrency")
  if (concurrency > 4) throw new UsageError("--concurrency must be between 1 and 4")
  if (flags.json === true && flags.yes !== true && flags.dryRun !== true) {
    throw new UsageError("--json requires --yes for an actual archive run")
  }

  const client = makeClient(serviceConfig(flags))
  const opened = await openDatabase(flags)
  const results: ArchiveResult[] = []
  try {
    const candidates = await selectCandidates(client, opened.database, flags, ids)
    const plans: Candidate[] = []

    for (const candidate of candidates) {
      const reason = await preflight(client, opened.database, candidate)
      if (reason !== undefined) {
        const status: ResultStatus =
          candidate.error !== undefined || reason.startsWith("could not") || reason.startsWith("local database")
            ? "failed"
            : "skipped"
        results.push(resultFromCandidate(candidate, status, reason))
        continue
      }
      plans.push(candidate)
    }

    const plan = archivePlanJSON(plans, [...results], flags)
    if (flags.dryRun === true) {
      if (flags.json === true) {
        console.log(JSON.stringify(plan, null, 2))
      } else {
        printArchivePlan(plans, results, flags)
        console.log("Dry run: nothing changed.")
      }
      return
    }
    if (flags.json !== true) printArchivePlan(plans, results, flags)
    if (plans.length === 0) {
      if (flags.json === true) console.log(JSON.stringify(plan, null, 2))
      process.exitCode = results.some((result) => result.status === "failed") ? 1 : 0
      return
    }
    if (!(await confirmArchive(plans.length, flags))) {
      if (flags.json !== true) console.log("Cancelled.")
      return
    }

    let next = 0
    let completed = 0
    const workers = Array.from({ length: Math.min(concurrency, plans.length) }, async () => {
      while (true) {
        const index = next
        next += 1
        const candidate = plans[index]
        if (candidate === undefined) return
        if (flags.quiet !== true && flags.json !== true) {
          process.stderr.write(`[${completed + 1}/${plans.length}] ${candidate.id} ${candidate.title.slice(0, 50)}\n`)
        }
        const result = await archiveOne(client, opened.database, candidate, flags)
        results.push(result)
        completed += 1
        if (flags.quiet !== true && flags.json !== true) {
          const detail =
            result.status === "archived"
              ? `deleted ${result.messages} message(s), ${humanBytes(result.bytes)}`
              : result.note ?? result.error ?? result.status
          process.stderr.write(`  ${result.status}: ${detail}\n`)
        }
      }
    })
    await Promise.all(workers)

    let sizeBefore: number | undefined
    let sizeAfter: number | undefined
    if (flags.vacuum === true) {
      try {
        sizeBefore = existsSync(opened.path) ? statSync(opened.path).size : undefined
        vacuumDatabase(opened.database)
        sizeAfter = existsSync(opened.path) ? statSync(opened.path).size : undefined
      } catch (error) {
        if (flags.quiet !== true) console.error(`warning: vacuum failed: ${errorMessage(error)}`)
      }
    }

    const archived = results.filter((result) => result.status === "archived")
    const partial = results.filter((result) => result.status === "partial")
    const skipped = results.filter((result) => result.status === "skipped")
    const failed = results.filter((result) => result.status === "failed")
    const deletedBytes = results.reduce((sum, result) => sum + result.bytes, 0)
    const deletedMessages = results.reduce((sum, result) => sum + result.messages, 0)

    if (flags.json === true) {
      console.log(
        JSON.stringify(
          {
            plan,
            results,
            totals: {
              archived: archived.length,
              partial: partial.length,
              skipped: skipped.length,
              failed: failed.length,
              deletedBytes,
              deletedMessages,
              databaseBytesBeforeVacuum: sizeBefore,
              databaseBytesAfterVacuum: sizeAfter,
            },
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        `Done: ${archived.length} archived, ${partial.length} partial, ${skipped.length} skipped, ${failed.length} failed; ` +
          `${deletedMessages} message(s), ${humanBytes(deletedBytes)} deleted.`,
      )
      if (sizeBefore !== undefined && sizeAfter !== undefined) {
        console.log(`Database: ${humanBytes(sizeBefore)} -> ${humanBytes(sizeAfter)}`)
      }
      for (const result of partial) console.log(`partial ${result.id}: pruned ${result.messages} message(s). ${result.note}`)
      for (const result of failed) console.error(`failed ${result.id}: ${result.error ?? "unknown error"}`)
    }
    process.exitCode = failed.length > 0 ? 1 : 0
  } finally {
    opened.database.close()
  }
}

async function vacuumCommand(flags: Flags): Promise<void> {
  const opened = await openDatabase(flags)
  try {
    const before = existsSync(opened.path) ? statSync(opened.path).size : 0
    vacuumDatabase(opened.database)
    const after = existsSync(opened.path) ? statSync(opened.path).size : 0
    if (flags.json === true) {
      console.log(JSON.stringify({ path: opened.path, before, after }, null, 2))
    } else {
      console.log(`Vacuumed ${opened.path}: ${humanBytes(before)} -> ${humanBytes(after)}`)
    }
  } finally {
    opened.database.close()
  }
}

async function main(): Promise<void> {
  const { command, ids, flags } = parse(process.argv.slice(2))
  if (flags.version === true || command === "version") {
    console.log(version())
    return
  }
  if (flags.help === true || command === "" || command === "help") {
    console.log(help())
    return
  }
  switch (command) {
    case "list":
    case "ls":
      if (ids.length > 0) throw new UsageError("list does not take session IDs")
      await listCommand(flags)
      return
    case "archive":
    case "prune":
      await archiveCommand(ids, flags)
      return
    case "vacuum":
      if (ids.length > 0) throw new UsageError("vacuum does not take session IDs")
      await vacuumCommand(flags)
      return
    default:
      throw new UsageError(`unknown command: ${command}`)
  }
}

main().catch((error: unknown) => {
  if (error instanceof UsageError) {
    console.error(`error: ${error.message}\n`)
    console.error(help())
    process.exitCode = 2
    return
  }
  console.error(`error: ${errorMessage(error)}`)
  process.exitCode = 1
})
