import type {
  OpenCodeEvent,
  SessionInfo,
  SessionInboxCompaction,
  SessionMessageAssistant,
  SessionMessageCompactionCompleted,
  SessionMessageCompactionFailed,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client"
import { describe, expect, it } from "vitest"
import { prepareArchive, removeArchiveChildren, verifyArchive, type ArchiveClient } from "../src/archive.js"

function sessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "ses_source",
    projectID: "prj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/tmp/archive-test" },
    ...overrides,
  }
}

const source = sessionInfo({ id: "ses_source", title: "Original" })

const user: SessionMessageUser = {
  id: "msg_user",
  time: { created: 1 },
  type: "user",
  text: "Work",
}

const taskAssistant: SessionMessageAssistant = {
  id: "msg_task",
  time: { created: 1 },
  type: "assistant",
  agent: "build",
  model: { id: "gpt-test", providerID: "openai" },
  content: [{
    type: "tool",
    id: "tool_task",
    name: "task",
    state: {
      status: "completed",
      input: { prompt: "probe it", description: "probe", subagent_type: "explore" },
      content: [{ type: "text", text: "done" }],
      metadata: { sessionId: "ses_child", parentSessionId: "ses_source" },
    },
    time: { created: 1, completed: 2 },
  }],
  finish: "tool-calls",
}

const keepUser: SessionMessageUser = {
  id: "msg_keep",
  time: { created: 1 },
  type: "user",
  text: "Keep this",
}

const tailAssistant: SessionMessageAssistant = {
  id: "msg_tail",
  time: { created: 1 },
  type: "assistant",
  agent: "build",
  model: { id: "gpt-test", providerID: "openai" },
  content: [],
  finish: "stop",
}

function compaction(keepID?: string): SessionMessageCompactionCompleted {
  return {
    id: "msg_compact",
    time: { created: 3 },
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "Concise summary",
    metadata: keepID === undefined ? undefined : { keepID },
  }
}

function childSession(id: string, agent: string, title: string): SessionInfo {
  return sessionInfo({ id, parentID: source.id, agent, title })
}

const failedAttempt: SessionMessageCompactionFailed = {
  type: "compaction", id: "msg_failed", time: { created: 4 }, status: "failed", reason: "manual",
  error: { type: "compaction.failed", message: "Compaction produced no summary" },
}
const newerUser: SessionMessageUser = { ...user, id: "msg_new_user" }

type FakeOptions = {
  precompacted?: boolean
  keepID?: string
  active?: boolean
  children?: SessionInfo[]
  pageSize?: number
  removeChildren?: boolean
  following?: SessionMessageInfo[]
  refreshFailure?: SessionMessageCompactionFailed["error"]
}

