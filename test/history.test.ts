import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { describe, expect, it } from "vitest"
import {
  hasMessage,
  inspectHistory,
  openLocalDatabase,
  prepareHistoryPurge,
  purgeHistory,
  resolveDatabasePath,
  type SqlValue,
  type SqliteDatabase,
} from "../src/history.js"

function sqlite(): SqliteDatabase {
  const database = new DatabaseSync(":memory:")
  database.exec(`
    CREATE TABLE session_message (
      id text PRIMARY KEY,
      session_id text NOT NULL,
      seq integer NOT NULL,
      type text NOT NULL,
      data text NOT NULL
    );
    CREATE TABLE session_part (
      message_id text NOT NULL,
      session_id text NOT NULL,
      ordinal integer NOT NULL,
      type text NOT NULL,
      data text NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
    CREATE TABLE message (
      id text PRIMARY KEY,
      session_id text NOT NULL,
      data text NOT NULL
    );
    CREATE TABLE part (
      id text PRIMARY KEY,
      message_id text NOT NULL,
      session_id text NOT NULL,
      data text NOT NULL
    );
    CREATE TABLE event (
      id text PRIMARY KEY,
      aggregate_id text NOT NULL,
      seq integer NOT NULL,
      type text NOT NULL,
      data text NOT NULL
    );
  `)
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

function seedMessages(database: SqliteDatabase, sessionID: string, entries: Array<[number, string, string]>) {
  for (const [seq, id, data] of entries) {
    database.run(
      "INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, 'assistant', ?)",
      id,
      sessionID,
      seq,
      data,
    )
  }
}

function seedMessage(
  database: SqliteDatabase,
  sessionID: string,
  seq: number,
  id: string,
  type: string,
  data: string,
) {
  database.run(
    "INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, ?, ?)",
    id,
    sessionID,
    seq,
    type,
    data,
  )
}

function snapshot(keepID: string) {
  return JSON.stringify({ status: "completed", summary: "kept summary", metadata: { keepID } })
}

function recentSnapshot(recent: string) {
  return JSON.stringify({ status: "completed", summary: "kept summary", recent })
}

function plainSnapshot() {
  return JSON.stringify({ status: "completed", summary: "kept summary" })
}

function seedLegacy(database: SqliteDatabase, sessionID: string, messageID: string) {
  database.run("INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)", messageID, sessionID, "legacy message")
  database.run(
    "INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, ?, ?)",
    `part_${messageID}`,
    messageID,
    sessionID,
    "legacy part",
  )
}

function seedSessionPart(
  database: SqliteDatabase,
  sessionID: string,
  messageID: string,
  ordinal: number,
  data: string,
) {
  database.run(
    "INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, 'text', ?)",
    messageID,
    sessionID,
    ordinal,
    data,
  )
}

function seedEvents(database: SqliteDatabase, aggregateID: string, entries: Array<[number, string]>) {
  for (const [seq, data] of entries) {
    database.run(
      "INSERT INTO event (id, aggregate_id, seq, type, data) VALUES (?, ?, ?, 'test', ?)",
      `evt_${aggregateID}_${seq}`,
      aggregateID,
      seq,
      data,
    )
  }
}

function seqs(database: SqliteDatabase, sessionID: string): number[] {
  return database
    .query("SELECT seq FROM session_message WHERE session_id = ? ORDER BY seq")
    .all(sessionID)
    .map((entry) => entry.seq as number)
}

function eventSeqs(database: SqliteDatabase, aggregateID: string): number[] {
  return database
    .query("SELECT seq FROM event WHERE aggregate_id = ? ORDER BY seq")
    .all(aggregateID)
    .map((entry) => entry.seq as number)
}

describe("history purge", () => {
  it("keeps the keepID tail, the compaction, and messages after it", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [
      [0, "msg_old", "x".repeat(200)],
      [1, "msg_keep", "keep"],
      [2, "msg_tail", "tail"],
    ])
    seedMessage(database, "ses_1", 3, "msg_compact", "compaction", snapshot("msg_keep"))
    seedMessage(database, "ses_1", 4, "msg_after", "user", "y".repeat(50))
    seedLegacy(database, "ses_1", "legacy_1")
    seedSessionPart(database, "ses_1", "msg_old", 0, "old part")
    seedSessionPart(database, "ses_1", "msg_keep", 0, "kept part")
    seedEvents(database, "ses_1", [
      [0, JSON.stringify({ messageID: "msg_old" })],
      [1, JSON.stringify({ messageID: "msg_keep" })],
      [2, JSON.stringify({ messageID: "msg_compact" })],
      [3, JSON.stringify({ messageID: "msg_after" })],
    ])

    const purge = prepareHistoryPurge(database, "ses_1", "msg_compact")
    expect(purge).toMatchObject({
      sessionID: "ses_1",
      compactionID: "msg_compact",
      boundarySeq: 1,
      keepStartID: "msg_keep",
      strategy: "keep-tail",
      messages: 1,
      tailMessages: 2,
      parts: 1,
      events: 1,
      eventBoundarySeq: 1,
      legacyMessages: 1,
      legacyParts: 1,
    })
    expect(purge?.bytes).toBeGreaterThan(200)

    purgeHistory(database, purge!)
    expect(seqs(database, "ses_1")).toEqual([1, 2, 3, 4])
    expect(eventSeqs(database, "ses_1")).toEqual([1, 2, 3])
    expect(database.query("SELECT COUNT(*) AS count FROM message WHERE session_id = 'ses_1'").all()[0]?.count).toBe(0)
    expect(database.query("SELECT COUNT(*) AS count FROM part WHERE session_id = 'ses_1'").all()[0]?.count).toBe(0)
    expect(
      database.query("SELECT message_id FROM session_part WHERE session_id = 'ses_1' ORDER BY message_id").all().map((entry) => entry.message_id),
    ).toEqual(["msg_keep"])

    const again = prepareHistoryPurge(database, "ses_1", "msg_compact")
    expect(again).toMatchObject({
      messages: 0,
      parts: 0,
      events: 0,
      bytes: 0,
      legacyMessages: 0,
      legacyParts: 0,
      tailMessages: 2,
    })
  })

  it("keeps an embedded recent transcript and removes older messages", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [[0, "msg_old", "old"]])
    seedMessage(database, "ses_1", 1, "msg_compact", "compaction", recentSnapshot("recent conversation"))
    seedMessage(database, "ses_1", 2, "msg_after", "user", "after")
    seedEvents(database, "ses_1", [
      [0, JSON.stringify({ messageID: "msg_old" })],
      [1, JSON.stringify({ messageID: "msg_compact" })],
      [2, JSON.stringify({ messageID: "msg_after" })],
    ])

    const purge = prepareHistoryPurge(database, "ses_1", "msg_compact")
    expect(purge).toMatchObject({
      boundarySeq: 1,
      keepStartID: "msg_compact",
      strategy: "embedded-recent",
      messages: 1,
      tailMessages: 0,
      embeddedRecentBytes: "recent conversation".length,
      events: 1,
      eventBoundarySeq: 1,
    })

    purgeHistory(database, purge!)
    expect(seqs(database, "ses_1")).toEqual([1, 2])
    expect(eventSeqs(database, "ses_1")).toEqual([1, 2])
    const kept = database.query("SELECT data FROM session_message WHERE id = 'msg_compact'").all()[0]?.data as string
    expect(JSON.parse(kept).recent).toBe("recent conversation")
  })

  it("keeps only the summary and newer messages when the compaction has no tail metadata", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [[0, "msg_old", "old"]])
    seedMessage(database, "ses_1", 1, "msg_compact", "compaction", plainSnapshot())
    seedMessage(database, "ses_1", 2, "msg_after", "assistant", "after")

    const purge = prepareHistoryPurge(database, "ses_1", "msg_compact")
    expect(purge).toMatchObject({
      boundarySeq: 1,
      keepStartID: "msg_compact",
      strategy: "summary-only",
      messages: 1,
      tailMessages: 0,
      embeddedRecentBytes: 0,
    })

    purgeHistory(database, purge!)
    expect(seqs(database, "ses_1")).toEqual([1, 2])
  })

  it("leaves other sessions and aggregates alone", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [
      [0, "msg_old", "old"],
      [1, "msg_keep", "keep"],
    ])
    seedMessage(database, "ses_1", 2, "msg_compact", "compaction", plainSnapshot())
    seedMessages(database, "ses_2", [
      [0, "msg_other", "other"],
      [1, "msg_other_compact", "compact"],
    ])
    seedEvents(database, "ses_2", [[0, JSON.stringify({ messageID: "msg_other_compact" })]])

    purgeHistory(database, prepareHistoryPurge(database, "ses_1", "msg_compact")!)
    expect(seqs(database, "ses_1")).toEqual([2])
    expect(seqs(database, "ses_2")).toEqual([0, 1])
    expect(eventSeqs(database, "ses_2")).toEqual([0])
  })

  it("skips sessions without the compaction message", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [[0, "msg_old", "old"]])
    expect(prepareHistoryPurge(database, "ses_1", "msg_missing")).toBeUndefined()
    expect(prepareHistoryPurge(database, "ses_1", "")).toBeUndefined()
  })

  it("reports the stored message and inspection state", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [
      [0, "msg_old", "old"],
      [1, "msg_keep", "keep"],
    ])
    seedMessage(database, "ses_1", 2, "msg_compact", "compaction", snapshot("msg_keep"))
    seedMessage(database, "ses_1", 3, "msg_after", "user", "after")

    expect(hasMessage(database, "ses_1", "msg_compact")).toBe(true)
    expect(hasMessage(database, "ses_1", "msg_missing")).toBe(false)

    expect(inspectHistory(database, "ses_1")).toMatchObject({
      totalMessages: 4,
      compactionID: "msg_compact",
      strategy: "keep-tail",
      current: false,
      needsCompaction: true,
      deletableMessages: 1,
      tailMessages: 1,
      clean: false,
    })

    purgeHistory(database, prepareHistoryPurge(database, "ses_1", "msg_compact")!)
    expect(inspectHistory(database, "ses_1")).toMatchObject({
      totalMessages: 3,
      current: false,
      needsCompaction: true,
      deletableMessages: 0,
      tailMessages: 1,
      clean: false,
    })
  })

  it("marks a current, already-pruned session as clean", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [[0, "msg_keep", "keep"]])
    seedMessage(database, "ses_1", 1, "msg_compact", "compaction", snapshot("msg_keep"))
    expect(inspectHistory(database, "ses_1")).toMatchObject({
      current: true,
      needsCompaction: false,
      deletableMessages: 0,
      clean: true,
    })
  })

  it("marks a session without a compaction as needing one", () => {
    const database = sqlite()
    seedMessages(database, "ses_1", [[0, "msg_old", "old"]])
    expect(inspectHistory(database, "ses_1")).toMatchObject({
      totalMessages: 1,
      needsCompaction: true,
      deletableMessages: 1,
      clean: false,
    })
  })
})

describe("database path", () => {
  it("uses the OpenCode data directory by default", () => {
    expect(resolveDatabasePath({}, "/home/user")).toBe("/home/user/.local/share/opencode/opencode.db")
  })

  it("honours XDG_DATA_HOME", () => {
    expect(resolveDatabasePath({ XDG_DATA_HOME: "/data" }, "/home/user")).toBe("/data/opencode/opencode.db")
  })

  it("honours OPENCODE_DB, absolute and relative", () => {
    expect(resolveDatabasePath({ OPENCODE_DB: "/tmp/custom.db" }, "/home/user")).toBe("/tmp/custom.db")
    expect(resolveDatabasePath({ OPENCODE_DB: "custom.db" }, "/home/user")).toBe("/home/user/.local/share/opencode/custom.db")
    expect(resolveDatabasePath({ OPENCODE_DB: ":memory:" }, "/home/user")).toBeUndefined()
  })

  it("reports a reason when the database file is missing", async () => {
    const result = await openLocalDatabase("/nonexistent/opencode.db")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("not found")
  })
})
