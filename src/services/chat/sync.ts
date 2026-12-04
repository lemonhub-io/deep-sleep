/**
 * 把本机会话和图片同步到账号的 R2。本地库仍是这台设备的记录；
 * 云端按 updatedAt 合并，删除记在清单里。导入或清空后以本机为准整表对齐。
 */

import { create } from 'zustand'
import { ACCOUNT_HEADER } from '../accountContract.js'
import { getAccount, refreshAccount } from '../auth.js'
import { readJson, reportStorageError, withStorage, writeJson } from '../storage.js'
import { normalizeSession } from './branches.js'
import * as db from './db.js'
import {
  historyGeneration,
  isSessionBusy,
  noteRemoteDelete,
  noteRemoteSession,
  settleInterrupted,
  useChatStore,
} from './store.js'
import type { Message, Session } from './types.js'

const STATE = 'state.json'
const SESSION_BYTES = 8_000_000
const FILE_BYTES = 64 * 1024 * 1024
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/
const DEBOUNCE_MS = 800

type Phase = 'idle' | 'working' | 'done' | 'error'
type Ack = { updatedAt?: number; deletedAt?: number }
type SyncState = {
  sessions: Record<string, Ack>
  files: Record<string, 'up' | 'missing'>
  /** 导入或清空时写下的记号。对齐完成且记号未变才清掉。 */
  fullReconcile?: number
}
type CloudSession = { updatedAt: number; deletedAt?: number }
type Manifest = { sessions: Record<string, CloudSession> }
type Step = 'ok' | 'blocked'

class SyncStop extends Error {}

export const useSessionSync = create<{ phase: Phase; at: number }>(() => ({ phase: 'idle', at: 0 }))

let timer = 0
let running = false
let pending = false
let reported = false
/** 导入或清空的记号。磁盘写入完成前，这一轮也要按整表对齐。 */
let fullToken = 0

const setPhase = (phase: Phase) => useSessionSync.setState({ phase, at: Date.now() })

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const emptyState = (): SyncState => ({ sessions: {}, files: {} })

const normalizeState = (value: unknown): SyncState => {
  if (!isRecord(value)) {
    return emptyState()
  }
  const sessions: Record<string, Ack> = {}
  const files: Record<string, 'up' | 'missing'> = {}
  if (isRecord(value.sessions)) {
    for (const [id, ack] of Object.entries(value.sessions)) {
      if (!ID.test(id) || !isRecord(ack)) {
        continue
      }
      const updatedAt = isTime(ack.updatedAt) ? ack.updatedAt : undefined
      const deletedAt = isTime(ack.deletedAt) ? ack.deletedAt : undefined
      if (updatedAt === undefined && deletedAt === undefined) {
        continue
      }
      sessions[id] = {
        ...(updatedAt === undefined ? {} : { updatedAt }),
        ...(deletedAt === undefined ? {} : { deletedAt }),
      }
    }
  }
  if (isRecord(value.files)) {
    for (const [id, mark] of Object.entries(value.files)) {
      if (ID.test(id) && (mark === 'up' || mark === 'missing')) {
        files[id] = mark
      }
    }
  }
  return {
    sessions,
    files,
    ...(isTime(value.fullReconcile) ? { fullReconcile: value.fullReconcile } : {}),
  }
}

const loadState = () =>
  withStorage('sync', async (root) => normalizeState(await readJson<unknown>(root, STATE)))

const patchState = (update: (state: SyncState) => void) =>
  withStorage('sync', async (root) => {
    const state = normalizeState(await readJson<unknown>(root, STATE))
    update(state)
    await writeJson(root, STATE, state)
    return state
  })

const alive = (epoch: number) =>
  historyGeneration() === epoch && !useChatStore.getState().importingHistory

const fileIdsOf = (session: Session) => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : [],
    ),
  ),
]

const messageText = (message: Message) => JSON.stringify(message)

const sameMessages = (left: Message[], right: Message[]) => {
  if (left.length !== right.length) {
    return false
  }
  const byId = new Map(right.map((message) => [message.id, messageText(message)]))
  return left.every((message) => byId.get(message.id) === messageText(message))
}

const differs = (left: Session, right: Session) =>
  left.title !== right.title ||
  left.rootMessageId !== right.rootMessageId ||
  left.createdAt !== right.createdAt ||
  !sameMessages(left.messages, right.messages)

