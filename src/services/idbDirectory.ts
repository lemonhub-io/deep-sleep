/** IndexedDB 上的目录。键是路径，文件内容是 Blob。只在 OPFS 不可写时使用。 */

const DB_NAME = 'deepsleep'
const STORE = 'nodes'

type StoredNode =
  | { kind: 'file'; blob: Blob }
  | { kind: 'directory' }

export type StorageWritable = {
  write(data: string | Blob): Promise<void>
  close(): Promise<void>
  abort(): Promise<void>
}

export type StorageFile = {
  getFile(): Promise<File>
  createWritable(): Promise<StorageWritable>
}

export type StorageDirectory = {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<StorageDirectory>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<StorageFile>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]>
}

const notFound = () => new DOMException('Not found', 'NotFoundError')
const mismatch = () => new DOMException('Type mismatch', 'TypeMismatchError')

const childPath = (parent: string, name: string) => {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new TypeError('Invalid storage name')
  }
  return `${parent}/${name}`
}

/** 子项都大于 `path/`，且都小于 `path` 后接下一字符。 */
const childRange = (path: string) => IDBKeyRange.bound(`${path}/`, `${path}0`, false, true)

let opening: Promise<IDBDatabase> | undefined

const openDb = () => {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('Local storage is unavailable'))
  }
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE)
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onclose = () => {
        opening = undefined
      }
      resolve(db)
    }
    request.onerror = () => {
      opening = undefined
      reject(request.error ?? new Error('IndexedDB failed to open'))
    }
    request.onblocked = () => {
      opening = undefined
      reject(new Error('IndexedDB upgrade is blocked'))
    }
  })
  return opening
}

const requestToPromise = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })

const readNode = async (path: string) => {
  const db = await openDb()
  const tx = db.transaction(STORE, 'readonly')
  const value = await requestToPromise(tx.objectStore(STORE).get(path))
  return value as StoredNode | undefined
}

const writeNode = async (path: string, node: StoredNode) => {
  const db = await openDb()
  const tx = db.transaction(STORE, 'readwrite')
  tx.objectStore(STORE).put(node, path)
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

const listDirect = async (path: string) => {
  const db = await openDb()
  const tx = db.transaction(STORE, 'readonly')
  const store = tx.objectStore(STORE)
  const rows: [string, 'file' | 'directory'][] = []
  await new Promise<void>((resolve, reject) => {
    const request = store.openCursor(childRange(path))
    request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        return
      }
      const key = String(cursor.key)
      const name = key.slice(path.length + 1)
      const node = cursor.value as StoredNode
      if (name && !name.includes('/')) {
        rows.push([name, node.kind])
      }
      cursor.continue()
    }
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
  return rows
}

const deleteTree = async (path: string) => {
  const db = await openDb()
  const tx = db.transaction(STORE, 'readwrite')
  const store = tx.objectStore(STORE)
  store.delete(path)
  await new Promise<void>((resolve, reject) => {
    const request = store.openCursor(childRange(path))
    request.onerror = () => reject(request.error ?? new Error('IndexedDB cursor failed'))
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        return
      }
      cursor.delete()
      cursor.continue()
    }
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

const fileHandle = (path: string, name: string): StorageFile => ({
  async getFile() {
    const node = await readNode(path)
    if (node?.kind !== 'file') {
      throw notFound()
    }
    return new File([node.blob], name, { type: node.blob.type })
  },
  async createWritable() {
    const chunks: (string | Blob)[] = []
    let finished = false
    return {
      async write(data) {
        if (finished) {
          throw new TypeError('Writable is closed')
        }
        chunks.push(data)
      },
      async close() {
        if (finished) {
          return
        }
        finished = true
        const blob = chunks.length === 1 && chunks[0] instanceof Blob ? chunks[0] : new Blob(chunks)
        await writeNode(path, { kind: 'file', blob })
      },
      async abort() {
        finished = true
      },
    }
  },
})

const directory = (path: string): StorageDirectory => ({
  async getDirectoryHandle(name, options) {
    const child = childPath(path, name)
    const node = await readNode(child)
    if (node?.kind === 'file') {
      throw mismatch()
    }
    if (!node) {
      if (!options?.create) {
        throw notFound()
      }
      await writeNode(child, { kind: 'directory' })
    }
    return directory(child)
  },
  async getFileHandle(name, options) {
    const child = childPath(path, name)
    const node = await readNode(child)
    if (node?.kind === 'directory') {
      throw mismatch()
    }
    if (!node) {
      if (!options?.create) {
        throw notFound()
      }
      // 与 OPFS 一样，创建后内容要等写入流成功关闭才发布。
      await writeNode(child, { kind: 'file', blob: new Blob() })
    }
    return fileHandle(child, name)
  },
  async removeEntry(name, options) {
    const child = childPath(path, name)
    const node = await readNode(child)
    if (!node) {
      throw notFound()
    }
    if (node.kind === 'directory' && !options?.recursive && (await listDirect(child)).length > 0) {
      throw new DOMException('Directory is not empty', 'InvalidModificationError')
    }
    await deleteTree(child)
  },
  async *entries() {
    for (const [name, kind] of await listDirect(path)) {
      yield [name, { kind }]
    }
  },
})

export const openIdbAccount = async (accountId: string) => {
  const path = `accounts/${encodeURIComponent(accountId)}`
  const node = await readNode(path)
  if (node?.kind === 'file') {
    throw new Error('Account storage is not a directory')
  }
  if (!node) {
    await writeNode(path, { kind: 'directory' })
  }
  return directory(path)
}
