import { useCallback, useEffect, useState } from 'react'
import type { ExercisePlan, WorkoutDay  } from '../../shared/types'
import {
  fallbackProgramData,
  isProgramApiConfigured,
  loadPlannedWorkoutsFromApi,
  loadProgramDataFromApi,
  type PlannedWorkout,
  type ProgramData,
} from '../data/programApi'
import { loadCachedProgramData, saveCachedProgramData } from '../data/programDataCache'
import { isSupabaseConfigured, getSupabaseClient } from '../lib/supabaseClient'
import { loadWorkoutHistoryFromSupabase } from '../data/workoutRepository'
import { isWorkoutApiConfigured, loadActiveWorkoutDraftFromApi, loadWorkoutHistoryFromApi } from '../data/workoutApi'
import { buildNextTargets, type ExerciseLog, type WorkoutHistoryEntry } from '../domain/workoutHistory'
import { clearLocalActiveWorkoutDraft, closedAt, draftId, loadActiveWorkoutDraft, saveActiveWorkoutDraft } from '../data/workoutDraftStorage'

export const WORKOUT_HISTORY_STORAGE_KEY = 'ai-gym-trainer:v0.1:history'
export const ACTIVE_USER_STORAGE_KEY = 'ai-gym-trainer:v0.1:active-user'

export type ActiveWorkoutDraft = {
  userId: string
  workoutDayId: string
  activeExerciseIndex: number
  logs: Record<string, ExerciseLog>
  /**
   * Issue #242: состав дня сессии, включая добавленные (`-extra-`) и
   * заменённые (`-replacement-`) упражнения. Без него после перезагрузки
   * день восстанавливался из планового, логи на добавленных упражнениях
   * становились сиротскими, и `createWorkoutHistoryEntry` молча их
   * отбрасывал — выполненные подходы не доезжали до истории.
   *
   * Необязательное поле: черновики старого формата читаются как прежде.
   */
  exercises?: ExercisePlan[]
  savedAt: string
}

