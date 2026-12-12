import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkoutSave } from './useWorkoutSave'
import { defaultReadinessCheckIn } from '../domain/readinessCheckIn'
import { WorkoutSaveError } from '../data/workoutApi'
import { loadPlannedWorkoutsFromApi } from '../data/programApi'
import { saveHistory } from './useProgramData'
import type { WorkoutDay } from '../../shared/types'

vi.mock('../data/programApi', () => ({ loadPlannedWorkoutsFromApi: vi.fn() }))

vi.mock('./useProgramData', () => ({ saveHistory: vi.fn() }))

const workoutApi = vi.hoisted(() => ({
  configured: false,
  saveWorkoutEntryToApi: vi.fn(),
  loadWorkoutHistoryFromApi: vi.fn(),
}))

vi.mock('../data/workoutApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../data/workoutApi')>()
  return {
    ...actual,
    get isWorkoutApiConfigured() {
      return workoutApi.configured
    },
    saveWorkoutEntryToApi: workoutApi.saveWorkoutEntryToApi,
    loadWorkoutHistoryFromApi: workoutApi.loadWorkoutHistoryFromApi,
  }
})

const offlineQueue = vi.hoisted(() => ({ enqueueRequest: vi.fn() }))

vi.mock('../lib/offlineQueue', () => ({ enqueueRequest: offlineQueue.enqueueRequest }))

beforeEach(() => {
  vi.mocked(loadPlannedWorkoutsFromApi).mockReset().mockResolvedValue([])
  vi.mocked(saveHistory).mockClear()
  workoutApi.configured = false
  workoutApi.saveWorkoutEntryToApi.mockReset()
  workoutApi.loadWorkoutHistoryFromApi.mockReset().mockResolvedValue([])
  offlineQueue.enqueueRequest.mockReset().mockResolvedValue(undefined)
})

const workoutDay: WorkoutDay = {
  id: 'day-a',
  name: 'День A',
  exercises: [
    {
      id: 'squat',
      name: 'Присед',
      sets: 3,
      reps: 10,
      weight: 50,
      restSeconds: 90,
    },
  ],
} as unknown as WorkoutDay

function makeOptions(overrides: Partial<Parameters<typeof useWorkoutSave>[0]> = {}) {
  return {
    activeUserId: 'vyacheslav',
    activeWorkoutDay: workoutDay,
    activeExerciseIndex: 0,
    readinessCheckIn: null,
    logs: {},
    history: [],
    setHistory: vi.fn(),
    setPlannedWorkouts: vi.fn(),
    clearActiveWorkoutDraft: vi.fn(),
    reloadProgramDataForUser: vi.fn().mockResolvedValue(undefined),
    setActiveExerciseIndex: vi.fn(),
    setLogs: vi.fn(),
    setReadinessCheckIn: vi.fn(),
    setReadinessTouched: vi.fn(),
    setDeviationAnswer: vi.fn(),
    navigate: vi.fn(),
    notify: vi.fn(),
    ...overrides,
  } as Parameters<typeof useWorkoutSave>[0]
}

describe('useWorkoutSave — issue #249: user rating removed', () => {
  it('saves an entry without userRating', async () => {
    const setHistory = vi.fn()
    const { result } = renderHook(() =>
      useWorkoutSave(makeOptions({ setHistory })),
    )

    await act(async () => { await result.current.saveWorkoutAndExit() })

    const [savedEntry] = setHistory.mock.calls[0][0]
    expect(savedEntry.userRating).toBeUndefined()
  })

  it('no longer accepts a userRating option', () => {
    // Issue #249: userRating удалён из UseWorkoutSaveOptions. Если поле вернут,
    // директива ниже перестанет находить ошибку и сломает сборку.
    // @ts-expect-error — userRating не входит в UseWorkoutSaveOptions
    const rejectedOptions = makeOptions({ userRating: 4 })
    expect(rejectedOptions).toBeDefined()
  })
})

describe('useWorkoutSave — issue #255: readiness check-in reset between workouts', () => {
  it('resets readinessCheckIn and readinessTouched after saving', async () => {
    const setReadinessCheckIn = vi.fn()
    const setReadinessTouched = vi.fn()
    const { result } = renderHook(() =>
      useWorkoutSave(makeOptions({ setReadinessCheckIn, setReadinessTouched })),
    )

    await act(async () => { await result.current.saveWorkoutAndExit() })

    expect(setReadinessCheckIn).toHaveBeenCalledWith(defaultReadinessCheckIn)
    expect(setReadinessTouched).toHaveBeenCalledWith(false)
  })
})

