const CONTENT_TYPES = new Set(["user", "assistant", "synthetic", "shell", "skill"])

/** Used by both the API workflow and the SQLite dry-run. A failed attempt adds no conversation. */
export function changesSummary(type: string, status?: unknown): boolean {
  return type === "compaction" ? status !== "failed" : CONTENT_TYPES.has(type)
}

export function summaryProblem(data: {
  summary?: unknown
  native?: { messages?: unknown }
  providerContext?: unknown
}): string | undefined {
  if (data.native?.messages != null || data.providerContext != null) {
    return "Provider-native compaction needs the original history when switching models"
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) return "Compaction has no text summary"
  return undefined
}