export function loadHistory(): WorkoutHistoryEntry[] {
  try {
    const raw = window.localStorage.getItem(WORKOUT_HISTORY_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveHistory(history: WorkoutHistoryEntry[]) {
  window.localStorage.setItem(WORKOUT_HISTORY_STORAGE_KEY, JSON.stringify(history))
}

/**
 * Persist the active user ID to localStorage AND sessionStorage.
 *
 * iOS Safari aggressively evicts localStorage when device storage is low
 * and can kill background tabs. By keeping the user ID in BOTH:
 *  - localStorage: survives full app restarts
 *  - sessionStorage: survives page refreshes within the same tab
 *    (more reliable on iOS Safari — sessionStorage is less likely to
 *    be evicted because it's tied to the tab, not the origin)
 *
 * Without this, when Safari evicts localStorage, the app falls back to
 * the first user in fallback data (vyacheslav) — which means Oleg
 * sees Vyacheslav's profile after a page refresh.
 */
export function persistActiveUserId(userId: string) {
  try {
    window.localStorage.setItem(ACTIVE_USER_STORAGE_KEY, userId)
  } catch { /* localStorage may be unavailable */ }
  try {
    window.sessionStorage.setItem(ACTIVE_USER_STORAGE_KEY, userId)
  } catch { /* sessionStorage may be unavailable */ }
}

export function loadPersistedActiveUserId(): string | null {
  // Try sessionStorage first (more reliable on iOS Safari for same-tab refresh),
  // then localStorage (survives full restarts).
  try {
    const fromSession = window.sessionStorage.getItem(ACTIVE_USER_STORAGE_KEY)
    if (fromSession) return fromSession
  } catch { /* ignore */ }
  try {
    const fromLocal = window.localStorage.getItem(ACTIVE_USER_STORAGE_KEY)
    if (fromLocal) return fromLocal
  } catch { /* ignore */ }
  return null
}

// Issue #368: пока программа не пришла из базы (или из сохранённой копии),
// приложение не показывает мок из mockProgram.ts как реальные данные.
export type ProgramLoadState =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'error'; httpStatus: number | null }

function httpStatusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

type UseProgramDataOptions = {
  initialDraft: ActiveWorkoutDraft | null
  fallbackFirstUserId: string
  fallbackFirstWorkoutDayId: string
  createInitialLogs: (workoutDay: WorkoutDay | undefined, targets?: Record<string, number>) => Record<string, ExerciseLog>
  setActiveExerciseIndex: (index: number) => void
  setLogs: (logs: Record<string, ExerciseLog>) => void
  // Issue #242: вернуть в сессию состав дня из черновика (extra/replacement).
  restoreSessionExercises: (draft: ActiveWorkoutDraft) => void
  notify: (message: string) => void
}

export function useProgramData({
  initialDraft,
  fallbackFirstUserId,
  fallbackFirstWorkoutDayId,
  createInitialLogs,
  setActiveExerciseIndex,
  setLogs,
  restoreSessionExercises,
  notify,
}: UseProgramDataOptions) {
  const [programData, setProgramData] = useState<ProgramData>(fallbackProgramData)
  // Без настроенного API (dev/тесты) мок — единственный источник, ждать нечего.
  const [programLoad, setProgramLoad] = useState<ProgramLoadState>(
    isProgramApiConfigured ? { status: 'loading' } : { status: 'ready' },
  )
  const [loadAttempt, setLoadAttempt] = useState(0)
  const retryProgramLoad = () => {
    setProgramLoad({ status: 'loading' })
    setLoadAttempt((attempt) => attempt + 1)
  }
  // Priority for initial activeUserId:
  //   1. Draft's userId (if a workout was in progress)
  //   2. Persisted active user (from localStorage/sessionStorage — survives
  //      Safari tab eviction)
  //   3. Fallback first user (vyacheslav — last resort)
  const [activeUserId, setActiveUserIdState] = useState(
    initialDraft?.userId ?? loadPersistedActiveUserId() ?? fallbackFirstUserId
  )
  // Wrap setActiveUserId to also persist to localStorage + sessionStorage.
  // This ensures the selected user survives page refreshes even when the
  // workout draft is lost (iOS Safari localStorage eviction).
  const setActiveUserId = useCallback((userId: string) => {
    setActiveUserIdState(userId)
    persistActiveUserId(userId)
  }, [])
  const [activeWorkoutDayId, setActiveWorkoutDayId] = useState(initialDraft?.workoutDayId ?? fallbackFirstWorkoutDayId)
  const [history, setHistory] = useState<WorkoutHistoryEntry[]>(loadHistory)
  const [plannedWorkouts, setPlannedWorkouts] = useState<PlannedWorkout[]>([])
  const [restoredDraftKey, setRestoredDraftKey] = useState<string | null>(
    initialDraft ? `${initialDraft.userId}:${initialDraft.workoutDayId}` : null,
  )

  useEffect(() => {
    if (!isProgramApiConfigured) return
    let cancelled = false
    const applyProgramData = (remoteProgramData: ProgramData) => {
      setProgramData(remoteProgramData)
      const firstUser = remoteProgramData.users[0]
      if (!firstUser) return
      setActiveUserIdState((currentUserId) => {
        const nextUserId = remoteProgramData.users.some((user) => user.id === currentUserId) ? currentUserId : firstUser.id
        const nextDays = remoteProgramData.workoutDaysByUser[nextUserId] ?? remoteProgramData.workoutDays
        const draftForUser = loadActiveWorkoutDraft(nextUserId)
        const matchedDraftDay = draftForUser ? nextDays.find((day) => day.id === draftForUser.workoutDayId) : undefined
        const nextDay = matchedDraftDay ?? nextDays[0]
        if (draftForUser) {
          setActiveWorkoutDayId(draftForUser.workoutDayId)
          setActiveExerciseIndex(draftForUser.activeExerciseIndex)
          setLogs(draftForUser.logs)
          restoreSessionExercises(draftForUser)
        } else if (nextDay) {
          setActiveWorkoutDayId(nextDay.id)
          const userTargets = buildNextTargets(loadHistory().filter((workout) => workout.userId === nextUserId))
          setLogs(createInitialLogs(nextDay, userTargets))
        }
        return nextUserId
      })
      // Persist the resolved user ID (may differ from initial if API
      // returned different users than fallback).
      // We read it synchronously after setActiveUserIdState returns.
      // The actual persisted value is set in the next render via
      // setActiveUserId wrapper, but we also persist here for safety.
    }
    loadProgramDataFromApi()
      .then((remoteProgramData) => {
        if (cancelled) return
        saveCachedProgramData(remoteProgramData)
        applyProgramData(remoteProgramData)
        setProgramLoad({ status: 'ready' })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        // Issue #368: вместо мока — последняя удачная копия; нет копии — экран
        // ошибки с кодом ответа и повтором.
        const cachedProgramData = loadCachedProgramData()
        if (!cachedProgramData) {
          setProgramLoad({ status: 'error', httpStatus: httpStatusOf(error) })
          return
        }
        applyProgramData(cachedProgramData)
        setProgramLoad({ status: 'ready' })
        notify('Программа из базы недоступна, показываем сохранённую')
      })
    return () => {
      cancelled = true
    }
  }, [loadAttempt, setActiveExerciseIndex, setLogs, createInitialLogs, restoreSessionExercises, notify])

  useEffect(() => {
    if (!activeUserId || programLoad.status !== 'ready') return
    let cancelled = false
    const before = loadActiveWorkoutDraft(activeUserId)
    const restore = (draft: ActiveWorkoutDraft) => {
      setActiveWorkoutDayId(draft.workoutDayId)
      setActiveExerciseIndex(draft.activeExerciseIndex)
      setLogs(draft.logs)
      restoreSessionExercises(draft)
      setRestoredDraftKey(draftId(draft))
    }
    // При смене профиля доступен и локальный черновик без связи.
    void Promise.resolve().then(async () => {
      if (cancelled) return
      if (before && loadActiveWorkoutDraft(activeUserId)?.savedAt === before.savedAt) restore(before)
      if (!isWorkoutApiConfigured) return
      const remote = await loadActiveWorkoutDraftFromApi(activeUserId, before?.workoutDayId)
      if (cancelled || !remote) return
      // Сравниваем с диском после GET, а не с initialDraft первого рендера.
      const current = loadActiveWorkoutDraft(activeUserId)
      if (current?.savedAt !== before?.savedAt || current?.workoutDayId !== before?.workoutDayId) return
      if ('closedAt' in remote) {
        const at = Date.parse(remote.closedAt)
        if (current && at >= Date.parse(current.savedAt)) {
          clearLocalActiveWorkoutDraft(draftId(current), at)
          setRestoredDraftKey(null)
          setLogs({})
          setActiveExerciseIndex(0)
          restoreSessionExercises({ ...current, exercises: [], logs: {} })
        }
        return
      }
      if (remote.userId !== activeUserId || (current && remote.workoutDayId !== current.workoutDayId)) return
      const at = Date.parse(remote.savedAt)
      if (!(at > closedAt(draftId(remote))) || (current && at <= Date.parse(current.savedAt))) return
      saveActiveWorkoutDraft(remote)
      restore(remote)
      notify('Черновик тренировки восстановлен')
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [activeUserId, programLoad.status, setActiveExerciseIndex, setLogs, restoreSessionExercises, notify])

  useEffect(() => {
    let cancelled = false
    const loader = isWorkoutApiConfigured
      ? loadWorkoutHistoryFromApi()
      : isSupabaseConfigured
        ? getSupabaseClient().then((client) => {
            if (!client) throw new Error('Supabase client unavailable')
            return loadWorkoutHistoryFromSupabase(client)
          })
        : null

    if (!loader) return

    loader
      .then((remoteHistory) => {
        if (cancelled) return
        setHistory(remoteHistory)
        saveHistory(remoteHistory)
      })
      .catch(() => {
        if (!cancelled) notify('База недоступна, работаем локально')
      })
    return () => {
      cancelled = true
    }
  }, [notify])

  useEffect(() => {
    if (!isProgramApiConfigured || !activeUserId) return
    let cancelled = false
    loadPlannedWorkoutsFromApi(activeUserId)
      .then((items) => {
        if (!cancelled) setPlannedWorkouts(items)
      })
      .catch(() => {
        if (!cancelled) notify('Календарь недоступен')
      })
    return () => {
      cancelled = true
    }
  }, [activeUserId, notify])

  return {
    programData,
    setProgramData,
    activeUserId,
    setActiveUserId,
    activeWorkoutDayId,
    setActiveWorkoutDayId,
    history,
    setHistory,
    plannedWorkouts,
    setPlannedWorkouts,
    restoredDraftKey,
    setRestoredDraftKey,
    programLoad,
    retryProgramLoad,
  }
}
