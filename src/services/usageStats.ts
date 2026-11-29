import type { MessageUsage } from './api/types.js'
import type { UsageRecord } from './usage.js'

export const inputTokens = (usage: MessageUsage) =>
  usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens

export const summarizeUsage = (records: readonly UsageRecord[]) => {
  const totals = {
    requests: records.length,
    reported: 0,
    provisional: 0,
    provisionalInput: 0,
    input: 0,
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
    thinkingReported: 0,
    searches: 0,
    fetches: 0,
    toolSearches: 0,
  }
  for (const record of records) {
    const { usage } = record
    if (!usage) {
      continue
    }
    if (!record.finalUsage) {
      totals.provisional++
      totals.provisionalInput += inputTokens(usage)
      continue
    }
    totals.reported++
    totals.input += inputTokens(usage)
    totals.uncached += usage.input_tokens
    totals.cacheRead += usage.cache_read_input_tokens
    totals.cacheWrite += usage.cache_creation_input_tokens
    totals.output += usage.output_tokens
    const thinking = usage.output_tokens_details?.thinking_tokens
    if (thinking !== undefined) {
      totals.thinking += thinking
      totals.thinkingReported++
    }
    totals.searches += usage.server_tool_use?.web_search_requests ?? 0
    totals.fetches += usage.server_tool_use?.web_fetch_requests ?? 0
    totals.toolSearches += usage.server_tool_use?.tool_search ?? 0
  }
  return {
    ...totals,
    missing: totals.requests - totals.reported - totals.provisional,
    total: totals.input + totals.output,
    cacheRate: totals.input ? totals.cacheRead / totals.input : null,
  }
}

const csvCell = (value: number | string | undefined) => {
  if (typeof value !== 'string') {
    return value ?? ''
  }
  const safe = /^[=+@\-\t\r\n]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}

export const usageCsv = (records: readonly UsageRecord[]) => {
  const header = [
    'started_at', 'session_id', 'message_id', 'request_id', 'model', 'action', 'status', 'usage_stage',
    'total_tokens', 'input_tokens', 'uncached_input_tokens', 'cache_read_input_tokens',
    'cache_creation_input_tokens', 'output_tokens', 'thinking_tokens', 'web_search_requests',
    'web_fetch_requests', 'tool_search',
  ]
  const rows = records.map((record) => {
    const usage = record.usage
    const final = record.finalUsage ? usage : undefined
    return [
      new Date(record.startedAt).toISOString(), record.sessionId, record.messageId, record.id,
      record.model, record.action, record.status, usage ? record.finalUsage ? 'final' : 'initial' : 'missing',
      final ? inputTokens(final) + final.output_tokens : undefined,
      usage && inputTokens(usage), usage?.input_tokens, usage?.cache_read_input_tokens,
      usage?.cache_creation_input_tokens, final?.output_tokens,
      final?.output_tokens_details?.thinking_tokens, final?.server_tool_use?.web_search_requests,
      final?.server_tool_use?.web_fetch_requests, final?.server_tool_use?.tool_search,
    ].map(csvCell).join(',')
  })
  return [header.join(','), ...rows].join('\r\n')
}

export const groupUsage = (records: readonly UsageRecord[], keyOf: (record: UsageRecord) => string) => {
  const groups = new Map<string, UsageRecord[]>()
  for (const record of records) {
    const key = keyOf(record)
    const group = groups.get(key) ?? []
    group.push(record)
    groups.set(key, group)
  }
  return Array.from(groups, ([key, group]) => ({ key, totals: summarizeUsage(group) }))
}