/** 同一条消息留下更新时间较新的那份会话里的副本。 */
const mergeSessions = (local: Session, remote: Session): Session => {
  const localNewer = local.updatedAt >= remote.updatedAt
  const newer = localNewer ? local : remote
  const older = localNewer ? remote : local
  const byId = new Map(older.messages.map((message) => [message.id, message]))
  for (const message of newer.messages) {
    byId.set(message.id, message)
  }
  const messages = [...byId.values()].sort(
    (left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  )
  return {
    ...newer,
    createdAt: Math.min(local.createdAt, remote.createdAt),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    messages,
    rootMessageId: newer.rootMessageId ?? older.rootMessageId,
  }
}

const aheadOf = (merged: Session, remote: Session) =>
  differs(merged, remote)
    ? { ...merged, updatedAt: Math.max(merged.updatedAt, remote.updatedAt + 1, Date.now()) }
    : merged

const isSessionBody = (value: unknown, id: string): value is Session =>
  isRecord(value) &&
  value.id === id &&
  typeof value.title === 'string' &&
  isTime(value.createdAt) &&
  isTime(value.updatedAt) &&
  Array.isArray(value.messages)

const cloudOf = (value: unknown): CloudSession | undefined => {
  if (!isRecord(value) || !isTime(value.updatedAt)) {
    return undefined
  }
  return {
    updatedAt: value.updatedAt,
    ...(isTime(value.deletedAt) ? { deletedAt: value.deletedAt } : {}),
  }
}

const syncFetch = async (path: string, init?: { method?: string; body?: BodyInit; contentType?: string }) => {
  const account = getAccount()
  if (!account) {
    throw new SyncStop()
  }
  const headers = new Headers({ Accept: 'application/json' })
  headers.set(ACCOUNT_HEADER, account.id)
  if (init?.contentType) {
    headers.set('Content-Type', init.contentType)
  }
  let response: Response
  try {
    response = await fetch(`/api/sync${path}`, {
      method: init?.method ?? 'GET',
      headers,
      body: init?.body,
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch (error) {
    if (!navigator.onLine) {
      throw new SyncStop()
    }
    throw error
  }
  if (response.status === 401) {
    void refreshAccount()
    throw new SyncStop()
  }
  return response
}

const readManifest = async (): Promise<Manifest> => {
  const response = await syncFetch('/manifest')
  if (!response.ok) {
    throw new Error('Sync manifest failed')
  }
  const parsed: unknown = await response.json()
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
    throw new Error('Sync manifest is unreadable')
  }
  const sessions: Record<string, CloudSession> = {}
  for (const [id, entry] of Object.entries(parsed.sessions)) {
    const cloud = cloudOf(entry)
    if (ID.test(id) && cloud) {
      sessions[id] = cloud
    }
  }
  return { sessions }
}

const streamingReply = (session: Session) =>
  session.messages.some(
    (message) => message.role === 'assistant' && (message.status === 'pending' || message.status === 'streaming'),
  )

const ackSession = (id: string, updatedAt: number) =>
  patchState((state) => {
    state.sessions[id] = { updatedAt }
  })

const rememberDelete = (id: string, cloud: CloudSession) =>
  patchState((state) => {
    state.sessions[id] = { updatedAt: cloud.updatedAt, deletedAt: cloud.deletedAt }
  })

const uploadFiles = async (session: Session) => {
  const known = await loadState()
  for (const fileId of fileIdsOf(session)) {
    if (!ID.test(fileId) || known.files[fileId] === 'up') {
      continue
    }
    const blob = await db.loadFile(fileId)
    if (!blob) {
      await patchState((state) => {
        state.files[fileId] = 'missing'
      })
      continue
    }
    if (blob.size > FILE_BYTES) {
      throw new Error('Attachment is too large to sync')
    }
    const response = await syncFetch(`/files/${fileId}`, {
      method: 'PUT',
      body: blob,
      contentType: blob.type || 'application/octet-stream',
    })
    if (!response.ok) {
      throw new Error('Attachment sync failed')
    }
    known.files[fileId] = 'up'
    await patchState((state) => {
      state.files[fileId] = 'up'
    })
  }
}

const downloadFiles = async (session: Session) => {
  const files: db.StoredFile[] = []
  for (const fileId of fileIdsOf(session)) {
    if (!ID.test(fileId)) {
      continue
    }
    if (await db.loadFile(fileId)) {
      continue
    }
    const response = await syncFetch(`/files/${fileId}`)
    if (response.status === 404) {
      continue
    }
    if (!response.ok) {
      throw new Error('Attachment download failed')
    }
    const type = response.headers.get('Content-Type') || 'application/octet-stream'
    const blob = (await response.blob()).slice(0, undefined, type)
    if (blob.size > FILE_BYTES) {
      throw new Error('Attachment is too large to sync')
    }
    files.push({ id: fileId, blob })
  }
  return files
}

const putSession = async (session: Session) => {
  const body = JSON.stringify(session)
  if (new TextEncoder().encode(body).byteLength > SESSION_BYTES) {
    throw new Error('Session is too large to sync')
  }
  return syncFetch(`/sessions/${session.id}`, {
    method: 'PUT',
    body,
    contentType: 'application/json',
  })
}

const readConflict = async (response: Response, id: string) => {
  const parsed: unknown = await response.json().catch(() => null)
  if (!isRecord(parsed)) {
    return { session: null, cloud: undefined }
  }
  const session = parsed.session === null ? null : isSessionBody(parsed.session, id) ? parsed.session : null
  return { session, cloud: cloudOf(parsed) ?? (session ? { updatedAt: session.updatedAt } : undefined) }
}

const storeMerged = async (session: Session, epoch: number) => {
  if (!alive(epoch) || isSessionBusy(session.id)) {
    return false
  }
  const existing = useChatStore.getState().sessions.some((item) => item.id === session.id)
  const files = await downloadFiles(session)
  if (!alive(epoch) || isSessionBusy(session.id)) {
    return false
  }
  const saved = await db.saveSession(session, files, existing ? 'if-not-newer' : 'restore')
  if (saved !== 'saved' || !alive(epoch)) {
    return false
  }
  noteRemoteSession(session)
  await ackSession(session.id, session.updatedAt)
  return true
}

const saveLocal = async (session: Session, epoch: number) => {
  if (!alive(epoch) || isSessionBusy(session.id)) {
    return false
  }
  if ((await db.saveSession(session, [], 'if-not-newer')) !== 'saved' || !alive(epoch)) {
    return false
  }
  noteRemoteSession(session)
  await ackSession(session.id, session.updatedAt)
  return true
}

const pushBody = async (session: Session, epoch: number, force = false): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(session.id)) {
    return 'blocked'
  }
  await uploadFiles(session)
  if (!alive(epoch) || isSessionBusy(session.id)) {
    return 'blocked'
  }
  const response = await putSession(session)
  if (!alive(epoch)) {
    return 'blocked'
  }
  if (response.status === 409) {
    const conflict = await readConflict(response, session.id)
    if (force) {
      const floor = Math.max(conflict.cloud?.updatedAt ?? 0, conflict.cloud?.deletedAt ?? 0)
      const bumped = { ...session, updatedAt: Math.max(session.updatedAt, floor + 1, Date.now()) }
      if (!(await saveLocal(bumped, epoch))) {
        return 'blocked'
      }
      const again = await putSession(bumped)
      if (!again.ok) {
        throw new Error(again.status === 409 ? 'Session sync conflict' : 'Session sync failed')
      }
      return 'ok'
    }
    if (conflict.cloud?.deletedAt !== undefined && conflict.cloud.deletedAt >= session.updatedAt) {
      return applyRemoteDelete(session.id, conflict.cloud.deletedAt, epoch)
    }
    if (!conflict.session) {
      throw new Error('Session sync conflict')
    }
    const merged = aheadOf(mergeSessions(session, conflict.session), conflict.session)
    if (!(await storeMerged(merged, epoch))) {
      return 'blocked'
    }
    if (!differs(merged, conflict.session)) {
      return 'ok'
    }
    const again = await putSession(merged)
    if (!alive(epoch)) {
      return 'blocked'
    }
    if (again.status === 409) {
      throw new Error('Session sync conflict')
    }
    if (!again.ok) {
      throw new Error('Session sync failed')
    }
    await ackSession(session.id, merged.updatedAt)
    return 'ok'
  }
  if (!response.ok) {
    throw new Error('Session sync failed')
  }
  if (!alive(epoch)) {
    return 'blocked'
  }
  await ackSession(session.id, session.updatedAt)
  return 'ok'
}

const pull = async (id: string, epoch: number): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  const response = await syncFetch(`/sessions/${id}`)
  if (response.status === 404) {
    throw new Error('Remote session is missing')
  }
  if (!response.ok) {
    throw new Error('Session download failed')
  }
  const parsed: unknown = await response.json()
  if (!alive(epoch)) {
    return 'blocked'
  }
  if (!isSessionBody(parsed, id)) {
    throw new Error('Remote session is unreadable')
  }
  const settled = settleInterrupted(normalizeSession(parsed))
  return (await storeMerged(settled, epoch)) ? 'ok' : 'blocked'
}

