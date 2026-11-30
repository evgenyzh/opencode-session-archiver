import type { OpenCodeClient, OpenCodeEvent, SessionInfo, SessionMessageCompactionCompleted, SessionMessageInfo } from "@opencode/client"
import { changesSummary, summaryProblem } from "./compaction.js"
import { checkpoint, hasMessage, prepareHistoryPurge, purgeHistory, type HistoryPurge, type SqliteDatabase } from "./history.js"

type SessionClient = Pick<OpenCodeClient["session"], "get" | "list" | "active" | "compact" | "remove">
type MessageClient = Pick<OpenCodeClient["message"], "list">
type EventClient = Pick<OpenCodeClient["event"], "subscribe">

export type ArchiveClient = {
  session: SessionClient
  message: MessageClient
  event: EventClient
}

export type PreparedArchive = {
  sourceID: string
  source: SessionInfo
  summaryID: string
  keepMessageIDs: string[]
  deleteMessageIDs: string[]
  agentChildIDs: string[]
  orphanChildIDs: string[]
  summaryChars: number
  /** Present only after a confirmed failed refresh; preserve the entire newer conversation and its children. */
  fallbackNote?: string
}

const PAGE_LIMIT = 200
const MAX_PAGES = 200
const CHILD_CONCURRENCY = 4
const COMPACTION_TIMEOUT_MS = 10 * 60 * 1000

function message(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return "Unknown OpenCode API error"
}

async function each<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      const item = queue.shift() as T
      await run(item)
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, queue.length) }, worker))
  const failed = results.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") throw failed.reason
}

async function allMessages(client: ArchiveClient, sessionID: string): Promise<SessionMessageInfo[]> {
  const messages: SessionMessageInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await client.message.list(
      cursor === undefined
        ? { sessionID, order: "asc", limit: PAGE_LIMIT }
        : { sessionID, limit: PAGE_LIMIT, cursor },
    )
    messages.push(...response.data)
    const next = response.cursor.next
    if (next === undefined || next === null || response.data.length === 0) return messages
    cursor = next
  }
  throw new Error("Could not read session messages: too many pages")
}

async function allChildren(client: ArchiveClient, sessionID: string): Promise<SessionInfo[]> {
  const children: SessionInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await client.session.list(
      cursor === undefined
        ? { parentID: sessionID, order: "asc", limit: PAGE_LIMIT }
        : { limit: PAGE_LIMIT, cursor },
    )
    children.push(...response.data)
    const next = response.cursor.next
    if (next === undefined || next === null || response.data.length === 0) return children
    cursor = next
  }
  throw new Error("Could not list child sessions: too many pages")
}

function isCompletedCompaction(candidate: SessionMessageInfo): candidate is SessionMessageCompactionCompleted {
  return candidate.type === "compaction" && candidate.status === "completed"
}

function latestCompletedCompaction(messages: SessionMessageInfo[]): SessionMessageCompactionCompleted | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index]
    if (candidate !== undefined && isCompletedCompaction(candidate)) return candidate
  }
  return undefined
}

function isCurrentCompaction(messages: SessionMessageInfo[], summary: SessionMessageCompactionCompleted): boolean {
  const index = messages.findIndex((candidate) => candidate.id === summary.id)
  if (index < 0) return false
  return !messages.slice(index + 1).some((entry) =>
    changesSummary(entry.type, entry.type === "compaction" ? entry.status : undefined),
  )
}

type CompactionEvent = Extract<OpenCodeEvent, { type: "session.compaction.ended" | "session.compaction.failed" }>

async function waitForCompaction(
  client: ArchiveClient,
  sessionID: string,
  signal?: AbortSignal,
): Promise<{ requestID: string; event: CompactionEvent }> {
  const controller = new AbortController()
  const forward = (): void => controller.abort(signal?.reason)
  if (signal?.aborted) forward()
  else signal?.addEventListener("abort", forward, { once: true })
  const timer = setTimeout(() => controller.abort(new Error("Compaction timed out")), COMPACTION_TIMEOUT_MS)

  let markConnected: (() => void) | undefined
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve
  })
  let requested = false
  const finished = (async (): Promise<CompactionEvent> => {
    try {
      for await (const event of client.event.subscribe({ signal: controller.signal, onActivity: () => markConnected?.() })) {
        if (event.type !== "session.compaction.ended" && event.type !== "session.compaction.failed") continue
        if (requested && event.data.sessionID === sessionID && event.data.reason === "manual") return event
      }
      throw new Error("OpenCode event stream ended before compaction finished")
    } catch (error) {
      controller.signal.throwIfAborted()
      throw error
    }
  })()

  try {
    await Promise.race([connected, finished])
    controller.signal.throwIfAborted()
    requested = true
    const request = await client.session.compact({ sessionID }, { signal: controller.signal }).catch((error: unknown) => {
      throw new Error(`Could not compact session: ${message(error)}`)
    })
    const event = await finished
    controller.signal.throwIfAborted()
    return { requestID: request.id, event }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", forward)
    controller.abort()
    await finished.catch(() => undefined)
  }
}

