import { act, renderHook, waitFor } from '@testing-library/react'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useProgramData, loadHistory, saveHistory } from './useProgramData'
import { loadWorkoutHistoryFromApi, saveWorkoutEntryToApi, WorkoutSaveError } from '../data/workoutApi'
import { enqueueRequest, loadQueuedWorkouts } from '../lib/offlineQueue'
import { useWorkoutHistory } from './useWorkoutHistory'
import type { WorkoutHistoryEntry } from '../domain/workoutHistory'

vi.mock('../data/workoutApi', async importOriginal => ({
  ...await importOriginal<typeof import('../data/workoutApi')>(),
  isWorkoutApiConfigured: true,
  loadActiveWorkoutDraftFromApi: vi.fn().mockResolvedValue(null),
  loadWorkoutHistoryFromApi: vi.fn(),
  saveWorkoutEntryToApi: vi.fn(),
}))

const read = vi.mocked(loadWorkoutHistoryFromApi)
const post = vi.mocked(saveWorkoutEntryToApi)
const entry: WorkoutHistoryEntry = {
  id: 'local', userId: 'oleg', workoutDayId: 'day', workoutDayName: 'A',
  completedAt: new Date().toISOString(), totalVolume: 0, exercises: [],
  sync: { state: 'pending' },
}
const remote = { ...entry, id: 'remote', sync: undefined }
const options = {
  initialDraft: null, fallbackFirstUserId: entry.userId, fallbackFirstWorkoutDayId: entry.workoutDayId,
  createInitialLogs: () => ({}), setActiveExerciseIndex: vi.fn(), setLogs: vi.fn(),
  restoreSessionExercises: vi.fn(), notify: vi.fn(),
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  read.mockReset().mockResolvedValue([remote])
  post.mockReset().mockResolvedValue({ debrief: null, coachPlan: null })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('после шести запусков без сети сохраняет запись, после входа подтверждает единственный ID', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  await enqueueRequest(entry)
  read.mockRejectedValue(new Error('offline'))
  for (let i = 0; i < 6; i++) {
    localStorage.clear()
    const { result, unmount } = renderHook(() => useProgramData(options))
    await waitFor(() => expect(result.current.history).toEqual([entry]))
    unmount()
    expect(loadHistory()).toEqual([entry])
    expect(await loadQueuedWorkouts()).toEqual([entry])
  }
  expect(post).not.toHaveBeenCalled()
  online.mockReturnValue(true)
  read.mockResolvedValue([remote])
  post.mockRejectedValueOnce(new WorkoutSaveError(401, ''))
  const first = renderHook(() => useProgramData(options))
  await waitFor(() => expect(loadHistory().find(item => item.id === entry.id)?.sync?.state).toBe('auth'))
  expect(loadHistory()).toHaveLength(2)
  first.unmount()
  const second = renderHook(() => useProgramData(options))
  await waitFor(() => expect(second.result.current.history.find(item => item.id === entry.id)?.sync?.state).toBe('confirmed'))
  expect(post).toHaveBeenCalledTimes(2)
  expect(loadHistory().map(item => item.id).sort()).toEqual(['local', 'remote'])
  expect(await loadQueuedWorkouts()).toEqual([])
})

it('серверная запись с тем же ID подтверждает сохранение без повторного POST', async () => {
  saveHistory([entry])
  read.mockResolvedValue([{ ...entry, totalVolume: 50, sync: undefined }])
  const { result } = renderHook(() => useProgramData(options))
  await waitFor(() => expect(result.current.history[0].totalVolume).toBe(50))
  expect(loadHistory()).toMatchObject([{ id: entry.id, sync: { state: 'confirmed' } }])
  expect(post).not.toHaveBeenCalled()
})