function client(options: FakeOptions = {}): {
  api: ArchiveClient
  compactCalls: () => number
  prune: () => void
} {
  const children = options.children ?? []
  const removed = new Set<string>()
  let summary = options.precompacted ? compaction(options.keepID) : undefined
  let pruned = false
  let compactCalls = 0
  let ended: OpenCodeEvent | undefined

  const entries: SessionMessageInfo[] = [user]
  if (options.keepID !== undefined) entries.push(keepUser, tailAssistant)
  entries.push(taskAssistant)
  if (summary) entries.push(summary)
  entries.push(...(options.following ?? []))

  const messages = (): SessionMessageInfo[] => {
    if (pruned && summary) {
      const keepID = summary.metadata?.keepID
      const index = entries.findIndex((entry) => entry.id === (keepID ?? summary?.id))
      return entries.slice(index)
    }
    return entries
  }

  const chunks = (entries: SessionMessageInfo[]): SessionMessageInfo[][] => {
    if (!options.pageSize) return [entries]
    const result: SessionMessageInfo[][] = []
    for (let index = 0; index < entries.length; index += options.pageSize) {
      result.push(entries.slice(index, index + options.pageSize))
    }
    return result
  }

  const api: ArchiveClient = {
    session: {
      get: async ({ sessionID }) => {
        if (sessionID === source.id) return source
        const child = children.find((entry) => entry.id === sessionID)
        if (child && !removed.has(sessionID)) return child
        throw new Error("not found")
      },
      list: async () => ({ data: children.filter((child) => !removed.has(child.id)), cursor: { next: null } }),
      active: async () => (options.active ? { [source.id]: { type: "running" } } : {}),
      compact: async () => {
        compactCalls += 1
        const id = summary ? "msg_refresh" : "msg_compact"
        const data = { sessionID: source.id, reason: "manual" }
        if (options.refreshFailure) {
          entries.push({ ...failedAttempt, id, error: options.refreshFailure })
          ended = { type: "session.compaction.failed", data: { ...data, inputID: id, error: options.refreshFailure } } as OpenCodeEvent
        } else {
          summary = { ...compaction(options.keepID), id }
          entries.push(summary)
          ended = { type: "session.compaction.ended", data } as OpenCodeEvent
        }
        return { id, sessionID: source.id } as SessionInboxCompaction
      },
      remove: async ({ sessionID }) => {
        if (options.removeChildren === false) return
        removed.add(sessionID)
      },
    },
    message: {
      list: async (input) => {
        const pages = chunks(messages())
        const index = input.cursor === undefined ? 0 : Number(input.cursor)
        const data = pages[index] ?? []
        const next = index + 1 < pages.length ? String(index + 1) : null
        return { data, cursor: { next } }
      },
    },
    event: {
      subscribe: ((requestOptions) => (async function* () {
        requestOptions?.onActivity?.()
        for (let spins = 0; spins < 5_000; spins += 1) {
          if (requestOptions?.signal?.aborted) throw new Error("aborted")
          if (ended !== undefined) {
            const event = ended
            ended = undefined
            yield event
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      })()) as ArchiveClient["event"]["subscribe"],
    },
  }
  return {
    api,
    compactCalls: () => compactCalls,
    prune: () => {
      pruned = true
    },
  }
}

describe("archive workflow", () => {
  it("keeps only the compaction and deletes other messages and agent children", async () => {
    const { api } = client({ children: [childSession("ses_child", "explore", "probe (@explore subagent)")] })
    const prepared = await prepareArchive(api, source.id)
    expect(prepared.summaryID).toBe("msg_compact")
    expect(prepared.keepMessageIDs).toEqual(["msg_compact"])
    expect(prepared.deleteMessageIDs).toEqual([user.id, taskAssistant.id])
    expect(prepared.agentChildIDs).toEqual(["ses_child"])
    expect(prepared.orphanChildIDs).toEqual([])
    expect(prepared.summaryChars).toBe("Concise summary".length)
  })

  it("keeps the keepID tail and everything after the compaction", async () => {
    const { api, compactCalls } = client({ precompacted: true, keepID: keepUser.id })
    const prepared = await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(0)
    expect(prepared.summaryID).toBe("msg_compact")
    expect(prepared.keepMessageIDs).toEqual([keepUser.id, tailAssistant.id, taskAssistant.id, "msg_compact"])
    expect(prepared.deleteMessageIDs).toEqual([user.id])
  })

  it("reuses an existing up-to-date compaction without re-compacting", async () => {
    const { api, compactCalls } = client({ precompacted: true })
    await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(0)
  })

  it("compacts when there is no summary yet", async () => {
    const { api, compactCalls } = client()
    await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(1)
  })

  it("keeps a trailing failed attempt without invalidating the completed summary", async () => {
    const { api, compactCalls } = client({ precompacted: true, following: [failedAttempt] })
    const plan = await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(0)
    expect(plan.keepMessageIDs).toEqual(["msg_compact", failedAttempt.id])
    expect(plan.fallbackNote).toBeUndefined()
  })

  it("refreshes once when there is newer conversation even if a historical attempt failed", async () => {
    const { api, compactCalls } = client({ precompacted: true, following: [newerUser, failedAttempt] })
    const plan = await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(1)
    expect(plan.summaryID).toBe("msg_refresh")
    expect(plan.fallbackNote).toBeUndefined()
  })

  it("prunes only the previous prefix on a confirmed refresh failure and leaves children alone", async () => {
    const child = childSession("ses_child", "explore", "probe (@explore subagent)")
    const { api, compactCalls, prune } = client({
      precompacted: true, keepID: keepUser.id, children: [child], following: [newerUser, failedAttempt],
      refreshFailure: failedAttempt.error, pageSize: 2,
    })
    const plan = await prepareArchive(api, source.id)
    expect(compactCalls()).toBe(1)
    expect(plan.fallbackNote).toContain(failedAttempt.error.message)
    expect(plan.deleteMessageIDs).toEqual([user.id])
    expect(plan.keepMessageIDs).toEqual([keepUser.id, tailAssistant.id, taskAssistant.id, "msg_compact", newerUser.id, failedAttempt.id, "msg_refresh"])
    expect([...plan.agentChildIDs, ...plan.orphanChildIDs]).toEqual([])
    prune()
    await verifyArchive(api, plan)
    expect(await api.session.get({ sessionID: child.id })).toEqual(child)
  })

  it("requires a successful retry if only failed attempts exist", async () => {
    const retry = client({ following: [failedAttempt] })
    expect((await prepareArchive(retry.api, source.id)).summaryID).toBe("msg_compact")
    expect(retry.compactCalls()).toBe(1)
    const failure = client({ following: [failedAttempt], refreshFailure: failedAttempt.error })
    await expect(prepareArchive(failure.api, source.id)).rejects.toThrow(failedAttempt.error.message)
    expect(failure.compactCalls()).toBe(1)
  })

  it("reports why the refresh failed when the previous keepID is unusable", async () => {
    const { api } = client({ precompacted: true, keepID: "msg_missing", following: [newerUser], refreshFailure: failedAttempt.error })
    await expect(prepareArchive(api, source.id)).rejects.toThrow(/Compaction produced no summary.*keepID.*nothing was deleted/)
  })

  it("reports the failed refresh even when the previous prefix is already gone", async () => {
    const { api, compactCalls } = client({ precompacted: true, keepID: user.id, following: [newerUser], refreshFailure: failedAttempt.error })
    await expect(prepareArchive(api, source.id)).rejects.toThrow(/Compaction produced no summary.*Nothing precedes.*nothing was deleted/)
    expect(compactCalls()).toBe(1)
  })

  it("does not fall back on transport errors, interruptions or another request's failure", async () => {
    const options = { precompacted: true, following: [newerUser], refreshFailure: failedAttempt.error }
    const offline = client(options).api
    offline.session.compact = async () => { throw new Error("offline") }
    await expect(prepareArchive(offline, source.id)).rejects.toThrow("offline")
    const interrupted = client({ ...options, refreshFailure: { type: "compaction.interrupted", message: "Interrupted" } })
    await expect(prepareArchive(interrupted.api, source.id)).rejects.toThrow("Interrupted")
    const mismatch = client(options).api
    const compact = mismatch.session.compact
    mismatch.session.compact = async (...args) => ({ ...await compact(...args), id: "msg_different" })
    await expect(prepareArchive(mismatch, source.id)).rejects.toThrow("verify the failed refresh")
  })

  it("reads messages across pages", async () => {
    const { api } = client({ pageSize: 1, precompacted: true })
    const prepared = await prepareArchive(api, source.id)
    expect(prepared.deleteMessageIDs).toEqual([user.id, taskAssistant.id])
  })

  it("does not treat a non-task child as deletable", async () => {
    const { api } = client({ children: [childSession("ses_manual", "build", "Manual child")] })
    const prepared = await prepareArchive(api, source.id)
    expect(prepared.agentChildIDs).toEqual([])
    expect(prepared.orphanChildIDs).toEqual([])
  })

  it("deletes orphaned subagent children that lost their task evidence", async () => {
    const { api } = client({
      children: [
        childSession("ses_child", "explore", "probe (@explore subagent)"),
        childSession("ses_orphan", "general", "Loose end (@general subagent)"),
      ],
    })
    const prepared = await prepareArchive(api, source.id)
    expect(prepared.agentChildIDs).toEqual(["ses_child"])
    expect(prepared.orphanChildIDs).toEqual(["ses_orphan"])
  })

  it("refuses a child session", async () => {
    const { api } = client()
    const child = childSession("ses_child_source", "explore", "child")
    const clientWithChild: ArchiveClient = {
      ...api,
      session: { ...api.session, get: async () => ({ ...child, parentID: "ses_root" }) },
    }
    await expect(prepareArchive(clientWithChild, "ses_child_source")).rejects.toThrow("child session")
  })

  it("refuses an active session", async () => {
    const { api } = client({ active: true })
    await expect(prepareArchive(api, source.id)).rejects.toThrow("still active")
  })

  it("removes children and verifies the archive", async () => {
    const { api, prune } = client({ children: [childSession("ses_child", "explore", "probe (@explore subagent)")] })
    const prepared = await prepareArchive(api, source.id)
    await removeArchiveChildren(api, prepared)
    prune()
    await expect(verifyArchive(api, prepared)).resolves.toBeUndefined()
  })

  it("verifies the keepID boundary and preserves the tail", async () => {
    const { api, prune } = client({ precompacted: true, keepID: keepUser.id })
    const prepared = await prepareArchive(api, source.id)
    prune()
    await expect(verifyArchive(api, prepared, keepUser.id)).resolves.toBeUndefined()
  })

  it("reports messages before the keepID boundary as survivors", async () => {
    const { api } = client({ precompacted: true, keepID: keepUser.id })
    const prepared = await prepareArchive(api, source.id)
    await expect(verifyArchive(api, prepared, keepUser.id)).rejects.toThrow("OpenCode did not delete")
  })

  it("reports a surviving child session", async () => {
    const { api, prune } = client({
      children: [childSession("ses_child", "explore", "probe (@explore subagent)")],
      removeChildren: false,
    })
    const prepared = await prepareArchive(api, source.id)
    await removeArchiveChildren(api, prepared)
    prune()
    await expect(verifyArchive(api, prepared)).rejects.toThrow("did not delete child session")
  })

  it("reports messages that survived the purge", async () => {
    const { api } = client()
    const prepared = await prepareArchive(api, source.id)
    await expect(verifyArchive(api, prepared)).rejects.toThrow("OpenCode did not delete")
  })
})
