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
import { isWorkoutApiConfigured, loadWorkoutHistoryFromApi, saveWorkoutEntryToApi } from '../data/workoutApi'
import { failureStatus, queueWorkout, type useWorkoutHistory } from './useWorkoutHistory'
import { isSupabaseConfigured, getSupabaseClient } from '../lib/supabaseClient'
import { saveWorkoutEntryToSupabase } from '../data/workoutRepository'
import { createInitialLogs } from './useWorkoutSession'
import { loadPlannedWorkoutsFromApi, type PlannedWorkout } from '../data/programApi'
import { mergeRemoteHistory } from '../domain/workoutSync'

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
  updateHistory: ReturnType<typeof useWorkoutHistory>['updateHistory']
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

// #500. Только чтение после подтверждённой записи. У каждого ресурса
// одна независимая повторная попытка, затем остаются локальные данные.
async function refreshAfterSave<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return read().catch(() => null)
  }
}

export function useWorkoutSave({
  activeUserId,
  activeWorkoutDay,
  activeExerciseIndex,
  readinessCheckIn,
  logs,
  postWorkoutSignal,
  history,
  updateHistory,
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
    let nextHistory = history
    const publishHistory = (entry: WorkoutHistoryEntry) => updateHistory(items => {
      nextHistory = [entry, ...items.filter(item => item.id !== entry.id)]
      return nextHistory
    }, entry.sync?.state === 'local')

    savingRef.current = true
    setIsSavingWorkout(true)
    try {
      if (isWorkoutApiConfigured) {
        let saved = false
        let summary: string | undefined
        try {
          const result = await saveWorkoutEntryToApi(baseEntry)
          saved = true
          if (result?.debrief) baseEntry.debrief = result.debrief
          summary = result?.debrief?.summary
        } catch (error) {
          const sync = failureStatus(error)
          if (sync.state === 'rejected') {
            if (sync.status === 400) rejected.current = input
            notify(`Тренировка не сохранена (HTTP ${sync.status}). Вернитесь к тренировке и проверьте данные.`)
            return
          }
          const queued = await queueWorkout(baseEntry, sync)
          if (!publishHistory(queued)) {
            notify('Не удалось сохранить тренировку на устройстве. Не закрывайте итоги, повторите сохранение.')
            return
          }
          clearActiveWorkoutDraft()
          if (queued.sync?.state === 'local') {
            notify('Тренировка только в истории на этом устройстве. Очередь недоступна, повторите отправку вручную.')
          } else if (sync.state === 'auth') {
            notify('Сохранено локально. Войдите снова для отправки тренировки.')
          } else {
            notify('Сохранено локально. Тренировка ожидает отправки.')
          }
        }
        if (saved) {
          clearActiveWorkoutDraft()
          publishHistory({ ...baseEntry, sync: { state: 'confirmed' } })
          const [remote, calendar, program] = await Promise.all([
            refreshAfterSave(loadWorkoutHistoryFromApi),
            refreshAfterSave(() => loadPlannedWorkoutsFromApi(activeUserId)),
            refreshAfterSave(() => reloadProgramDataForUser(activeUserId)),
          ])
          const upToDate = remote?.some(item => item.id === baseEntry.id)
          if (remote && upToDate) updateHistory(items => mergeRemoteHistory(remote, items, nextHistory))
          if (calendar) setPlannedWorkouts(calendar)
          const confirmation = summary ? `Тренировка сохранена. ${summary}` : 'Тренировка сохранена в базе'
          notify(!upToDate || !calendar || program === null
            ? 'Тренировка сохранена. Часть данных обновится при следующей загрузке.'
            : confirmation)
        }
      } else {
        publishHistory(baseEntry)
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