it('не расходует лимит при сбоях сети и 503, блокирует автоматический повтор после 400', async () => {
  saveHistory([entry])
  post.mockRejectedValueOnce(new TypeError('offline'))
  for (let i = 0; i < 5; i++) post.mockRejectedValueOnce(new WorkoutSaveError(503, ''))
  post.mockRejectedValueOnce(new WorkoutSaveError(400, ''))
  for (let i = 0; i < 7; i++) {
    const { result, unmount } = renderHook(() => useWorkoutHistory(options.notify))
    await waitFor(() => expect(post).toHaveBeenCalledTimes(i + 1))
    await waitFor(() => expect(result.current.history[0].sync?.state).toBe(i < 6 ? 'pending' : 'rejected'))
    unmount()
  }
  expect(await loadQueuedWorkouts()).toMatchObject([{ id: entry.id, sync: { state: 'rejected' } }])
  const { result } = renderHook(() => useWorkoutHistory(options.notify))
  await waitFor(() => expect(read).toHaveBeenCalledTimes(8))
  act(() => window.dispatchEvent(new Event('online')))
  expect(post).toHaveBeenCalledTimes(7)
  await act(() => result.current.retryWorkout(entry.id))
  expect(post).toHaveBeenCalledTimes(8)
  expect(loadHistory().filter(item => item.id === entry.id)).toMatchObject([{ sync: { state: 'confirmed' } }])
})

it('после HTTP 429 соблюдает Retry-After даже при перезапуске и ручном повторе', async () => {
  saveHistory([entry])
  const until = new Date(Date.now() + 120_000).toUTCString()
  post.mockRejectedValueOnce(new WorkoutSaveError(429, '', until))
  const first = renderHook(() => useWorkoutHistory(options.notify))
  await waitFor(() => expect(first.result.current.history[0].sync?.retryAt).toBe(Date.parse(until)))
  first.unmount()
  const second = renderHook(() => useWorkoutHistory(options.notify))
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  await act(() => second.result.current.retryWorkout(entry.id))
  expect(post).toHaveBeenCalledOnce()
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(until))
  act(() => window.dispatchEvent(new Event('online')))
  await waitFor(() => expect(second.result.current.history[0].sync?.state).toBe('confirmed'))
  expect(post).toHaveBeenCalledTimes(2)
})

it('срабатывает таймер, одновременные повторы не дублируют POST', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  saveHistory([{ ...entry, sync: { state: 'pending', retryAt: Date.now() + 30_000, respectDelay: true } }])
  vi.stubGlobal('indexedDB', undefined)
  const { result } = renderHook(() => useWorkoutHistory(options.notify))
  await act(() => vi.advanceTimersByTimeAsync(29_999).then(() => undefined))
  expect(post).not.toHaveBeenCalled()
  await act(async () => {
    vi.advanceTimersByTime(1)
    expect(post).toHaveBeenCalledOnce()
    window.dispatchEvent(new Event('online'))
    await result.current.retryWorkout(entry.id)
  })
  expect(post).toHaveBeenCalledOnce()
  expect(loadHistory()[0].sync?.state).toBe('confirmed')
})

it('восстанавливает из локальной истории при недоступном IndexedDB и отправляет вручную', async () => {
  vi.stubGlobal('indexedDB', undefined)
  saveHistory([{ ...entry, sync: { state: 'local' } }])
  const { result } = renderHook(() => useWorkoutHistory(options.notify))
  await waitFor(() => expect(result.current.history).toHaveLength(2))
  expect(post).not.toHaveBeenCalled()
  await act(() => result.current.retryWorkout(entry.id))
  expect(post).toHaveBeenCalledOnce()
  expect(loadHistory()[0]).toMatchObject({ id: entry.id, sync: { state: 'confirmed' } })
})

it('более ранняя версия того же дня на сервере не подтверждает свежую тренировку', async () => {
  saveHistory([entry])
  read.mockResolvedValue([{ ...entry, completedAt: new Date(Date.parse(entry.completedAt) - 60_000).toISOString() }])
  const { result } = renderHook(() => useWorkoutHistory(options.notify))
  await waitFor(() => expect(result.current.history[0].sync?.state).toBe('confirmed'))
  expect(post).toHaveBeenCalledOnce()
  expect(loadHistory()).toMatchObject([{ id: entry.id, completedAt: entry.completedAt }])
})
