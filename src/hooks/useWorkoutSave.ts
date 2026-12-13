import { useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { WorkoutDay, Screen, PostWorkoutSignalInput } from '../../shared/types'
import type { ReadinessCheckIn } from '../domain/readinessCheckIn'
import { defaultReadinessCheckIn } from '../domain/readinessCheckIn'
import {
  createWorkoutHistoryEntry,
  exercisesForReview,
  validReps,
  buildNextTargets,
  type ExerciseLog,
  type WorkoutHistoryEntry,
} from '../domain/workoutHistory'
import { isWorkoutApiConfigured, loadWorkoutHistoryFromApi, saveWorkoutEntryToApi, WorkoutSaveError } from '../data/workoutApi'
import { saveHistory } from './useProgramData'
import { isSupabaseConfigured, getSupabaseClient } from '../lib/supabaseClient'
import { saveWorkoutEntryToSupabase } from '../data/workoutRepository'
import { createInitialLogs } from './useWorkoutSession'
import { loadPlannedWorkoutsFromApi, type PlannedWorkout } from '../data/programApi'
import { apiAuthHeaders } from '../data/apiAuth'

type UseWorkoutSaveOptions = {
  activeUserId: string
  activeWorkoutDay: WorkoutDay
  activeExerciseIndex: number
  readinessCheckIn?: ReadinessCheckIn | null
  logs: Record<string, ExerciseLog>
  // Issue #419: непустой ответ атлета на вопрос после тренировки либо null.
  // Пустой/нетронутый ответ вызывающий передаёт как null (аналог #246).
  postWorkoutSignal?: PostWorkoutSignalInput | null
  history: WorkoutHistoryEntry[]
  setHistory: Dispatch<SetStateAction<WorkoutHistoryEntry[]>>
  setPlannedWorkouts: Dispatch<SetStateAction<PlannedWorkout[]>>
  clearActiveWorkoutDraft: () => void
  reloadProgramDataForUser: (userId: string, toastMessage?: string) => Promise<void>
  setActiveExerciseIndex: Dispatch<SetStateAction<number>>
  setLogs: Dispatch<SetStateAction<Record<string, ExerciseLog>>>
  setReadinessCheckIn: Dispatch<SetStateAction<ReadinessCheckIn>>
  setReadinessTouched: Dispatch<SetStateAction<boolean>>
  // Issue #419: сброс ответа на вопрос после успешного сохранения.
  setDeviationAnswer: Dispatch<SetStateAction<string>>
  navigate: (screen: Screen, options?: { allowReviewExit?: boolean }) => void
  notify: (message: string) => void
}

export function useWorkoutSave({
  activeUserId,
  activeWorkoutDay,
  activeExerciseIndex,
  readinessCheckIn,
  logs,
  postWorkoutSignal,
  history,
  setHistory,
  setPlannedWorkouts,
  clearActiveWorkoutDraft,
  reloadProgramDataForUser,
  setActiveExerciseIndex,
  setLogs,
  setReadinessCheckIn,
  setReadinessTouched,
  setDeviationAnswer,
  navigate,
  notify,
}: UseWorkoutSaveOptions) {
  const [isSavingWorkout, setIsSavingWorkout] = useState(false)
  const savingRef = useRef(false)
  const rejected = useRef<string | null>(null)

  async function saveWorkoutAndExit() {
    if (savingRef.current || !activeWorkoutDay.exercises.length) return
    const exercises = exercisesForReview(activeWorkoutDay.exercises, activeExerciseIndex, logs)
    for (const exercise of exercises) {
      const bad = logs[exercise.id]?.sets.findIndex(set =>
        set.completed && (!validReps(set.reps) || !(set.rpe >= 1 && set.rpe <= 10) || !(set.weight >= 0 && set.weight <= 1000)),
      ) ?? -1
      if (bad >= 0) {
        setActiveExerciseIndex(activeWorkoutDay.exercises.indexOf(exercise))
        notify(`Исправьте подход ${bad + 1} в упражнении «${exercise.name}». Проверьте вес, повторы или секунды и запас повторов.`)
        navigate('session')
        return
      }
    }
    // Новая метка времени при повторном нажатии не считается исправлением.
    const input = JSON.stringify([activeUserId, activeWorkoutDay.id, exercises, logs, readinessCheckIn, postWorkoutSignal])
    if (rejected.current === input) {
      notify('Тренировка не сохранена. Вернитесь к тренировке и исправьте данные перед повторной отправкой.')
      return
    }
    const baseEntry = createWorkoutHistoryEntry({
      userId: activeUserId,
      workoutDayId: activeWorkoutDay.id,
      workoutDayName: activeWorkoutDay.name,
      exercises, logs, readinessCheckIn, postWorkoutSignal, history,
    })
    const nextHistory = [baseEntry, ...history.filter(item => item.id !== baseEntry.id)]
    const publishHistory = (entries = nextHistory) => {
      setHistory(entries)
      saveHistory(entries)
    }

    savingRef.current = true
    setIsSavingWorkout(true)
    try {
      if (isWorkoutApiConfigured) {
        let saved = false
        let summary: string | undefined
        try {
          const result = await saveWorkoutEntryToApi(baseEntry)
          saved = true
          summary = result?.debrief?.summary
        } catch (error) {
          if (error instanceof WorkoutSaveError && error.status >= 400 && error.status < 500 && error.status !== 401) {
            if (error.status === 400) rejected.current = input
            notify(`Тренировка не сохранена (HTTP ${error.status}). Вернитесь к тренировке и проверьте данные.`)
            return
          }
          publishHistory()
          const apiBase = import.meta.env.VITE_API_BASE_URL as string | undefined
          if (apiBase) {
            const { enqueueRequest } = await import('../lib/offlineQueue')
            await enqueueRequest(`${apiBase}/api/workout-history`, 'POST', baseEntry, apiAuthHeaders({ 'Content-Type': 'application/json' }))
          }
          notify('Сохранено локально. Отправим в базу при появлении интернета.')
        }
        if (saved) {
          // После подтверждения POST сбой чтения не должен повторять запись.
          const remote = await loadWorkoutHistoryFromApi().catch(() => null)
          publishHistory(remote?.some(item => item.id === baseEntry.id) ? remote : nextHistory)
          clearActiveWorkoutDraft()
          try {
            setPlannedWorkouts(await loadPlannedWorkoutsFromApi(activeUserId))
          } catch { /* обновится при следующей загрузке */ }
          await reloadProgramDataForUser(activeUserId).catch(() => undefined)
          notify(summary ? `Тренировка сохранена. ${summary}` : 'Тренировка сохранена в базе')
        }
      } else {
        publishHistory()
        if (isSupabaseConfigured) {
          try {
            const client = await getSupabaseClient()
            if (!client) throw new Error('Supabase client unavailable')
            await saveWorkoutEntryToSupabase(client, baseEntry)
            clearActiveWorkoutDraft()
            notify('Тренировка сохранена в базе')
          } catch {
            notify('Сохранено локально, но база не ответила')
          }
        } else {
          clearActiveWorkoutDraft()
          notify('Тренировка сохранена')
        }
      }
      rejected.current = null
      setActiveExerciseIndex(0)
      const targets = buildNextTargets(nextHistory.filter(workout => workout.userId === activeUserId))
      setLogs(createInitialLogs(activeWorkoutDay, targets))
      setReadinessCheckIn(defaultReadinessCheckIn)
      setReadinessTouched(false)
      setDeviationAnswer('')
      navigate('home', { allowReviewExit: true })
    } finally {
      savingRef.current = false
      setIsSavingWorkout(false)
    }
  }

  return {
    saveWorkoutAndExit,
    isSavingWorkout,
    isWorkoutStorageConfigured: isWorkoutApiConfigured || isSupabaseConfigured,
  }
}
