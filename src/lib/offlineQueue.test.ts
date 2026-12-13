import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { enqueueRequest, loadQueuedWorkouts, removeQueuedWorkout } from './offlineQueue'
import type { WorkoutHistoryEntry } from '../domain/workoutHistory'

const entry: WorkoutHistoryEntry = {
  id: 'one', userId: 'oleg', workoutDayId: 'day', workoutDayName: 'A',
  completedAt: new Date().toISOString(), totalVolume: 0, exercises: [], sync: { state: 'pending' },
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('сохраняет прежнюю очередь после пяти сбоев, обновляет и удаляет по ID тренировки', async () => {
  await loadQueuedWorkouts()
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('ai-gym-trainer-offline', 1)
    request.onsuccess = () => {
      const tx = request.result.transaction('request-queue', 'readwrite')
      const row = { url: '/api/workout-history', method: 'POST', body: JSON.stringify({ ...entry, sync: undefined }), retryCount: 5 }
      tx.objectStore('request-queue').add(row)
      tx.objectStore('request-queue').add(row)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error ?? new Error('Legacy queue unavailable'))
      request.result.close()
    }
  })
  expect(await loadQueuedWorkouts()).toEqual([entry])
  await enqueueRequest({ ...entry, sync: { state: 'auth' } })
  expect(await loadQueuedWorkouts()).toMatchObject([{ id: entry.id, sync: { state: 'auth' } }])
  await removeQueuedWorkout(entry.id)
  expect(await loadQueuedWorkouts()).toEqual([])
})

it('сообщает об отменённой транзакции даже после успеха put', async () => {
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value) {
    const req = this.add(value)
    req.onsuccess = () => this.transaction.abort()
    return req
  })
  await expect(enqueueRequest(entry)).rejects.toThrow()
  expect(await loadQueuedWorkouts()).toEqual([])
})

it('повтор использует текущий токен, исключает sync из POST и читает Retry-After', async () => {
  vi.stubEnv('MODE', 'production')
  vi.stubEnv('VITE_API_BASE_URL', 'http://api.test')
  vi.stubEnv('VITE_API_AUTH_TOKEN', 'current-token')
  const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '120' } }))
  vi.stubGlobal('fetch', fetchMock)
  const { saveWorkoutEntryToApi } = await import('../data/workoutApi')
  await enqueueRequest(entry)
  const [queued] = await loadQueuedWorkouts()
  await expect(saveWorkoutEntryToApi(queued)).rejects.toMatchObject({ status: 429, retryAfter: '120' })
  const [url, init] = fetchMock.mock.calls[0]
  expect(url).toBe('http://api.test/api/workout-history')
  expect(init.headers['X-API-Token']).toBe('current-token')
  expect(JSON.parse(init.body)).toEqual({ ...entry, sync: undefined })
  expect(JSON.parse(init.body)).not.toHaveProperty('sync')
})
