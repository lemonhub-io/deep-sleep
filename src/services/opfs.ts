import { getAccount } from './auth.js'

export const withStorage = async <T>(
  area: 'settings' | 'history' | 'usage',
  run: (root: FileSystemDirectoryHandle) => Promise<T>,
  mode: LockMode = 'exclusive'
): Promise<T> => {
  const account = getAccount()
  if (!account) {
    throw new Error('A DeepSleep account is required to open storage')
  }
  if (
    !navigator.storage?.getDirectory ||
    !navigator.locks ||
    typeof FileSystemFileHandle === 'undefined' ||
    typeof FileSystemFileHandle.prototype.createWritable !== 'function'
  ) {
    throw new Error('OPFS storage is unavailable')
  }
  return navigator.locks.request(`deepsleep-opfs:${account.id}:${area}`, { mode }, async () => {
    const root = await navigator.storage.getDirectory()
    const app = await root.getDirectoryHandle('deepsleep', { create: true })
    const accounts = await app.getDirectoryHandle('accounts', { create: true })
    return run(await accounts.getDirectoryHandle(account.id, { create: true }))
  })
}

export const readFile = async (directory: FileSystemDirectoryHandle, name: string) => {
  try {
    return await (await directory.getFileHandle(name)).getFile()
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
      throw error
    }
    return undefined
  }
}

export const readJson = async <T>(directory: FileSystemDirectoryHandle, name: string) => {
  const file = await readFile(directory, name)
  // 首次创建文件后，只有写入流成功关闭才会发布内容。
  if (!file?.size) {
    return undefined
  }
  const text = await file.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('An OPFS record contains invalid JSON')
  }
}

export const writeFile = async (
  directory: FileSystemDirectoryHandle,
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

export const writeJson = (directory: FileSystemDirectoryHandle, name: string, value: unknown) =>
  writeFile(directory, name, JSON.stringify(value))

export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
