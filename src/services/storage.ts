import { getAccount } from './auth.js'
import { openIdbAccount, type StorageDirectory } from './idbDirectory.js'

export type { StorageDirectory } from './idbDirectory.js'

const unsupportedOpfs = (error: unknown) => {
  if (error instanceof TypeError) {
    return true
  }
  return error instanceof DOMException && (
    error.name === 'NotSupportedError' ||
    error.name === 'SecurityError' ||
    error.name === 'InvalidStateError' ||
    error.name === 'NotAllowedError' ||
    error.name === 'UnknownError' ||
    error.name === 'AbortError'
  )
}

/** 试写一次。配额不足仍算 OPFS 可用，避免同一份数据拆到两个库。 */
const probeOpfs = async () => {
  if (
    typeof navigator.storage?.getDirectory !== 'function' ||
    typeof FileSystemFileHandle === 'undefined' ||
    typeof FileSystemFileHandle.prototype.createWritable !== 'function'
  ) {
    return false
  }
  try {
    const root = await navigator.storage.getDirectory()
    const app = await root.getDirectoryHandle('deepsleep', { create: true })
    const handle = await app.getFileHandle('.probe', { create: true })
    const stream = await handle.createWritable()
    await stream.write('1')
    await stream.close()
    await app.removeEntry('.probe').catch(() => {})
    return true
  } catch (error) {
    if (unsupportedOpfs(error)) {
      return false
    }
    throw error
  }
}

let backend: Promise<'opfs' | 'idb'> | undefined

const useOpfs = () => {
  backend ??= probeOpfs().then((ok) => (ok ? 'opfs' : 'idb'))
  return backend
}

const asDirectory = (handle: FileSystemDirectoryHandle): StorageDirectory => ({
  getDirectoryHandle: async (name, options) =>
    asDirectory(await handle.getDirectoryHandle(name, options)),
  getFileHandle: async (name, options) => asFile(await handle.getFileHandle(name, options)),
  removeEntry: (name, options) => handle.removeEntry(name, options),
  async *entries() {
    for await (const [name, entry] of handle.entries()) {
      yield [name, { kind: entry.kind }]
    }
  },
})

const asFile = (handle: FileSystemFileHandle) => ({
  getFile: () => handle.getFile(),
  async createWritable() {
    const stream = await handle.createWritable()
    return {
      write: (data: string | Blob) => stream.write(data),
      close: () => stream.close(),
      abort: () => stream.abort(),
    }
  },
})

const openOpfsAccount = async (accountId: string) => {
  const root = await navigator.storage.getDirectory()
  const app = await root.getDirectoryHandle('deepsleep', { create: true })
  const accounts = await app.getDirectoryHandle('accounts', { create: true })
  return asDirectory(await accounts.getDirectoryHandle(accountId, { create: true }))
}

const tails = new Map<string, Promise<void>>()

/** 没有 Web Locks 时只保证本页串行。 */
const localLock = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
  const previous = tails.get(name) ?? Promise.resolve()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const current = previous.then(() => gate, () => gate)
  tails.set(name, current)
  await previous.catch(() => {})
  try {
    return await run()
  } finally {
    release()
    if (tails.get(name) === current) {
      tails.delete(name)
    }
  }
}

const withLock = <T>(name: string, mode: LockMode, run: () => Promise<T>) => {
  if (navigator.locks) {
    return navigator.locks.request(name, { mode }, () => run())
  }
  return localLock(name, run)
}

export const withStorage = async <T>(
  area: 'settings' | 'history' | 'usage' | 'sync',
  run: (root: StorageDirectory) => Promise<T>,
  mode: LockMode = 'exclusive'
): Promise<T> => {
  const account = getAccount()
  if (!account) {
    throw new Error('A DeepSleep account is required to open storage')
  }
  return withLock(`deepsleep-opfs:${account.id}:${area}`, mode, async () => {
    const root = (await useOpfs()) === 'opfs'
      ? await openOpfsAccount(account.id)
      : await openIdbAccount(account.id)
    return run(root)
  })
}

export const readFile = async (directory: StorageDirectory, name: string) => {
  try {
    return await (await directory.getFileHandle(name)).getFile()
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
      throw error
    }
    return undefined
  }
}

export const readJson = async <T>(directory: StorageDirectory, name: string) => {
  const file = await readFile(directory, name)
  // 首次创建文件后，只有写入流成功关闭才会发布内容。
  if (!file?.size) {
    return undefined
  }
  const text = await file.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('A stored record contains invalid JSON')
  }
}

export const writeFile = async (
  directory: StorageDirectory,
  name: string,
  contents: string | Blob
) => {
  const handle = await directory.getFileHandle(name, { create: true })
  const stream = await handle.createWritable()
  try {
    await stream.write(contents)
    await stream.close()
  } catch (error) {
    await stream.abort().catch(() => {})
    throw error
  }
}

export const writeJson = (directory: StorageDirectory, name: string, value: unknown) =>
  writeFile(directory, name, JSON.stringify(value))

export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
