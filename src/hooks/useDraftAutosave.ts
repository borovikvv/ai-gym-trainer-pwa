import { useEffect, useRef, useState } from 'react'
import type { ExercisePlan } from '../../shared/types'
import type { ExerciseLog } from '../domain/workoutHistory'
import { clearWorkoutDraftFromApi, isWorkoutApiConfigured, saveWorkoutDraftToApi } from '../data/workoutApi'
import { persistActiveUserId } from './useProgramData'
import type { ActiveWorkoutDraft } from './useProgramData'

import { clearLocalActiveWorkoutDraft, closedAt, loadActiveWorkoutDraft, saveActiveWorkoutDraft } from '../data/workoutDraftStorage'
export { loadActiveWorkoutDraft, saveActiveWorkoutDraft } from '../data/workoutDraftStorage'

type UseDraftAutosaveOptions = {
  initialDraft: ActiveWorkoutDraft | null
  activeUserId: string
  workoutDayId: string
  activeExerciseIndex: number
  // Issue #242: состав дня текущей сессии — попадает в черновик, чтобы
  // добавленные/заменённые упражнения пережили перезагрузку.
  sessionExercises: ExercisePlan[]
  formatDateTime: (isoDate: string) => string
}

export function useDraftAutosave({
  initialDraft,
  activeUserId,
  workoutDayId,
  activeExerciseIndex,
  sessionExercises,
  formatDateTime,
}: UseDraftAutosaveOptions) {
  const [draftStatus, setDraftStatus] = useState(initialDraft ? `Черновик восстановлен · ${formatDateTime(initialDraft.savedAt)}` : '')

  // Persist activeUserId whenever it changes — ensures it survives page
  // refreshes even if the workout draft is lost (iOS Safari eviction).
  useEffect(() => {
    if (activeUserId) persistActiveUserId(activeUserId)
  }, [activeUserId])

  // iOS Safari lifecycle handler: when the page becomes hidden (user
  // switches to another app or closes the tab), we immediately save the
  // draft to localStorage. When Safari evicts the tab from memory, the
  // draft is already persisted.
  //
  // We use a ref to always have the latest persistWorkoutDraft function
  // without re-attaching the event listener on every render.
  const latestPersistRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') {
        // Page is being hidden — save draft immediately (synchronous).
        // This is the LAST chance to persist before Safari may evict.
        latestPersistRef.current?.()
      }
    }
    function handlePageHide() {
      // pagehide fires on iOS Safari when the tab is closed or app is
      // backgrounded. More reliable than beforeunload on iOS.
      latestPersistRef.current?.()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', handlePageHide)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pagehide', handlePageHide)
    }
  }, [])

  const activeDraftId = (userId = activeUserId, nextWorkoutDayId = workoutDayId) => `${userId}:${nextWorkoutDayId}`

  // Issue #242: запросы к API черновика идут строго по очереди. Раньше DELETE
  // при сохранении тренировки мог обогнать in-flight POST — поздний POST
  // пересоздавал в БД черновик уже завершённой тренировки (черновик Олега
  // от 04.08 с completed-подходами).
  const draftApiQueue = useRef<Promise<unknown>>(Promise.resolve())
  const enqueueDraftApiCall = (task: () => Promise<void>) => {
    const result = draftApiQueue.current.then(task, task)
    draftApiQueue.current = result.catch(() => undefined)
    return result
  }

  const persistWorkoutDraft = (
    nextLogs: Record<string, ExerciseLog>,
    nextExerciseIndex = activeExerciseIndex,
    // Состав дня, каким он станет после текущего действия. Обработчики,
    // меняющие состав (добавление/замена/удаление упражнения), передают его
    // явно: их setState ещё не применён, и sessionExercises из замыкания
    // рендера отстаёт на одно действие.
    nextSessionExercises: ExercisePlan[] = sessionExercises,
  ) => {
    const previous = loadActiveWorkoutDraft(activeUserId, workoutDayId)
    const last = previous ? Date.parse(previous.savedAt) : closedAt(activeDraftId())
    const savedAt = new Date(Math.max(Date.now(), (last || 0) + 1)).toISOString()
    const savedAtText = formatDateTime(savedAt)
    const draft = {
      id: activeDraftId(),
      userId: activeUserId,
      workoutDayId,
      activeExerciseIndex: nextExerciseIndex,
      logs: nextLogs,
      exercises: nextSessionExercises,
      savedAt,
    }
    saveActiveWorkoutDraft(draft)
    setDraftStatus(`Черновик сохранён · ${savedAtText}`)
    const current = () => {
      const latest = loadActiveWorkoutDraft()
      return latest?.userId === activeUserId && latest.workoutDayId === workoutDayId && latest.savedAt === savedAt
    }
    if (isWorkoutApiConfigured) {
      enqueueDraftApiCall(() => saveWorkoutDraftToApi(draft))
        .then(() => current() && setDraftStatus(`Черновик сохранён в базе · ${savedAtText}`))
        .catch(() => current() && setDraftStatus(`Черновик сохранён локально · ${savedAtText}`))
    }
    // Update the ref for visibilitychange/pagehide handlers.
    latestPersistRef.current = () => {
      // Не возвращаем закрытую сессию или старый снимок из другой вкладки.
      if (current()) saveActiveWorkoutDraft(draft)
    }
  }

  const clearActiveWorkoutDraft = (draftId = activeDraftId()) => {
    const current = loadActiveWorkoutDraft(activeUserId, workoutDayId)
    const at = Math.max(Date.now(), Date.parse(current?.savedAt ?? '') || 0)
    clearLocalActiveWorkoutDraft(draftId, at)
    setDraftStatus('')
    latestPersistRef.current = null
    if (isWorkoutApiConfigured) {
      // Ошибку удаления больше не проглатываем: черновик, оставшийся в БД,
      // всплывёт как «восстановленная» тренировка на следующем запуске.
      enqueueDraftApiCall(() => clearWorkoutDraftFromApi(draftId, new Date(at).toISOString()))
        .catch(() => setDraftStatus('Черновик не удалён из базы — уберём при следующем сохранении'))
    }
  }

  return {
    draftStatus,
    setDraftStatus,
    activeDraftId,
    persistWorkoutDraft,
    clearActiveWorkoutDraft,
  }
}