const applyRemoteDelete = async (id: string, deletedAt: number, epoch: number): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  const result = await db.deleteSession(id, deletedAt)
  if (!alive(epoch)) {
    return 'blocked'
  }
  if (result === 'stale') {
    return 'blocked'
  }
  noteRemoteDelete(id)
  await patchState((state) => {
    const ack = state.sessions[id] ?? {}
    state.sessions[id] = { ...ack, deletedAt }
  })
  return 'ok'
}

const pushDelete = async (id: string, deletedAt: number, epoch: number): Promise<Step> => {
  if (!alive(epoch)) {
    return 'blocked'
  }
  const stamped = await patchState((state) => {
    const ack = state.sessions[id] ?? {}
    state.sessions[id] = { ...ack, deletedAt: ack.deletedAt ?? deletedAt }
  })
  const when = stamped.sessions[id]?.deletedAt ?? deletedAt
  const response = await syncFetch(`/sessions/${id}`, {
    method: 'DELETE',
    body: JSON.stringify({ deletedAt: when }),
    contentType: 'application/json',
  })
  if (response.status === 409) {
    const conflict = await readConflict(response, id)
    if (conflict.session && conflict.cloud?.deletedAt === undefined) {
      return pull(id, epoch)
    }
    throw new Error('Session delete conflict')
  }
  if (!response.ok) {
    throw new Error('Session delete failed')
  }
  await rememberDelete(id, { updatedAt: when, deletedAt: when })
  return 'ok'
}

