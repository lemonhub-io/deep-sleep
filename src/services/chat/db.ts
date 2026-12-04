import {
  readFile,
  readJson,
  reportStorageError,
  withStorage,
  writeFile,
  writeJson,
  type StorageDirectory,
} from '../storage.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

export { reportStorageError } from '../storage.js'

export type StoredFile = { id: string; blob: Blob }

type SessionEntry = SessionSummary & { record: string; fileIds: string[] }
type FileEntry = { id: string; record: string; type: string }
type HistoryIndex = { generation: string; sessions: SessionEntry[]; files: FileEntry[] }
type History = {
  generation: string
  directory: StorageDirectory
  sessions: Map<string, SessionEntry>
  files: Map<string, FileEntry>
}

export type HistoryWriter = {
  addSessions(sessions: Session[]): Promise<void>
  saveFiles(files: StoredFile[]): Promise<void>
  updateFileTypes(types: ReadonlyMap<string, string>, sessionIds: ReadonlySet<string>): Promise<void>
}

const INDEX = 'history.json'
let openedGeneration: string | undefined
let knownSessions = new Set<string>()

const removeEntry = (
  directory: StorageDirectory,
  name: string,
  recursive = false
) => directory.removeEntry(name, { recursive }).catch((error: unknown) => {
  if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
    reportStorageError('remove unused stored data')(error)
  }
})

const createHistory = async (root: StorageDirectory): Promise<History> => {
  const generation = `history-${crypto.randomUUID()}`
  const directory = await root.getDirectoryHandle(generation, { create: true })
  return { generation, directory, sessions: new Map(), files: new Map() }
}

const writeIndex = (root: StorageDirectory, history: History) =>
  writeJson(root, INDEX, {
    generation: history.generation,
    sessions: [...history.sessions.values()],
    files: [...history.files.values()],
  } satisfies HistoryIndex)

const openHistory = async (root: StorageDirectory, index: HistoryIndex): Promise<History> =>
  ({
    generation: index.generation,
    directory: await root.getDirectoryHandle(index.generation),
    sessions: new Map(index.sessions.map((entry) => [entry.id, entry])),
    files: new Map(index.files.map((entry) => [entry.id, entry])),
  })

const readHistory = async (root: StorageDirectory) => {
  const index = await readJson<HistoryIndex>(root, INDEX)
  if (!index) {
    throw new Error('The stored history index is missing')
  }
  return openHistory(root, index)
}

const assertCurrentHistory = (history: History) => {
  if (openedGeneration !== history.generation) {
    throw new Error('Chat history changed in another tab')
  }
}

const summaries = (history: History) => [...history.sessions.values()].map(toSessionSummary)

/** 页面启动时清理上次中断留下的、索引已不再引用的文件。 */
const cleanHistory = async (root: StorageDirectory, history: History) => {
  for await (const [name, entry] of root.entries()) {
    if (entry.kind === 'directory' && name.startsWith('history-') && name !== history.generation) {
      await removeEntry(root, name, true)
    }
  }
  const referenced = new Set([
    ...[...history.sessions.values()].map((entry) => entry.record),
    ...[...history.files.values()].map((entry) => entry.record),
  ])
  for await (const [name, entry] of history.directory.entries()) {
    if (entry.kind === 'file' && !referenced.has(name)) {
      await removeEntry(history.directory, name)
    }
  }
}

export const loadSessionSummaries = () => withStorage('history', async (root) => {
  const index = await readJson<HistoryIndex>(root, INDEX)
  const history = index ? await openHistory(root, index) : await createHistory(root)
  if (!index) {
    await writeIndex(root, history)
  }
  await cleanHistory(root, history).catch(reportStorageError('clean stored history'))
  openedGeneration = history.generation
  knownSessions = new Set(history.sessions.keys())
  return summaries(history)
})

const readSession = async (history: History, id: string) => {
  const entry = history.sessions.get(id)
  if (!entry) {
    return undefined
  }
  const session = await readJson<Session>(history.directory, entry.record)
  if (!session) {
    throw new Error('A stored session record is missing')
  }
  return session
}

const readAttachment = async (history: History, id: string) => {
  const entry = history.files.get(id)
  if (!entry) {
    return undefined
  }
  const file = await readFile(history.directory, entry.record)
  if (!file) {
    throw new Error('A stored attachment is missing')
  }
  return file.slice(0, file.size, entry.type)
}

/** 整次导出持有共享锁，读取期间会话及附件的文件不会被替换或清理。 */
export const withHistorySnapshot = <T>(run: (snapshot: {
  loadSession(id: string): Promise<Session | undefined>
  loadFile(id: string): Promise<Blob | undefined>
}) => Promise<T>) => withStorage('history', async (root) => {
  const history = await readHistory(root)
  assertCurrentHistory(history)
  return run({
    loadSession: (id) => readSession(history, id),
    loadFile: (id) => readAttachment(history, id),
  })
}, 'shared')

