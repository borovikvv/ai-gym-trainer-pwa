import type { WorkoutHistoryEntry } from '../domain/workoutHistory'

const STORE_NAME = 'request-queue'

// Сохраняем базу v1. Числовые ключи принадлежат старым POST, новые
// записи адресуются по ID тренировки и не дублируются при повторе.
async function transaction<T>(start: (store: IDBObjectStore) => () => T): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('ai-gym-trainer-offline', 1)
    request.onerror = () => reject(request.error ?? new Error('Queue unavailable'))
    request.onsuccess = () => resolve(request.result)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true })
    }
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.onabort = () => reject(tx.error ?? new Error('Queue transaction aborted'))
      const result = start(tx.objectStore(STORE_NAME))
      // put.onsuccess ещё не гарантирует, что транзакция записана на диск.
      tx.oncomplete = () => resolve(result())
    })
  } finally {
    db.close()
  }
}

export function enqueueRequest(entry: WorkoutHistoryEntry): Promise<void> {
  return transaction(store => {
    store.put(entry)
    return () => undefined
  })
}

export function removeQueuedWorkout(id: string): Promise<void> {
  return transaction(store => {
    store.delete(id)
    return () => undefined
  })
}

type LegacyPost = { id: number; method: string; url: string; body: string }

export function loadQueuedWorkouts(): Promise<WorkoutHistoryEntry[]> {
  return transaction(store => {
    const all = store.getAll()
    const workouts = new Map<string, WorkoutHistoryEntry>()
    all.onsuccess = () => {
      const rows = all.result as (LegacyPost | WorkoutHistoryEntry)[]
      for (const row of rows) {
        if (!('body' in row)) workouts.set(row.id, row)
      }
      for (const row of rows) {
        if (!('body' in row) || row.method !== 'POST' || !row.url.endsWith('/api/workout-history')) continue
        // Старый retryCount больше не влияет на доставку. Не переносим заголовки авторизации.
        let entry: WorkoutHistoryEntry
        try { entry = JSON.parse(row.body) } catch { continue }
        if (!entry?.id || !Array.isArray(entry.exercises)) continue
        const previous = workouts.get(entry.id)
        if (!previous || Date.parse(entry.completedAt) > Date.parse(previous.completedAt)) {
          entry.sync = { state: 'pending' }
          workouts.set(entry.id, entry)
          store.put(entry)
        }
        store.delete(row.id)
      }
    }
    return () => [...workouts.values()]
  })
}