const forceAhead = (session: Session, cloud: CloudSession | undefined) => {
  const floor = Math.max(cloud?.updatedAt ?? 0, cloud?.deletedAt ?? 0)
  if (session.updatedAt > floor) {
    return session
  }
  return { ...session, updatedAt: Math.max(Date.now(), floor + 1) }
}

const push = async (id: string, cloud: CloudSession | undefined, epoch: number, force: boolean): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  const loaded = await db.loadSession(id)
  if (!loaded) {
    return 'ok'
  }
  if (streamingReply(loaded)) {
    return 'blocked'
  }
  let session = force ? forceAhead(loaded, cloud) : loaded
  if (session.updatedAt !== loaded.updatedAt) {
    if ((await db.saveSession(session, [], 'if-not-newer')) !== 'saved' || !alive(epoch)) {
      return 'blocked'
    }
    noteRemoteSession(session)
  }
  return pushBody(session, epoch, force)
}

const mergeAndPush = async (id: string, epoch: number): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  const local = await db.loadSession(id)
  if (!local) {
    return 'ok'
  }
  if (streamingReply(local)) {
    return 'blocked'
  }
  const response = await syncFetch(`/sessions/${id}`)
  if (response.status === 404) {
    return push(id, undefined, epoch, false)
  }
  if (!response.ok) {
    throw new Error('Session download failed')
  }
  const parsed: unknown = await response.json()
  if (!alive(epoch)) {
    return 'blocked'
  }
  if (!isSessionBody(parsed, id)) {
    throw new Error('Remote session is unreadable')
  }
  const merged = aheadOf(mergeSessions(local, parsed), parsed)
  if (!(await storeMerged(merged, epoch))) {
    return 'blocked'
  }
  if (!differs(merged, parsed)) {
    return 'ok'
  }
  return pushBody(merged, epoch)
}

