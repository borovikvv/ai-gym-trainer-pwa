import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { fallbackProgramData } from '../data/programApi'
import { loadActiveWorkoutDraftFromApi } from '../data/workoutApi'
import { useProgramData } from './useProgramData'
import { loadActiveWorkoutDraft, saveActiveWorkoutDraft, useDraftAutosave } from './useDraftAutosave'

vi.mock('../data/workoutApi', () => ({
  isWorkoutApiConfigured: true,
  loadActiveWorkoutDraftFromApi: vi.fn(),
  loadWorkoutHistoryFromApi: vi.fn().mockResolvedValue([]),
  clearWorkoutDraftFromApi: vi.fn().mockResolvedValue(undefined),
  saveWorkoutDraftToApi: vi.fn().mockResolvedValue(undefined),
}))

const exercise = { ...fallbackProgramData.workoutDays[0].exercises[0], id: 'squat-replacement-1' }
const draft = (count: number, userId = 'oleg', workoutDayId = 'day') => ({
  id: userId + ':' + workoutDayId, userId, workoutDayId, activeExerciseIndex: 0,
  savedAt: new Date(Date.now() - (10 - count) * 10000).toISOString(),
  exercises: [exercise, { ...exercise, id: 'row-extra-2' }],
  logs: { [exercise.id]: { exerciseId: exercise.id, pain: false,
    sets: Array.from({ length: count }, () => ({ weight: 20, reps: 8, rpe: 7, completed: true })),
  } },
})
const read = vi.mocked(loadActiveWorkoutDraftFromApi)
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  read.mockReset()
})

function restore() {
  const local = draft(3)
  saveActiveWorkoutDraft(local)
  let resolve!: (value: Awaited<ReturnType<typeof loadActiveWorkoutDraftFromApi>>) => void
  read.mockReturnValue(new Promise(done => { resolve = done }))
  const options = {
    initialDraft: local, fallbackFirstUserId: local.userId, fallbackFirstWorkoutDayId: local.workoutDayId,
    setLogs: vi.fn(), restoreSessionExercises: vi.fn(), createInitialLogs: () => ({}),
    setActiveExerciseIndex: vi.fn(), notify: vi.fn(),
  }
  const { result } = renderHook(() => useProgramData(options))
  return { ...options, result, resolve }
}

it.each([null, 1])('сохраняет три локальных подхода и состав при ответе %s (#490)', async count => {
  const hook = restore()
  await act(async () => hook.resolve(count ? draft(count) : null))
  expect(loadActiveWorkoutDraft()?.logs).toEqual(hook.initialDraft.logs)
  expect(loadActiveWorkoutDraft()?.exercises).toEqual(hook.initialDraft.exercises)
  expect(hook.result.current.restoredDraftKey).toBe('oleg:day')
  expect(hook.setLogs).not.toHaveBeenCalledWith(draft(1).logs)
})

it('правка во время GET важнее его ответа', async () => {
  const hook = restore()
  await waitFor(() => expect(read).toHaveBeenCalled())
  const fourth = draft(4)
  saveActiveWorkoutDraft(fourth)
  await act(async () => hook.resolve(draft(5)))
  expect(loadActiveWorkoutDraft()?.logs).toEqual(fourth.logs)
  expect(hook.setLogs).not.toHaveBeenCalledWith(draft(5).logs)
})

it('принимает свежий черновик той же сессии вместе с заменой и дополнением', async () => {
  const hook = restore()
  const newer = draft(5)
  await act(async () => hook.resolve(newer))
  await waitFor(() => expect(hook.setLogs).toHaveBeenCalledWith(newer.logs))
  expect(hook.restoreSessionExercises).toHaveBeenCalledWith(expect.objectContaining({ exercises: newer.exercises }))
})

it.each([['oleg', 'another'], ['another', 'day']])('не смешивает %s и %s', async (user, day) => {
  const hook = restore()
  await act(async () => hook.resolve(draft(5, user, day)))
  expect(loadActiveWorkoutDraft()?.logs).toEqual(hook.initialDraft.logs)
  expect(hook.result.current.activeUserId).toBe('oleg')
})

it('поздний GET не возвращает отменённую сессию', async () => {
  const hook = restore()
  const { result } = renderHook(() => useDraftAutosave({
    initialDraft: hook.initialDraft, activeUserId: 'oleg', workoutDayId: 'day',
    activeExerciseIndex: 0, sessionExercises: [exercise], formatDateTime: String,
  }))
  await act(async () => result.current.clearActiveWorkoutDraft())
  await act(async () => hook.resolve(draft(2)))
  expect(loadActiveWorkoutDraft()).toBeNull()
})

it('отличает подтверждённое завершение от пустого ответа', async () => {
  const hook = restore()
  await act(async () => hook.resolve({ closedAt: new Date().toISOString() }))
  expect(loadActiveWorkoutDraft('oleg')).toBeNull()
  expect(hook.result.current.restoredDraftKey).toBeNull()
})

it('хранит отдельные версии по профилям и дням', () => {
  saveActiveWorkoutDraft(draft(3))
  saveActiveWorkoutDraft(draft(1, 'oleg', 'another'))
  saveActiveWorkoutDraft(draft(2, 'other'))
  expect(loadActiveWorkoutDraft('oleg', 'day')?.logs).toEqual(draft(3).logs)
  expect(loadActiveWorkoutDraft('oleg')?.logs).toEqual(draft(1).logs)
  expect(loadActiveWorkoutDraft('other')?.logs).toEqual(draft(2).logs)
})