function isAgentChild(child: SessionInfo, parentID: string, parentMessages: SessionMessageInfo[]): boolean {
  if (child.parentID !== parentID) return false
  for (const entry of parentMessages) {
    if (entry.type !== "assistant") continue
    for (const content of entry.content) {
      if (content.type !== "tool" || content.name !== "task") continue
      if (content.state.status === "streaming") continue
      const metadata = content.state.metadata
      if (metadata === undefined) continue
      if (metadata.sessionId !== child.id || metadata.parentSessionId !== parentID) continue
      const input = content.state.input as { subagent_type?: unknown }
      if (typeof input.subagent_type === "string" && input.subagent_type !== child.agent) continue
      return true
    }
  }
  return false
}

function isOrphanSubagent(child: SessionInfo, parentID: string): boolean {
  if (child.parentID !== parentID) return false
  if (typeof child.agent !== "string" || child.agent.length === 0) return false
  if (typeof child.title !== "string") return false
  const match = /\(@([^()\s]+) subagent\)$/.exec(child.title)
  return match?.[1] === child.agent
}

async function selectSummary(client: ArchiveClient, sessionID: string, signal?: AbortSignal) {
  const before = await allMessages(client, sessionID)
  const previous = latestCompletedCompaction(before)
  if (previous && isCurrentCompaction(before, previous)) return { messages: before, summary: previous }

  const { requestID, event } = await waitForCompaction(client, sessionID, signal)
  if (event.type === "session.compaction.failed" && (!previous || event.data.error.type === "compaction.interrupted")) {
    throw new Error(`OpenCode compaction failed: ${event.data.error.message}`)
  }
  const messages = await allMessages(client, sessionID)
  signal?.throwIfAborted()
  const summary = latestCompletedCompaction(messages)
  if (event.type === "session.compaction.ended") {
    if (summary?.id !== requestID || summary.id === previous?.id) {
      throw new Error("Compaction did not create the requested completed summary")
    }
    return { messages, summary }
  }

  // Events are session-wide. Only fall back if this particular manual request has a durable failure.
  const attempt = messages.find((entry) => entry.id === requestID)
  if (
    (event.data.inputID !== undefined && event.data.inputID !== requestID) ||
    attempt?.type !== "compaction" || attempt.status !== "failed" ||
    !summary || summary.id !== previous?.id
  ) {
    throw new Error(`OpenCode compaction failed: ${event.data.error.message}. Could not verify the failed refresh and its previous summary; nothing was deleted`)
  }
  if (attempt.error.type === "compaction.interrupted") {
    throw new Error(`OpenCode compaction failed: ${attempt.error.message}`)
  }
  return { messages, summary, refreshFailure: attempt.error.message }
}

async function assertIdle(client: ArchiveClient, sessionID: string): Promise<void> {
  const active = await client.session.active()
  if (active[sessionID] !== undefined) throw new Error("Session is still active; wait for it to become idle")
}

