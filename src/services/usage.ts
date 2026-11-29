import { create } from 'zustand'
import type { MessageStreamEvent, MessageUsage } from './api/types.js'
import { readJson, reportStorageError, withStorage, writeJson } from './opfs.js'

export type UsageAction = 'send' | 'edit' | 'regenerate' | 'continue' | 'retry'
export type UsageStatus = 'unconfirmed' | 'completed' | 'stopped' | 'interrupted' | 'failed'

export type UsageRecord = {
  id: string
  sessionId: string
  messageId: string
  startedAt: number
  model: string
  action: UsageAction
  status: UsageStatus
  usage?: MessageUsage
  finalUsage?: true
}

export const captureUsage = (record: UsageRecord, event: MessageStreamEvent): UsageRecord => {
  if (event.type === 'message_start' && !record.finalUsage) {
    return {
      ...record,
      model: typeof event.message.model === 'string' && event.message.model
        ? event.message.model : record.model,
      usage: event.message.usage ?? record.usage,
    }
  }
  if (event.type === 'message_delta' && event.usage) {
    return { ...record, usage: event.usage, finalUsage: true }
  }
  return record
}

const RESET = 'cleared-at.json'
const dayFile = (startedAt: number) => new Date(startedAt).toISOString().slice(0, 10) + '.json'
const isDayFile = (name: string) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)
const usageDirectory = (root: FileSystemDirectoryHandle) =>
  root.getDirectoryHandle('usage', { create: true })
const readDay = async (directory: FileSystemDirectoryHandle, name: string) =>
  (await readJson<UsageRecord[]>(directory, name)) ?? []
const readReset = async (directory: FileSystemDirectoryHandle) =>
  (await readJson<number>(directory, RESET)) ?? 0

export const useUsageStorage = create(() => ({ revision: 0, failed: false }))
const pending = new Map<string, UsageRecord>()
let writing: Promise<void> | undefined

export const hasPendingUsageWrites = () => writing !== undefined

export const flushUsage = (): Promise<void> => {
  if (writing) {
    return writing
  }
  if (!pending.size) {
    return Promise.resolve()
  }

  const batch = [...pending.values()]
  let saved = false
  writing = withStorage('usage', async (root) => {
    const directory = await usageDirectory(root)
    const clearedAt = await readReset(directory)
    const days = new Map<string, UsageRecord[]>()
    for (const record of batch) {
      if (record.startedAt <= clearedAt) {
        continue
      }
      const name = dayFile(record.startedAt)
      const updates = days.get(name) ?? []
      updates.push(record)
      days.set(name, updates)
    }
    for (const [name, updates] of days) {
      const records = new Map((await readDay(directory, name)).map((record) => [record.id, record]))
      for (const record of updates) {
        records.set(record.id, record)
      }
      await writeJson(directory, name, [...records.values()])
    }
  }).then(() => {
    saved = true
    for (const record of batch) {
      if (pending.get(record.id) === record) {
        pending.delete(record.id)
      }
    }
    useUsageStorage.setState(({ revision }) => ({ revision: revision + 1, failed: false }))
  }).catch((error: unknown) => {
    reportStorageError('save token usage')(error)
    useUsageStorage.setState({ failed: true })
  }).finally(() => {
    writing = undefined
    if (saved && pending.size) {
      void flushUsage()
    }
  })
  return writing
}

export const recordUsage = (record: UsageRecord) => {
  pending.set(record.id, record)
  void flushUsage()
}

export const loadUsage = () => withStorage('usage', async (root) => {
  const directory = await usageDirectory(root)
  const clearedAt = await readReset(directory)
  const records = new Map<string, UsageRecord>()
  for await (const [name, entry] of directory.entries()) {
    if (entry.kind === 'file' && isDayFile(name)) {
      for (const record of await readDay(directory, name)) {
        records.set(record.id, record)
      }
    }
  }
  for (const record of pending.values()) {
    records.set(record.id, record)
  }
  return [...records.values()]
    .filter((record) => record.startedAt > clearedAt)
    .sort((a, b) => b.startedAt - a.startedAt)
}, 'shared')

export const clearUsage = () => withStorage('usage', async (root) => {
  const directory = await usageDirectory(root)
  const clearedAt = Date.now()
  await writeJson(directory, RESET, clearedAt)
  for (const [id, record] of pending) {
    if (record.startedAt <= clearedAt) {
      pending.delete(id)
    }
  }
  for await (const [name, entry] of directory.entries()) {
    if (entry.kind === 'file' && isDayFile(name)) {
      await directory.removeEntry(name).catch(reportStorageError('remove cleared token usage'))
    }
  }
  useUsageStorage.setState(({ revision }) => ({ revision: revision + 1, failed: false }))
})