describe('useWorkoutSave — issue #419: сигнал ответа атлета', () => {
  const signal = {
    exerciseId: 'squat',
    exerciseName: 'Присед',
    assignedWeight: 77.5,
    actualWeight: 80,
    deviation: 2.5,
    responseText: 'было легко',
  }

  it('передаёт postWorkoutSignal в сохраняемую запись', async () => {
    const setHistory = vi.fn()
    const { result } = renderHook(() =>
      useWorkoutSave(makeOptions({ setHistory, postWorkoutSignal: signal })),
    )

    await act(async () => { await result.current.saveWorkoutAndExit() })

    const [savedEntry] = setHistory.mock.calls[0][0]
    expect(savedEntry.postWorkoutSignal).toEqual(signal)
  })

  it('сбрасывает ответ после сохранения', async () => {
    const setDeviationAnswer = vi.fn()
    const { result } = renderHook(() =>
      useWorkoutSave(makeOptions({ setDeviationAnswer })),
    )

    await act(async () => { await result.current.saveWorkoutAndExit() })

    expect(setDeviationAnswer).toHaveBeenCalledWith('')
  })
})

describe('useWorkoutSave — issue #465: 4xx не уходит в очередь', () => {
  beforeEach(() => {
    workoutApi.configured = true
    vi.stubEnv('VITE_API_BASE_URL', 'http://api.test')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('4xx — не ставит в очередь и говорит «тренировка не сохранена»', async () => {
    workoutApi.saveWorkoutEntryToApi.mockRejectedValue(new WorkoutSaveError(400, 'bad body'))
    const notify = vi.fn()
    const { result } = renderHook(() => useWorkoutSave(makeOptions({ notify })))

    await act(async () => { await result.current.saveWorkoutAndExit() })

    expect(offlineQueue.enqueueRequest).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Тренировка не сохранена'))
  })

  it('сетевой сбой — по-прежнему очередь и «сохранено локально»', async () => {
    workoutApi.saveWorkoutEntryToApi.mockRejectedValue(new Error('network down'))
    const notify = vi.fn()
    const { result } = renderHook(() => useWorkoutSave(makeOptions({ notify })))

    await act(async () => { await result.current.saveWorkoutAndExit() })

    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledOnce()
    expect(workoutApi.loadWorkoutHistoryFromApi).not.toHaveBeenCalled()
    expect(offlineQueue.enqueueRequest).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith('Сохранено локально. Отправим в базу при появлении интернета.')
  })

  it('401 — остаётся в очереди, не «отказ»', async () => {
    workoutApi.saveWorkoutEntryToApi.mockRejectedValue(new WorkoutSaveError(401, 'unauthorized'))
    const notify = vi.fn()
    const { result } = renderHook(() => useWorkoutSave(makeOptions({ notify })))

    await act(async () => { await result.current.saveWorkoutAndExit() })

    expect(offlineQueue.enqueueRequest).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith('Сохранено локально. Отправим в базу при появлении интернета.')
  })
})

describe('исправление отклонённой тренировки (#491)', () => {
  const set = { weight: 50, reps: 8, rpe: 8, completed: true }
  const logs = (reps: number) => ({
    squat: { exerciseId: 'squat', pain: false, sets: [set, { ...set, reps }, { ...set, reps: 0, completed: false }] },
  })

  it('проверяет завершённые подходы из старого черновика до отправки', async () => {
    workoutApi.configured = true
    const options = makeOptions({ logs: logs(0) })
    const { result } = renderHook(() => useWorkoutSave(options))
    await act(() => result.current.saveWorkoutAndExit())
    expect(workoutApi.saveWorkoutEntryToApi).not.toHaveBeenCalled()
    expect(options.setHistory).not.toHaveBeenCalled()
    expect(options.clearActiveWorkoutDraft).not.toHaveBeenCalled()
    expect(options.notify).toHaveBeenCalled()
  })

  it('после HTTP 400 сохраняет итоги, ждёт исправления и записывает одну сессию', async () => {
    workoutApi.configured = true
    workoutApi.saveWorkoutEntryToApi.mockRejectedValueOnce(new WorkoutSaveError(400, 'bad body'))
      .mockImplementationOnce(async entry => { workoutApi.loadWorkoutHistoryFromApi.mockResolvedValue([entry]) })
    const options = makeOptions()
    const { result, rerender } = renderHook((reps: number) => useWorkoutSave({ ...options, logs: logs(reps) }), { initialProps: 8 })
    await act(() => result.current.saveWorkoutAndExit())
    await act(() => result.current.saveWorkoutAndExit())
    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledTimes(1)
    for (const fn of [options.setHistory, options.setLogs, options.clearActiveWorkoutDraft, options.navigate,
      options.setReadinessCheckIn, options.setDeviationAnswer, offlineQueue.enqueueRequest]) {
      expect(fn).not.toHaveBeenCalled()
    }
    expect(result.current.isSavingWorkout).toBe(false)
    rerender(9)
    await act(() => result.current.saveWorkoutAndExit())
    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledTimes(2)
    expect(options.setHistory).toHaveBeenCalledWith([expect.objectContaining({
      exercises: [expect.objectContaining({ sets: logs(9).squat.sets })],
    })])
    expect(options.clearActiveWorkoutDraft).toHaveBeenCalledOnce()
    expect(options.navigate).toHaveBeenCalledWith('home', { allowReviewExit: true })
  })
})

describe('обновление после подтверждённого POST (#500)', () => {
  beforeEach(() => {
    workoutApi.configured = true
    vi.stubEnv('VITE_API_BASE_URL', 'http://api.test')
    workoutApi.saveWorkoutEntryToApi.mockResolvedValue({ debrief: { qualityScore: 75 } })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('при недоступной истории оставляет одну сессию с серверным итогом и закрывает черновик', async () => {
    workoutApi.loadWorkoutHistoryFromApi.mockRejectedValue(new Error('offline'))
    const options = makeOptions()
    const { result } = renderHook(() => useWorkoutSave(options))
    await act(() => result.current.saveWorkoutAndExit())
    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledOnce()
    expect(workoutApi.loadWorkoutHistoryFromApi).toHaveBeenCalledTimes(2)
    expect(offlineQueue.enqueueRequest).not.toHaveBeenCalled()
    expect(options.clearActiveWorkoutDraft).toHaveBeenCalledOnce()
    const saved = [expect.objectContaining({ debrief: { qualityScore: 75 } })]
    expect(options.setHistory).toHaveBeenLastCalledWith(saved)
    expect(saveHistory).toHaveBeenLastCalledWith(saved)
    expect(options.navigate).toHaveBeenCalledWith('home', { allowReviewExit: true })
    expect(options.notify).toHaveBeenCalledOnce()
  })

  it('повторяет только неудачные чтения и принимает восстановленную историю без дубля', async () => {
    workoutApi.loadWorkoutHistoryFromApi.mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async () => [
        { ...workoutApi.saveWorkoutEntryToApi.mock.calls[0][0], totalVolume: 123 },
        { id: 'previous' },
      ])
    const options = makeOptions()
    const { result } = renderHook(() => useWorkoutSave(options))
    await act(() => result.current.saveWorkoutAndExit())
    expect(workoutApi.loadWorkoutHistoryFromApi).toHaveBeenCalledTimes(2)
    expect(loadPlannedWorkoutsFromApi).toHaveBeenCalledOnce()
    expect(options.reloadProgramDataForUser).toHaveBeenCalledOnce()
    expect(options.setHistory).toHaveBeenLastCalledWith([expect.objectContaining({ totalVolume: 123 }), { id: 'previous' }])
    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledOnce()
    expect(offlineQueue.enqueueRequest).not.toHaveBeenCalled()
  })

  it('повторяет чтение календаря и программы независимо от истории', async () => {
    vi.mocked(loadPlannedWorkoutsFromApi).mockRejectedValueOnce(new Error('offline'))
    const reload = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const options = makeOptions({ reloadProgramDataForUser: reload })
    const { result } = renderHook(() => useWorkoutSave(options))
    await act(() => result.current.saveWorkoutAndExit())
    expect(reload).toHaveBeenCalledTimes(2)
    expect(loadPlannedWorkoutsFromApi).toHaveBeenCalledTimes(2)
    expect(options.setPlannedWorkouts).toHaveBeenCalledOnce()
    expect(workoutApi.loadWorkoutHistoryFromApi).toHaveBeenCalledOnce()
    expect(workoutApi.saveWorkoutEntryToApi).toHaveBeenCalledOnce()
    expect(offlineQueue.enqueueRequest).not.toHaveBeenCalled()
  })
})
