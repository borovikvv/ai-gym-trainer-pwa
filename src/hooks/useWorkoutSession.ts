import { useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { ExercisePlan, WorkoutDay  } from '../../shared/types'
import { applyLiveCoachSetUpdates } from '../domain/liveCoachSetUpdates'
import { getCanonicalExerciseId } from '../domain/exerciseIdentity'
import { validReps, buildNextTargets, type ExerciseLog, type WorkoutHistoryEntry } from '../domain/workoutHistory'
import type { PlannedWorkout } from '../data/programApi'
import { loadActiveWorkoutDraft } from '../data/workoutDraftStorage'
import type { ActiveWorkoutDraft } from './useProgramData'
import type { NextSetHint, SetDraft } from '../components/gymTypes'
import { formatWeight } from '../lib/format'
import { requestNotificationPermissionOnce } from './useRestTimer'
import { requestWakeLock } from './useWakeLock'

// Issue #242: повторы не предзаполняются. Раньше первый подход жима лёжа
// получал 10 повторов по хардкоду `exercise.id === 'bench-press'` — у всех
// пользователей, без ввода, и уезжал в историю как выполненная работа.
export const createSets = (exercise: ExercisePlan, targetWeight = exercise.targetWeight): SetDraft[] =>
  Array.from({ length: exercise.setsCount }, () => ({
    weight: targetWeight,
    prefilledWeight: targetWeight,
    weightInput: formatWeight(targetWeight),
    reps: 0,
    repsInput: '',
    rpe: 7,
    completed: false,
  }))

// Ноль — назначение (в том числе для упражнений без веса). История нужна
// только для старых планов без targetWeight. Замены уже учтены в withOwnHistoryWeight.
export function plannedWeight(exercise: ExercisePlan, targets: Record<string, number>) {
  return exercise.targetWeight ?? targets[exercise.id] ?? 0
}

export const createInitialLogs = (workoutDay: WorkoutDay | undefined, targets: Record<string, number> = {}) => {
  const first = workoutDay?.exercises[0]
  if (!first) return {}
  const weight = plannedWeight(first, targets)
  return { [first.id]: { exerciseId: first.id, pain: false, sets: createSets(first, weight) } }
}

type UseWorkoutSessionOptions = {
  initialDraft: ActiveWorkoutDraft | null
  fallbackWorkoutDay: WorkoutDay
  fallbackUserId: string
  loadInitialHistory: () => WorkoutHistoryEntry[]
}

export function useWorkoutSession({
  initialDraft,
  fallbackWorkoutDay,
  fallbackUserId,
  loadInitialHistory,
}: UseWorkoutSessionOptions) {
  const [activeExerciseIndex, setActiveExerciseIndex] = useState(initialDraft?.activeExerciseIndex ?? 0)
  const [logs, setLogs] = useState<Record<string, ExerciseLog>>(() => {
    if (initialDraft?.logs) return initialDraft.logs
    const initialTargets = buildNextTargets(loadInitialHistory().filter((workout) => workout.userId === fallbackUserId))
    return createInitialLogs(fallbackWorkoutDay, initialTargets)
  })

  return {
    activeExerciseIndex,
    setActiveExerciseIndex,
    logs,
    setLogs,
  }
}

function parseDecimalInput(value: string, fallback = 0) {
  const normalized = value.replace(',', '.')
  if (normalized === '' || normalized === '.' || normalized === '-') return { display: normalized, number: fallback }
  const parsed = Number(normalized)
  return { display: normalized, number: Number.isFinite(parsed) ? parsed : fallback }
}

function parseIntegerInput(value: string, fallback = 0) {
  const digits = value.replace(/\D/g, '')
  if (digits === '') return { display: '', number: fallback }
  const parsed = Number(digits)
  return { display: digits, number: Number.isFinite(parsed) ? parsed : fallback }
}

type LocalNextSetRecommendation = {
  weight: number
  reps: number
  reason: string
}

type UseWorkoutSetActionsOptions = {
  activeExercise: ExercisePlan | undefined
  activeLog: ExerciseLog | undefined
  activeSetIndex: number
  logs: Record<string, ExerciseLog>
  setLogs: Dispatch<SetStateAction<Record<string, ExerciseLog>>>
  nextTargets: Record<string, number>
  setRestRemainingSeconds: Dispatch<SetStateAction<number>>
  setCoachNextSetHint: (hint: NextSetHint | null) => void
  getLocalNextSetRecommendation: (completedSets: SetDraft[]) => LocalNextSetRecommendation | null
  requestServerNextSet: (payload: { setPerformedAt?: string; completedSets: SetDraft[]; remainingSets: number; pain: boolean }) => Promise<NextSetHint | null>
  persistWorkoutDraft: (nextLogs: Record<string, ExerciseLog>) => void
  notify: (message: string) => void
}

// Issue #375: замена стартует с веса из истории САМОГО упражнения-замены. Ключ —
// канонический id: у замены в сессии id `<id>-replacement-<ts>`, истории под
// ним нет. Без истории остаётся вес справочника — вес исходного не подставляем.
function withOwnHistoryWeight(exercise: ExercisePlan, nextTargets: Record<string, number>): ExercisePlan {
  const historyWeight = nextTargets[getCanonicalExerciseId(exercise)]
  if (typeof historyWeight !== 'number' || !Number.isFinite(historyWeight)) return exercise
  const weightText = historyWeight > 0 ? `${formatWeight(historyWeight)} кг` : 'вес тела'
  return {
    ...exercise,
    targetWeight: historyWeight,
    // Подпись «рекомендовано N кг» должна совпадать с предзаполненным весом.
    prescription: exercise.prescription.replace(/рекомендовано [^·]+/u, `рекомендовано ${weightText} `),
  }
}

export function useWorkoutSetActions({
  activeExercise,
  activeLog,
  activeSetIndex,
  logs,
  setLogs,
  nextTargets,
  setRestRemainingSeconds,
  setCoachNextSetHint,
  getLocalNextSetRecommendation,
  requestServerNextSet,
  persistWorkoutDraft,
  notify,
}: UseWorkoutSetActionsOptions) {
  // Issue #134: следим за актуальным упражнением, чтобы поздний ответ
  // сервера по предыдущему упражнению не затирал подсказку нового.
  const activeExerciseIdRef = useRef(activeExercise?.id)
  useEffect(() => {
    activeExerciseIdRef.current = activeExercise?.id
  }, [activeExercise?.id])

  const createExerciseLog = (exercise: ExercisePlan): ExerciseLog => ({
    exerciseId: exercise.id,
    pain: false,
    // Issue #33: prefer exercise.targetWeight (planned) over nextTargets (history).
    sets: createSets(exercise, plannedWeight(exercise, nextTargets)),
  })

  function updateSet(setIndex: number, patch: Partial<SetDraft>) {
    if (!activeExercise) return
    setLogs((current) => {
      const existing = current[activeExercise.id] ?? createExerciseLog(activeExercise)
      const sets = existing.sets.map((set, index) => (index === setIndex ? { ...set, ...patch } : set))
      const nextLogs = { ...current, [activeExercise.id]: { ...existing, sets } }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
  }

  function updateSetWeight(setIndex: number, value: string, source?: 'coach') {
    const parsed = parseDecimalInput(value)
    updateSet(setIndex, {
      weightInput: parsed.display, weight: parsed.number,
      ...(source === 'coach' ? { prefilledWeight: parsed.number } : {}),
    })
  }

  function updateSetReps(setIndex: number, value: string) {
    const parsed = parseIntegerInput(value)
    updateSet(setIndex, { repsInput: parsed.display, reps: parsed.number })
  }

  function editCompletedSet(setIndex: number) {
    updateSet(setIndex, { completed: false })
    setRestRemainingSeconds(0)
    notify(`Подход ${setIndex + 1} открыт для правки`)
  }

  function addSet() {
    if (!activeExercise) return
    setLogs((current) => {
      const existing = current[activeExercise.id] ?? createExerciseLog(activeExercise)
      const lastSet = existing.sets[existing.sets.length - 1]
      const weight = lastSet?.weight ?? plannedWeight(activeExercise, nextTargets)
      const newSet: SetDraft = {
        weight,
        prefilledWeight: weight,
        weightInput: formatWeight(weight),
        reps: 0,
        repsInput: '',
        rpe: lastSet?.rpe ?? 7,
        completed: false,
      }
      const nextLogs = { ...current, [activeExercise.id]: { ...existing, sets: [...existing.sets, newSet] } }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
    notify('Подход добавлен')
  }

  function removeSet(setIndex: number) {
    if (!activeExercise) return
    const existing = logs[activeExercise.id] ?? createExerciseLog(activeExercise)
    if (existing.sets.length <= 1) return
    setLogs((current) => {
      const nextLogs = {
        ...current,
        [activeExercise.id]: { ...existing, sets: existing.sets.filter((_, index) => index !== setIndex) },
      }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
    notify('Подход удалён')
  }

  function markSetDone(setIndex: number, patch?: Partial<SetDraft>) {
    if (!activeExercise) return
    const targetExerciseId = activeExercise.id
    const existing = logs[activeExercise.id] ?? createExerciseLog(activeExercise)
    const set = existing.sets[setIndex]
    if (!set || !validReps(patch?.reps ?? set.reps) || !patch?.rpe || patch.rpe < 1 || patch.rpe > 10) {
      notify('Укажите повторы или секунды и выберите запас повторов')
      return
    }
    // Issue #133: применяем patch (например RPE из RIR-кружков) в том же
    // setLogs, что и completed — иначе отдельный updateSet и markSetDone
    // батчатся и последний (со staleSnapshot) затирает выбранное усилие.
    // Issue #165: capture client-side timestamp at set completion.
    // Only sets completed after this change carry performedAt (old data is undefined).
    const completedSets = existing.sets.map((set, index) => (index === setIndex ? { ...set, ...patch, completed: true, performedAt: new Date().toISOString() } : set))
    const completedOnly = completedSets.filter((set) => set.completed) as SetDraft[]
    const recommendation = getLocalNextSetRecommendation(completedOnly)
    const sets = completedSets.map((set, index) => {
      if (!recommendation || index !== setIndex + 1 || set.completed) return set
      return {
        ...set,
        weight: recommendation.weight,
        prefilledWeight: recommendation.weight,
        weightInput: formatWeight(recommendation.weight),
        reps: recommendation.reps,
        repsInput: String(recommendation.reps),
      }
    })
    const nextLogs = { ...logs, [activeExercise.id]: { ...existing, sets } }
    setLogs(nextLogs)
    // Оптимистичная подсказка по локальным правилам; pending=true, пока
    // сервер (LLM-советник) не уточнит решение.
    setCoachNextSetHint(recommendation ? { weight: recommendation.weight, reps: recommendation.reps, restSeconds: activeExercise.restSeconds, reason: recommendation.reason, action: 'local', pending: true } : null)
    persistWorkoutDraft(nextLogs)
    setRestRemainingSeconds(activeExercise.restSeconds)
    notify('Подход записан')

    // Фаза 1: единый вызов /coach/next-set — сервер сам решает и следующий
    // подход, и стратегию на остаток тренировки (LLM с клампом, фолбэк на
    // правила). Отдельная ветка live-strategy больше не нужна: два
    // параллельных вызова давали противоречивые подсказки.
    requestServerNextSet({
      completedSets: completedOnly,
      setPerformedAt: completedSets[setIndex].performedAt,
      remainingSets: completedSets.slice(setIndex + 1).filter((set) => !set.completed).length,
      pain: Boolean(existing.pain),
    })
      .then((serverRecommendation) => {
        // Issue #134: пользователь уже переключился на другое упражнение —
        // ответ по предыдущему устарел, не трогаем свежую подсказку.
        if (activeExerciseIdRef.current !== targetExerciseId) return
        if (!serverRecommendation) {
          setCoachNextSetHint(recommendation ? { weight: recommendation.weight, reps: recommendation.reps, restSeconds: activeExercise.restSeconds, reason: recommendation.reason, action: 'local' } : null)
          return
        }
        setCoachNextSetHint({ ...serverRecommendation, pending: false })
        if (serverRecommendation.action === 'stop_exercise' || serverRecommendation.action === 'suggest_replacement') return
        setLogs((current) => {
          const currentLog = current[activeExercise.id] ?? createExerciseLog(activeExercise)
          const nextSets = applyLiveCoachSetUpdates({
            sets: currentLog.sets,
            recommendation: serverRecommendation,
            formatWeight,
          })
          const syncedLogs = { ...current, [activeExercise.id]: { ...currentLog, sets: nextSets } }
          persistWorkoutDraft(syncedLogs)
          return syncedLogs
        })
        if (serverRecommendation.restSeconds > 0) {
          setRestRemainingSeconds(serverRecommendation.restSeconds)
        }
      })
      .catch(() => {
        // Issue #134: игнорируем ответ по уже покинутому упражнению.
        if (activeExerciseIdRef.current !== targetExerciseId) return
        // Сервер не ответил (офлайн/таймаут/отменён) — локальная подсказка
        // остаётся, просто снимаем индикатор ожидания.
        setCoachNextSetHint(recommendation ? { weight: recommendation.weight, reps: recommendation.reps, restSeconds: activeExercise.restSeconds, reason: recommendation.reason, action: 'local' } : null)
      })
  }

  // Issue #268: начало подхода — момент окончания отдыха (restRemainingSeconds
  // дошёл до 0). Отдельный таймстемп позволяет посчитать чистый отдых
  // («начало текущего − конец предыдущего»). Идемпотентна: если startedAt уже
  // стоит, лог и черновик не трогаем.
  function markSetStarted(setIndex: number) {
    if (!activeExercise) return
    setLogs((current) => {
      const existing = current[activeExercise.id] ?? createExerciseLog(activeExercise)
      const target = existing.sets[setIndex]
      if (!target || target.startedAt) return current
      const sets = existing.sets.map((set, index) => (index === setIndex ? { ...set, startedAt: new Date().toISOString() } : set))
      const nextLogs = { ...current, [activeExercise.id]: { ...existing, sets } }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
  }

  function adjustWeight(delta: number) {
    if (!activeExercise) return
    setLogs((current) => {
      const existing = current[activeExercise.id] ?? createExerciseLog(activeExercise)
      const sets = existing.sets.map((set) =>
        set.completed ? set : (() => {
          const weight = Math.max(0, Number((set.weight + delta).toFixed(1)))
          return { ...set, weight, weightInput: formatWeight(weight) }
        })(),
      )
      const nextLogs = { ...current, [activeExercise.id]: { ...existing, sets } }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
    notify(`${delta > 0 ? '+' : ''}${delta} кг применено`)
  }

  function copyPrevious() {
    const previousCurrentWorkoutSet = activeLog && activeSetIndex > 0
      ? [...activeLog.sets.slice(0, activeSetIndex)].reverse().find((set) => set.completed)
      : null
    if (!previousCurrentWorkoutSet || activeSetIndex < 0) {
      notify('Нет предыдущего подхода для повтора')
      return
    }
    updateSet(activeSetIndex, {
      weight: previousCurrentWorkoutSet.weight,
      weightInput: formatWeight(previousCurrentWorkoutSet.weight),
      reps: previousCurrentWorkoutSet.reps,
      repsInput: String(previousCurrentWorkoutSet.reps),
      rpe: previousCurrentWorkoutSet.rpe,
    })
    notify('Предыдущий подход подставлен')
  }

  // Issue #163: update exercise pain with location, intensity, red flags.
  // Заменил markPain: тот ставил только булев признак и висел без вызовов с
  // тех пор, как кнопку «Боль» убрали с экрана зала (#141, #142).
  function updateExercisePain(
    painData: Partial<Pick<ExerciseLog, 'pain' | 'painLocation' | 'painIntensity' | 'redFlags'>>,
  ) {
    if (!activeExercise) return
    setLogs((current) => {
      const existing = current[activeExercise.id] ?? createExerciseLog(activeExercise)
      const nextLogs = { ...current, [activeExercise.id]: { ...existing, ...painData } }
      persistWorkoutDraft(nextLogs)
      return nextLogs
    })
  }

  return {
    updateSet,
    updateSetWeight,
    updateSetReps,
    editCompletedSet,
    addSet,
    removeSet,
    markSetDone,
    markSetStarted,
    adjustWeight,
    copyPrevious,
    updateExercisePain,
  }
}

type ReadinessMode = 'normal' | 'light' | 'very_light' | 'heavy'
type NavigationScreen = 'preview' | 'session' | 'review'

type UseWorkoutNavigationOptions = {
  activeWorkoutDay: WorkoutDay
  activeWorkoutDayBase: WorkoutDay
  activeExerciseIndex: number
  logs: Record<string, ExerciseLog>
  nextExercise: ExercisePlan | undefined
  nextTargets: Record<string, number>
  activeUserId: string
  hasActiveDraft: boolean
  previewWorkoutDay: WorkoutDay
  manualWorkoutDaySelected: boolean
  nextPlannedWorkout: PlannedWorkout | undefined
  trainingCalendar: { workoutDay?: WorkoutDay }[]
  extraExercisesByDay: Record<string, ExercisePlan[]>
  setManualWorkoutDaySelected: Dispatch<SetStateAction<boolean>>
  setActiveSessionWorkoutDay: Dispatch<SetStateAction<WorkoutDay | null>>
  setWorkoutReadinessMode: Dispatch<SetStateAction<ReadinessMode>>
  setActiveWorkoutDayId: Dispatch<SetStateAction<string>>
  setActiveExerciseIndex: Dispatch<SetStateAction<number>>
  setRestRemainingSeconds: Dispatch<SetStateAction<number>>
  setCoachNextSetHint: (hint: null) => void
  setExerciseGuideOpen: Dispatch<SetStateAction<boolean>>
  setExtraExercisesByDay: Dispatch<SetStateAction<Record<string, ExercisePlan[]>>>
  setExercisePickerOpen: Dispatch<SetStateAction<boolean>>
        setLogs: Dispatch<SetStateAction<Record<string, ExerciseLog>>>
        createExerciseLog: (exercise: ExercisePlan) => ExerciseLog
  persistWorkoutDraft: (nextLogs: Record<string, ExerciseLog>, nextExerciseIndex?: number, nextSessionExercises?: ExercisePlan[]) => void
        navigate: (screen: NavigationScreen) => void
        notify: (message: string) => void
        clearActiveWorkoutDraft: () => void
}

export function useWorkoutNavigation({
  activeWorkoutDay,
  activeWorkoutDayBase,
  activeExerciseIndex,
  logs,
  nextExercise,
  nextTargets,
  activeUserId,
  hasActiveDraft,
  previewWorkoutDay,
  manualWorkoutDaySelected,
  nextPlannedWorkout,
  trainingCalendar,
  extraExercisesByDay,
  setManualWorkoutDaySelected,
  setActiveSessionWorkoutDay,
  setWorkoutReadinessMode,
  setActiveWorkoutDayId,
  setActiveExerciseIndex,
  setRestRemainingSeconds,
  setCoachNextSetHint,
  setExerciseGuideOpen,
  setExtraExercisesByDay,
  setExercisePickerOpen,
  setLogs,
  createExerciseLog,
  persistWorkoutDraft,
  navigate,
  notify,
  clearActiveWorkoutDraft,
}: UseWorkoutNavigationOptions) {
  function selectWorkoutDay(day: WorkoutDay, manual = true) {
    setManualWorkoutDaySelected(manual)
    setActiveSessionWorkoutDay(null)
    setWorkoutReadinessMode('normal')
    setActiveWorkoutDayId(day.id)
    setActiveExerciseIndex(0)
    setRestRemainingSeconds(0)
    setLogs(createInitialLogs({ ...day, exercises: [...day.exercises, ...(extraExercisesByDay[day.id] ?? [])] }, nextTargets))
    notify(`Выбран ${day.name}`)
  }

  function startWorkout(day: WorkoutDay = hasActiveDraft ? activeWorkoutDay
    : import.meta.env.MODE === 'test' || manualWorkoutDaySelected ? activeWorkoutDayBase
    : nextPlannedWorkout?.workoutDay ?? trainingCalendar[0]?.workoutDay ?? activeWorkoutDayBase) {
    // Issue #211: resume into the session only when the draft has at least one
    // completed set. An all-incomplete draft means the user just opened the
    // workout without doing anything — route to the preview and clear the
    // empty draft so it stops silently matching on every "Зал" tap.
    const stored = loadActiveWorkoutDraft(activeUserId, day.id)
    const isMatchingDraft = day.id === activeWorkoutDay.id && (hasActiveDraft || !!stored)
    const resumeExercises = stored?.exercises ?? day.exercises
    const hasProgress = stored && Object.values(stored.logs).some(log => log.sets.some(set => set.completed))
    if (hasProgress && resumeExercises.length > 0) {
      setActiveWorkoutDayId(day.id)
      setActiveSessionWorkoutDay({ ...day, exercises: resumeExercises })
      setActiveExerciseIndex(stored.activeExerciseIndex)
      setLogs(stored.logs)
      navigate('session')
      return
    }
    if (isMatchingDraft && !hasProgress) clearActiveWorkoutDraft()
    selectWorkoutDay(day, false)
    navigate('preview')
  }

  function beginPreparedWorkout() {
    if (!previewWorkoutDay.exercises.length) return
    // Фаза 3.2: разрешение на уведомления «отдых окончен» запрашивается один
    // раз, из жеста пользователя (кнопка «Начать тренировку»).
    requestNotificationPermissionOnce()
    // Issue #458: wake lock тоже берём из жеста, а не только из эффекта —
    // Safari требует transient activation для запроса, который станет живым.
    requestWakeLock()
    // Адаптация готовности меняет назначение, но не ключ календарной сессии.
    setActiveSessionWorkoutDay({ ...previewWorkoutDay, id: activeWorkoutDayBase.id })
    setActiveExerciseIndex(0)
    setRestRemainingSeconds(0)
    setCoachNextSetHint(null)
    const initialLogs = createInitialLogs(previewWorkoutDay, nextTargets)
    setLogs(initialLogs)
    // Issue #242: день сессии — это previewWorkoutDay (адаптированный под
    // готовность), а не тот, что в замыкании рендера.
    persistWorkoutDraft(initialLogs, 0, previewWorkoutDay.exercises)
    navigate('session')
  }

          function addExerciseToCurrentWorkout(exercise: ExercisePlan) {
    const extraExercise: ExercisePlan = {
      ...exercise,
      id: `${exercise.id}-extra-${Date.now()}`,
      programExerciseId: undefined,
      previous: 'добавлено сегодня',
      todayGoal: exercise.todayGoal || `${exercise.repMin}–${exercise.repMax}`,
    }
    setExtraExercisesByDay((current) => ({
      ...current,
      [activeWorkoutDay.id]: [...(current[activeWorkoutDay.id] ?? []), extraExercise],
    }))
    // Issue #101: insert after the current exercise (activeExerciseIndex + 1)
    // instead of appending to the end. This way the user doesn't have to scroll
    // past the core finisher to find the exercise they just added.
    const insertIndex = activeExerciseIndex + 1
    const nextSessionExercises = activeWorkoutDay.exercises.toSpliced(insertIndex, 0, extraExercise)
    // Issue #242: если день сессии ещё не заведён (например, сессия только что
    // восстановлена из черновика), берём за основу текущий активный день —
    // иначе добавленное упражнение не попало бы в состав сессии вовсе.
    setActiveSessionWorkoutDay((current) => ({
      ...(current && current.id === activeWorkoutDay.id ? current : activeWorkoutDay),
      exercises: nextSessionExercises,
    }))
    setLogs((current) => {
      const nextLogs = { ...current, [extraExercise.id]: createExerciseLog(extraExercise) }
      persistWorkoutDraft(nextLogs, activeExerciseIndex, nextSessionExercises)
      return nextLogs
    })
    setExercisePickerOpen(false)
    notify(`Добавлено упражнение: ${exercise.name}`)
          }

          function replaceCurrentExerciseInCurrentWorkout(exercise: ExercisePlan) {
            const replacementExercise: ExercisePlan = {
              ...withOwnHistoryWeight(exercise, nextTargets),
              id: `${exercise.id}-replacement-${Date.now()}`,
              programExerciseId: undefined,
              previous: 'заменено сегодня',
              todayGoal: exercise.todayGoal || `${exercise.repMin}–${exercise.repMax}`,
            }
            const currentExercise = activeWorkoutDay.exercises[activeExerciseIndex]
            const nextSessionExercises = activeWorkoutDay.exercises.map((item, index) => index === activeExerciseIndex ? replacementExercise : item)
            setActiveSessionWorkoutDay((current) => {
              const sessionDay = current && current.id === activeWorkoutDay.id ? current : activeWorkoutDay
              return {
                ...sessionDay,
                exercises: sessionDay.exercises.map((item, index) => index === activeExerciseIndex ? replacementExercise : item),
              }
            })
            setLogs((current) => {
              const { [currentExercise?.id ?? '']: _removed, ...rest } = current
              const nextLogs = { ...rest, [replacementExercise.id]: createExerciseLog(replacementExercise) }
              persistWorkoutDraft(nextLogs, activeExerciseIndex, nextSessionExercises)
              return nextLogs
            })
            setExercisePickerOpen(false)
            notify(`Упражнение заменено: ${exercise.name}`)
          }

          function removeCurrentExerciseFromWorkout() {
            if (activeWorkoutDay.exercises.length <= 1) {
              notify('Нельзя удалить единственное упражнение')
              return
            }
            const removedExercise = activeWorkoutDay.exercises[activeExerciseIndex]
            const nextExercises = activeWorkoutDay.exercises.filter((_, index) => index !== activeExerciseIndex)
            setActiveSessionWorkoutDay({
              ...activeWorkoutDay,
              exercises: nextExercises,
            })
            setLogs((current) => {
              const { [removedExercise.id]: _removed, ...rest } = current
              persistWorkoutDraft(rest, Math.min(activeExerciseIndex, nextExercises.length - 1), nextExercises)
              return rest
            })
            setActiveExerciseIndex((index) => Math.min(index, nextExercises.length - 1))
            setCoachNextSetHint(null)
            setRestRemainingSeconds(0)
            notify(`Удалено упражнение: ${removedExercise.name}`)
          }

          function replaceNextExerciseInCurrentWorkout(exercise: ExercisePlan) {
    const replacementExercise: ExercisePlan = {
      ...withOwnHistoryWeight(exercise, nextTargets),
      id: `${exercise.id}-replacement-${Date.now()}`,
      programExerciseId: undefined,
      previous: 'заменено тренером сегодня',
      todayGoal: exercise.todayGoal || `${exercise.repMin}–${exercise.repMax}`,
    }
    const replaceIndex = activeExerciseIndex + 1
    const replacedExercise = activeWorkoutDay.exercises[replaceIndex]
    // Заменять нечего — выходим до создания лога, иначе он остался бы
    // сиротским: упражнения с таким id в дне нет (issue #242).
    if (!replacedExercise) return
    const nextSessionExercises = activeWorkoutDay.exercises.map((item, index) => index === replaceIndex ? replacementExercise : item)
    setActiveSessionWorkoutDay((current) => ({
      ...(current && current.id === activeWorkoutDay.id ? current : activeWorkoutDay),
      exercises: nextSessionExercises,
    }))
    setLogs((current) => {
      // Issue #242: лог заменённого упражнения удаляется вместе с ним. Иначе
      // в черновике оставались оба, и при повторном добавлении того же
      // упражнения всплывали старые подходы.
      const { [replacedExercise.id]: _removed, ...rest } = current
      const nextLogs = { ...rest, [replacementExercise.id]: createExerciseLog(replacementExercise) }
      persistWorkoutDraft(nextLogs, activeExerciseIndex, nextSessionExercises)
      return nextLogs
    })
    notify(`Следующее упражнение заменено: ${exercise.name}`)
  }

  function goToNextExercise() {
    setRestRemainingSeconds(0)
    setCoachNextSetHint(null)
    setExerciseGuideOpen(false)
    if (nextExercise) {
      setActiveExerciseIndex((index) => index + 1)
      setLogs((current) => ({
        ...current,
        [nextExercise.id]: current[nextExercise.id] ?? createExerciseLog(nextExercise),
      }))
      persistWorkoutDraft({
        ...logs,
        [nextExercise.id]: logs[nextExercise.id] ?? createExerciseLog(nextExercise),
      }, activeExerciseIndex + 1)
      notify(`Перешли к упражнению ${activeExerciseIndex + 2} из ${activeWorkoutDay.exercises.length}`)
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    navigate('review')
  }

  function acceptCoachDecision(recommendation: NextSetHint) {
    const currentExercise = activeWorkoutDay.exercises[activeExerciseIndex]
    if (!currentExercise) return
    const nextLogs = {
      ...logs,
      [currentExercise.id]: {
        ...(logs[currentExercise.id] ?? createExerciseLog(currentExercise)),
        sets: (logs[currentExercise.id] ?? createExerciseLog(currentExercise)).sets.filter((set) => set.completed),
      },
    }
    setLogs(nextLogs)
    setCoachNextSetHint(null)
    setRestRemainingSeconds(0)

    if (recommendation.action === 'finish_workout') {
      persistWorkoutDraft(nextLogs, activeExerciseIndex)
      notify('Открыт итог тренировки')
      navigate('review')
      return
    }

    if (nextExercise) {
      const logsWithNext = {
        ...nextLogs,
        [nextExercise.id]: nextLogs[nextExercise.id] ?? createExerciseLog(nextExercise),
      }
      setLogs(logsWithNext)
      setActiveExerciseIndex((index) => index + 1)
      persistWorkoutDraft(logsWithNext, activeExerciseIndex + 1)
      notify('Решение тренера принято, переходим дальше')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }

    persistWorkoutDraft(nextLogs, activeExerciseIndex)
    navigate('review')
  }

          return {
            selectWorkoutDay,
            startWorkout,
            beginPreparedWorkout,
            addExerciseToCurrentWorkout,
            replaceCurrentExerciseInCurrentWorkout,
            removeCurrentExerciseFromWorkout,
            replaceNextExerciseInCurrentWorkout,
            acceptCoachDecision,
            goToNextExercise,
          }
}