export const loadSession = (id: string) => withHistorySnapshot((history) => history.loadSession(id))
export const loadFile = (id: string) => withHistorySnapshot((history) => history.loadFile(id))

const sessionEntry = (session: Session, record: string): SessionEntry => ({
  ...toSessionSummary(session),
  record,
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

/** 先写入独立文件，最后一次关闭索引写入流，同时提交会话和附件。 */
const commitSession = async (
  root: StorageDirectory,
  history: History,
  session: Session,
  files: StoredFile[]
) => {
  const previous = history.sessions.get(session.id)
  const record = `session-${crypto.randomUUID()}.json`
  const created = [record]
  try {
    for (const { id, blob } of files) {
      if (!history.files.has(id)) {
        const fileRecord = `attachment-${crypto.randomUUID()}`
        created.push(fileRecord)
        await writeFile(history.directory, fileRecord, blob)
        history.files.set(id, { id, record: fileRecord, type: blob.type })
      }
    }
    await writeJson(history.directory, record, session)
    history.sessions.set(session.id, sessionEntry(session, record))
    await writeIndex(root, history)
  } catch (error) {
    await Promise.all(created.map((name) => removeEntry(history.directory, name)))
    throw error
  }
  knownSessions.add(session.id)
  if (previous) {
    await removeEntry(history.directory, previous.record)
  }
}

export const saveSession = (
  session: Session,
  files: StoredFile[] = [],
  mode?: 'if-not-newer' | 'restore',
) =>
  withStorage('history', async (root) => {
    const history = await readHistory(root)
    assertCurrentHistory(history)
    const existing = history.sessions.get(session.id)
    if (mode === 'if-not-newer' && existing && existing.updatedAt > session.updatedAt) {
      return 'stale' as const
    }
    if (!existing && knownSessions.has(session.id) && mode !== 'restore') {
      throw new Error('Chat was deleted in another tab')
    }
    await commitSession(root, history, session, files)
    return 'saved' as const
  })

export const renameSession = (id: string, title: string) =>
  withStorage('history', async (root) => {
    const history = await readHistory(root)
    assertCurrentHistory(history)
    const session = await readSession(history, id)
    if (session) {
      await commitSession(root, history, { ...session, title, updatedAt: Date.now() }, [])
    }
  })

/** 删除会话时仅移除不再被任何会话引用的本地原件。 */
export const deleteSession = (id: string, deletedAt?: number) =>
  withStorage('history', async (root) => {
    const history = await readHistory(root)
    assertCurrentHistory(history)
    const deleted = history.sessions.get(id)
    if (!deleted) {
      return 'missing' as const
    }
    if (deletedAt !== undefined && deleted.updatedAt > deletedAt) {
      return 'stale' as const
    }
    history.sessions.delete(id)
    const referenced = new Set([...history.sessions.values()].flatMap((entry) => entry.fileIds))
    const removed = [deleted.record]
    for (const fileId of deleted.fileIds) {
      const entry = history.files.get(fileId)
      if (entry && !referenced.has(fileId)) {
        history.files.delete(fileId)
        removed.push(entry.record)
      }
    }
    await writeIndex(root, history)
    await Promise.all(removed.map((name) => removeEntry(history.directory, name)))
    return 'deleted' as const
  })

const stagingWriter = (history: History): HistoryWriter => ({
  async addSessions(sessions) {
    for (const session of sessions) {
      const record = `session-${crypto.randomUUID()}.json`
      await writeJson(history.directory, record, session)
      history.sessions.set(session.id, sessionEntry(session, record))
    }
  },
  async saveFiles(files) {
    for (const { id, blob } of files) {
      const record = history.files.get(id)?.record ?? `attachment-${crypto.randomUUID()}`
      await writeFile(history.directory, record, blob)
      history.files.set(id, { id, record, type: blob.type })
    }
  },
  async updateFileTypes(types, sessionIds) {
    for (const id of sessionIds) {
      const entry = history.sessions.get(id)
      if (!entry) {
        continue
      }
      const session = await readJson<Session>(history.directory, entry.record)
      if (!session) {
        throw new Error('A stored session record is missing during import')
      }
      for (const message of session.messages) {
        if (message.role === 'user') {
          for (const file of message.files) {
            file.mimeType = types.get(file.id) ?? ''
          }
        }
      }
      await writeJson(history.directory, entry.record, session)
    }
  },
})

/** 导入在独立目录完成，索引原子切换后才清理上一份历史。 */
export const replaceHistory = (write: (staging: HistoryWriter) => Promise<void>) =>
  withStorage('history', async (root) => {
    const previous = await readHistory(root)
    assertCurrentHistory(previous)
    const history = await createHistory(root)
    try {
      await write(stagingWriter(history))
      await writeIndex(root, history)
    } catch (error) {
      await removeEntry(root, history.generation, true)
      throw error
    }
    openedGeneration = history.generation
    knownSessions = new Set(history.sessions.keys())
    await removeEntry(root, previous.generation, true)
    return summaries(history)
  })