const reconcileOne = async (
  id: string,
  localAt: number | undefined,
  cloud: CloudSession | undefined,
  ack: Ack | undefined,
  reconcile: boolean,
  epoch: number,
): Promise<Step> => {
  if (!alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  if (localAt === undefined) {
    if (reconcile) {
      if (cloud && cloud.deletedAt === undefined) {
        return pushDelete(id, Date.now(), epoch)
      }
      if (cloud?.deletedAt !== undefined) {
        await rememberDelete(id, cloud)
      }
      return 'ok'
    }
    if (ack?.updatedAt !== undefined && ack.deletedAt === undefined) {
      return pushDelete(id, Date.now(), epoch)
    }
    if (cloud && cloud.deletedAt === undefined) {
      if (ack?.deletedAt !== undefined && ack.deletedAt >= cloud.updatedAt) {
        return pushDelete(id, ack.deletedAt, epoch)
      }
      return pull(id, epoch)
    }
    if (cloud?.deletedAt !== undefined) {
      await rememberDelete(id, cloud)
    }
    return 'ok'
  }
  if (!reconcile && cloud?.deletedAt !== undefined && cloud.deletedAt >= localAt) {
    return applyRemoteDelete(id, cloud.deletedAt, epoch)
  }
  const cloudLive = cloud?.deletedAt === undefined ? cloud : undefined
  if (reconcile) {
    return push(id, cloud, epoch, true)
  }
  // 两边都比上次确认新：不能用较新的一边盖掉另一边。
  const both =
    cloudLive !== undefined &&
    ack?.updatedAt !== undefined &&
    localAt > ack.updatedAt &&
    cloudLive.updatedAt > ack.updatedAt &&
    localAt !== cloudLive.updatedAt
  if (both) {
    return mergeAndPush(id, epoch)
  }
  if (!cloudLive || localAt > cloudLive.updatedAt) {
    return push(id, cloud, epoch, false)
  }
  if (cloudLive.updatedAt > localAt) {
    return pull(id, epoch)
  }
  const session = await db.loadSession(id)
  if (!session || !alive(epoch) || isSessionBusy(id)) {
    return 'blocked'
  }
  await uploadFiles(session)
  if (!ack || ack.updatedAt !== localAt || ack.deletedAt !== undefined) {
    await ackSession(id, localAt)
  }
  return 'ok'
}

const runSync = async () => {
  if (!getAccount() || !useChatStore.getState().ready || !navigator.onLine) {
    return
  }
  const epoch = historyGeneration()
  if (!alive(epoch)) {
    return
  }
  setPhase('working')
  reported = false
  const cursor = await loadState()
  const reconcileToken = Math.max(cursor.fullReconcile ?? 0, fullToken) || undefined
  const manifest = await readManifest()
  if (!alive(epoch)) {
    setPhase('idle')
    return
  }
  const local = new Map(useChatStore.getState().sessions.map((session) => [session.id, session.updatedAt]))
  const ids = new Set([...local.keys(), ...Object.keys(manifest.sessions), ...Object.keys(cursor.sessions)])
  let failed = false
  let blocked = false
  for (const id of ids) {
    if (!ID.test(id)) {
      continue
    }
    if (!alive(epoch)) {
      setPhase('idle')
      return
    }
    try {
      const step = await reconcileOne(
        id,
        local.get(id),
        manifest.sessions[id],
        cursor.sessions[id],
        reconcileToken !== undefined,
        epoch,
      )
      if (step === 'blocked') {
        blocked = true
      }
    } catch (error) {
      if (error instanceof SyncStop) {
        setPhase('idle')
        return
      }
      failed = true
      if (!reported) {
        reported = true
        reportStorageError('sync sessions')(error)
      }
    }
  }
  if (!alive(epoch)) {
    setPhase('idle')
    return
  }
  if (reconcileToken !== undefined && !failed && !blocked) {
    await patchState((state) => {
      if (state.fullReconcile !== undefined && state.fullReconcile <= reconcileToken) {
        delete state.fullReconcile
      }
    })
    if (fullToken <= reconcileToken) {
      fullToken = 0
    }
  }
  // 生成中的会话跳过。结束时的落盘会再次调度，这里不轮询。
  setPhase(failed ? 'error' : blocked ? 'idle' : 'done')
}

export const scheduleSessionSync = () => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => void syncNow(), DEBOUNCE_MS)
}

/** 导入或清空后把本机列表当成云端的新真相。 */
export const requestFullSync = () => {
  const token = Date.now()
  fullToken = token
  void patchState((state) => {
    state.fullReconcile = token
  }).catch(reportStorageError('mark full sync')).finally(() => scheduleSessionSync())
}

export const syncNow = async () => {
  window.clearTimeout(timer)
  timer = 0
  if (running) {
    pending = true
    return
  }
  running = true
  try {
    await runSync()
  } catch (error) {
    if (error instanceof SyncStop || !navigator.onLine) {
      setPhase('idle')
    } else {
      reportStorageError('sync sessions')(error)
      setPhase('error')
    }
  } finally {
    running = false
    if (pending) {
      pending = false
      scheduleSessionSync()
    }
  }
}

export const watchSessionSync = () => {
  const kick = () => {
    if (document.visibilityState === 'visible') {
      scheduleSessionSync()
    }
  }
  window.addEventListener('online', kick)
  document.addEventListener('visibilitychange', kick)
  return () => {
    window.removeEventListener('online', kick)
    document.removeEventListener('visibilitychange', kick)
  }
}