export async function prepareArchive(client: ArchiveClient, sourceID: string, signal?: AbortSignal): Promise<PreparedArchive> {
  let source: SessionInfo
  try {
    source = await client.session.get({ sessionID: sourceID })
  } catch (error) {
    throw new Error(`Could not load session: ${message(error)}`)
  }
  if (source.parentID) throw new Error("Archive the root session, not a child session")
  await assertIdle(client, sourceID)
  const { messages, summary, refreshFailure } = await selectSummary(client, sourceID, signal)
  signal?.throwIfAborted()
  const failure = refreshFailure === undefined ? "" : `Refresh failed: ${refreshFailure}. `
  const problem = summaryProblem(summary)
  if (problem) throw new Error(`${failure}${problem}; nothing was deleted`)

  const summaryIndex = messages.findIndex((entry) => entry.id === summary.id)
  if (summaryIndex < 0) throw new Error("Compaction summary is missing from the message list")
  const keepID = summary.metadata?.keepID
  let keepStart = summaryIndex
  if (keepID !== undefined) {
    const index = messages.findIndex((entry) => entry.id === keepID)
    if (index < 0 || index >= summaryIndex) {
      throw new Error(`${failure}Cannot verify the compaction keepID; nothing was deleted`)
    }
    keepStart = index
  }
  if (refreshFailure !== undefined && keepStart === 0) {
    throw new Error(`${failure}Nothing precedes the previous summary's keep boundary; nothing was deleted.`)
  }
  const kept = messages.slice(keepStart)
  const keepMessageIDs = kept.map((entry) => entry.id)
  const deleteMessageIDs = messages.slice(0, keepStart).map((entry) => entry.id)

  const children = refreshFailure === undefined ? await allChildren(client, sourceID) : []
  const agentChildIDs = children.filter((child) => isAgentChild(child, sourceID, messages)).map((child) => child.id)
  const known = new Set(agentChildIDs)
  const orphanChildIDs = children
    .filter((child) => !known.has(child.id) && isOrphanSubagent(child, sourceID))
    .map((child) => child.id)

  return {
    sourceID,
    source,
    summaryID: summary.id,
    keepMessageIDs,
    deleteMessageIDs,
    agentChildIDs,
    orphanChildIDs,
    summaryChars: summary.summary.length,
    fallbackNote: refreshFailure === undefined
      ? undefined
      : `${failure}Using the previous summary; newer messages are not summarized and all children are kept.`,
  }
}

export function planArchivePurge(database: SqliteDatabase, prepared: PreparedArchive): HistoryPurge {
  const purge = prepareHistoryPurge(database, prepared.sourceID, prepared.summaryID, prepared.fallbackNote !== undefined)
  const newestID = prepared.keepMessageIDs.at(-1)
  if (
    !purge || purge.keepStartID !== prepared.keepMessageIDs[0] ||
    purge.messages !== prepared.deleteMessageIDs.length ||
    !newestID || !hasMessage(database, prepared.sourceID, newestID)
  ) {
    throw new Error("OpenCode and the local database disagree on the compaction boundary; nothing was deleted")
  }
  return purge
}

export async function applyArchive(
  client: ArchiveClient,
  database: SqliteDatabase,
  prepared: PreparedArchive,
  purge: HistoryPurge,
  keepChildren = false,
): Promise<void> {
  await assertIdle(client, prepared.sourceID)
  purgeHistory(database, purge, { requireCurrent: !purge.prefixOnly })
  const skipChildren = keepChildren || purge.prefixOnly
  if (!skipChildren) await removeArchiveChildren(client, prepared)
  await verifyArchive(client, prepared, purge.keepStartID, { skipChildren })
  checkpoint(database)
}

export async function removeArchiveChildren(client: ArchiveClient, prepared: PreparedArchive): Promise<void> {
  const childIDs = [...prepared.agentChildIDs, ...prepared.orphanChildIDs]
  await each(childIDs, CHILD_CONCURRENCY, async (sessionID) => {
    try {
      await client.session.remove({ sessionID })
    } catch (error) {
      throw new Error(`Could not delete child session ${sessionID}: ${message(error)}`)
    }
  })
}

export async function verifyArchive(
  client: ArchiveClient,
  prepared: PreparedArchive,
  keepStartID: string = prepared.keepMessageIDs[0] ?? prepared.summaryID,
  options: { skipChildren?: boolean } = {},
): Promise<void> {
  const after = await allMessages(client, prepared.sourceID)
  const start = after.findIndex((entry) => entry.id === keepStartID)
  if (start < 0) throw new Error(`OpenCode no longer returns the kept message ${keepStartID}`)
  if (start > 0) {
    const survivors = after.slice(0, start).map((entry) => entry.id)
    throw new Error(`OpenCode did not delete: ${survivors.join(", ")}`)
  }
  if (!after.some((entry) => entry.id === prepared.summaryID)) {
    throw new Error(`OpenCode no longer returns the compaction summary ${prepared.summaryID}`)
  }
  if (prepared.fallbackNote !== undefined) {
    const kept = new Set(after.map((entry) => entry.id))
    if (prepared.keepMessageIDs.some((id) => !kept.has(id))) throw new Error("OpenCode no longer returns the entire retained history")
    return
  }
  if (options.skipChildren === true) return

  const remaining = new Set((await allChildren(client, prepared.sourceID)).map((child) => child.id))
  const children = [...prepared.agentChildIDs, ...prepared.orphanChildIDs].filter((id) => remaining.has(id))
  if (children.length > 0) throw new Error(`OpenCode did not delete child session: ${children.join(", ")}`)
}
