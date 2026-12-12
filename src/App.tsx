import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BottomNav } from './components/BottomNav'
import { ProgramExerciseEditor } from './components/ProgramExerciseEditor'
import { ProgramLoadGate } from './components/ProgramLoadGate'
import { CoachHomePage } from './pages/CoachHomePage'
import { GymPage } from './pages/GymPage'
import { OnboardingPage } from './pages/OnboardingPage'
import { ProgramProvider } from './contexts'
import { AppShell } from './components/ui'
import './App.css'
import './warm-editorial-theme.css'
import type { ExercisePlan, WorkoutDay, Screen } from '../shared/types'
import { fallbackProgramData, loadCoachMemoryAndState, type CoachMemory, type CoachState } from './data/programApi'
import { loadHistory, loadPersistedActiveUserId, useProgramData } from './hooks/useProgramData'
import { loadActiveWorkoutDraft, useDraftAutosave } from './hooks/useDraftAutosave'
import { useCoachRecommendations } from './hooks/useCoachRecommendations'
import { createInitialLogs, useWorkoutNavigation, useWorkoutSession, useWorkoutSetActions } from './hooks/useWorkoutSession'
import { formatDateTime } from './lib/format'
import { useWorkoutSave } from './hooks/useWorkoutSave'
import { usePlannedWorkouts } from './hooks/usePlannedWorkouts'
import { useProgramEditing } from './hooks/useProgramEditing'
import { useQuestionnaire } from './hooks/useQuestionnaire'
import { useActiveWorkoutContext } from './hooks/useActiveWorkoutContext'
import { useUserSelection } from './hooks/useUserSelection'
import { useRestTimer } from './hooks/useRestTimer'
import { useWakeLock } from './hooks/useWakeLock'
import { formatWeight } from './lib/format'
import { createWorkoutHistoryEntry, exercisesForReview } from './domain/workoutHistory'
import { computeSessionRepDeviation } from './domain/repExpectation'
import { pickWeightDeviationQuestionTarget } from './domain/weightAdherence'
import type { DeviationQuestion } from './components/WorkoutReviewScreen'
import { suggestExerciseToAdd } from './domain/exerciseSuggestion'
import {
  adaptWorkoutDayForReadiness,
  applyPreviewPainOverrides,
  estimateWorkoutMinutes,
  fitWorkoutDayToAvailableMinutes,
  readinessOptions,
  type ReadinessMode,
} from './domain/workoutReadiness'
import {
  defaultReadinessCheckIn,
  resolveReadinessMode,
  timeBudgetMinutes,
  type ReadinessCheckIn,
} from './domain/readinessCheckIn'

const ProgressPage = lazy(() => import('./pages/SimplePages').then((m) => ({ default: m.ProgressPage })))
const ProfilePage = lazy(() => import('./pages/SimplePages').then((m) => ({ default: m.ProfilePage })))
const LibraryPage = lazy(() => import('./pages/SimplePages').then((m) => ({ default: m.LibraryPage })))
const PlanPage = lazy(() => import('./pages/PlanPage').then((m) => ({ default: m.PlanPage })))

const ONBOARDING_STORAGE_KEY = 'ai-gym-trainer:v0.1:onboarding-completed'

const fallbackFirstWorkoutDay = fallbackProgramData.workoutDays[0]
const fallbackFirstUser = fallbackProgramData.users[0]

function App() {
  const [initialDraft] = useState(() => loadActiveWorkoutDraft(loadPersistedActiveUserId() ?? undefined))
  // Show onboarding on first ever launch; user can skip or finish it.
  // Subsequent launches go straight to 'home'. The onboarding can also be
  // re-opened from UserProfileScreen.
  const [screen, setScreen] = useState<Screen>(() => {
    if (typeof localStorage === 'undefined') return 'home'
    return localStorage.getItem(ONBOARDING_STORAGE_KEY) === '1' ? 'home' : 'onboarding'
  })
  const {
    activeExerciseIndex,
    setActiveExerciseIndex,
    logs,
    setLogs,
  } = useWorkoutSession({
    initialDraft,
    fallbackWorkoutDay: fallbackFirstWorkoutDay,
    fallbackUserId: fallbackFirstUser.id,
    loadInitialHistory: loadHistory,
  })
  const [toast, setToast] = useState('')
  const [coachMemory, setCoachMemory] = useState<CoachMemory | null>(null)
  const [coachState, setCoachState] = useState<CoachState | null>(null)
  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast(''), 1700)
  }, [])
  // Issue #242: состав дня, восстановленный из черновика. Применяется, только
  // когда базовый день с тем же id разрешился (программа приезжает из API
  // асинхронно) — иначе упражнения приклеились бы к fallback-дню с чужим id.
  // Как только пользователь сам меняет состав, приоритет берёт
  // activeSessionWorkoutDay, и это значение становится неактуальным.
  const [draftSessionExercises, setDraftSessionExercises] = useState<{ workoutDayId: string; exercises: ExercisePlan[] } | null>(
    initialDraft?.exercises?.length
      ? { workoutDayId: initialDraft.workoutDayId, exercises: initialDraft.exercises }
      : null,
  )
  const restoreSessionExercises = useCallback((draft: { workoutDayId: string; exercises?: ExercisePlan[] }) => {
    setDraftSessionExercises(draft.exercises?.length
      ? { workoutDayId: draft.workoutDayId, exercises: draft.exercises }
      : null)
  }, [])
  const {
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
  } = useProgramData({
    initialDraft,
    fallbackFirstUserId: fallbackFirstUser.id,
    fallbackFirstWorkoutDayId: fallbackFirstWorkoutDay.id,
    createInitialLogs,
    setActiveExerciseIndex,
    setLogs,
    restoreSessionExercises,
    notify,
  })
  const [extraExercisesByDay, setExtraExercisesByDay] = useState<Record<string, ExercisePlan[]>>({})
  const [activeSessionWorkoutDay, setActiveSessionWorkoutDay] = useState<WorkoutDay | null>(null)
  const [workoutReadinessMode, setWorkoutReadinessMode] = useState<ReadinessMode>('normal')
  const [readinessCheckIn, setReadinessCheckIn] = useState<ReadinessCheckIn>(defaultReadinessCheckIn)
  // Issue #246: пользователь трогал чек-ин готовности. Дефолт в БД как
  // измерение не пишется — молчание читается как отсутствие данных.
  const [readinessTouched, setReadinessTouched] = useState(false)
  // Issue #419: свободный ответ атлета на вопрос после тренировки. Пустая
  // строка = не ответил; в БД уходит null, а не «всё нормально» (#246).
  const [deviationAnswer, setDeviationAnswer] = useState('')
  const [exercisePickerOpen, setExercisePickerOpen] = useState(false)
  // Issue #69: lifted state for useExtraWorkoutToday (hook moved to CoachHomePage)
  const [coachTodayWorkoutDay, setCoachTodayWorkoutDay] = useState<WorkoutDay | null>(null)
  const [coachTodaySummary, setCoachTodaySummary] = useState('')
  const [extraWorkoutDayIds, setExtraWorkoutDayIds] = useState<string[]>([])
  const preliminaryAllUserWorkoutDays = programData.workoutDaysByUser[activeUserId] ?? programData.workoutDays
  const preliminaryProfile = programData.profilesByUser?.[activeUserId]
  const preliminaryScheduledWorkoutDays = plannedWorkouts.length > 0
    ? plannedWorkouts.map((workout) => workout.workoutDay)
    : preliminaryAllUserWorkoutDays.slice(0, Math.min(preliminaryAllUserWorkoutDays.length, Math.max(1, preliminaryProfile?.workoutsPerWeek || 3)))
  // Compute extraWorkoutDays from lifted state (was previously inside useExtraWorkoutToday)
  const extraWorkoutDays = extraWorkoutDayIds
    .map((dayId) => preliminaryAllUserWorkoutDays.find((day) => day.id === dayId))
    .filter((day): day is WorkoutDay => {
      if (!day) return false
      return !preliminaryScheduledWorkoutDays.some((scheduledDay) => scheduledDay.id === day.id)
    })
  const {
    users,
    allUserWorkoutDays,
    activeProfile,
    scheduledWorkoutDays,
    nextTargets,
    firstWorkoutDay,
    activeWorkoutDayBase,
    activeWorkoutDay,
    workoutDays,
    trainingCalendar,
    activeUser,
    activeExercise,
    createExerciseLog,
    activeLog,
    activeSetIndex,
    allSetsCompleted,
    nextExercise,
    nextPlannedWorkout,
    userHistory,
    progressDashboard,
    previousSetsSummary,
    progressionSummary,
    totalVolume,
  } = useActiveWorkoutContext({
    programData,
    activeUserId,
    activeWorkoutDayId,
    plannedWorkouts,
    history,
    extraWorkoutDays,
    coachTodayWorkoutDay,
    extraExercisesByDay,
    activeSessionWorkoutDay,
    draftSessionExercises,
    activeExerciseIndex,
    logs,
  })

  const [sheetOpen, setSheetOpen] = useState(false)
  const [exerciseGuideOpen, setExerciseGuideOpen] = useState(false)
  // Фаза 3.2: уведомление «отдых окончен» показывает цель следующего подхода.
  // Замыкание вызывается только по окончании таймера — visibleNextSetRecommendation
  // к этому моменту инициализировано (объявлено ниже в этом же компоненте).
  const { restRemainingSeconds, setRestRemainingSeconds, clearRestTimer } = useRestTimer({
    buildFinishText: () => {
      const rec = visibleNextSetRecommendation
      if (!rec || !(rec.weight > 0) || !(rec.reps > 0)) return ''
      return `Следующий подход: ${formatWeight(rec.weight)} кг × ${rec.reps}`
    },
  })
  // Фаза 3.2: экран не гаснет во время тренировки (feature-detected).
  // Issue #458: статус лока показываем на экране «Зал» честно, включая отказ.
  const wakeLockStatus = useWakeLock(screen === 'session')
  const [manualWorkoutDaySelected, setManualWorkoutDaySelected] = useState(false)
  // Issue #339: выбор пользователя на предпросмотре при боли — замена/пропуск.
  // Сбрасывается при смене дня и чек-ина ниже.
  const [previewPainOverrides, setPreviewPainOverrides] = useState<Record<string, ExercisePlan | 'skip'>>({})
  const [previewPainOverridesDayId, setPreviewPainOverridesDayId] = useState(activeWorkoutDayId)
  // Issue #339: смена дня не должна переносить замену/пропуск на другое
  // упражнение. Сброс через рендер (не useEffect) — иначе линтер запрещает
  // синхронный setState в эффекте.
  if (previewPainOverridesDayId !== activeWorkoutDayId) {
    setPreviewPainOverridesDayId(activeWorkoutDayId)
    setPreviewPainOverrides({})
  }
  const {
    draftStatus,
    activeDraftId,
    persistWorkoutDraft,
    clearActiveWorkoutDraft: clearDraftOriginal,
  } = useDraftAutosave({
    initialDraft,
    activeUserId,
    workoutDayId: activeWorkoutDay.id,
    activeExerciseIndex,
    sessionExercises: activeWorkoutDay.exercises,
    formatDateTime,
  })
  // Wrap clearActiveWorkoutDraft to also reset restoredDraftKey.
  // Without this, hasActiveDraft stays true after workout save (because
  // restoredDraftKey is never cleared), causing startWorkout() to skip
  // the readiness check-in screen and go straight to 'session'.
  const clearActiveWorkoutDraft = () => {
    clearDraftOriginal()
    setDraftSessionExercises(null)
    setRestoredDraftKey(null)
  }
  const previewWorkoutDay = applyPreviewPainOverrides(
    fitWorkoutDayToAvailableMinutes(
      adaptWorkoutDayForReadiness(activeWorkoutDayBase, workoutReadinessMode, readinessCheckIn, activeProfile?.age),
      timeBudgetMinutes(readinessCheckIn),
    ),
    previewPainOverrides,
  )
  const exerciseAddSuggestion = screen === 'session'
    ? suggestExerciseToAdd({ workoutDay: activeWorkoutDay, exerciseLibrary: programData.exerciseLibrary })
    : null

  useEffect(() => {
    const nextWorkoutDay = nextPlannedWorkout?.workoutDay
    if (!nextWorkoutDay || manualWorkoutDaySelected || activeSessionWorkoutDay || restoredDraftKey) return
    if (activeWorkoutDayId === nextWorkoutDay.id) return

    setActiveWorkoutDayId(nextWorkoutDay.id)
    setActiveExerciseIndex(0)
    setLogs(createInitialLogs(nextWorkoutDay, nextTargets))
  }, [
    activeSessionWorkoutDay,
    activeWorkoutDayId,
    manualWorkoutDaySelected,
    restoredDraftKey,
    nextPlannedWorkout,
    nextTargets,
    setActiveExerciseIndex,
    setActiveWorkoutDayId,
    setLogs,
  ])

  function updateReadinessCheckIn(patch: Partial<ReadinessCheckIn>) {
    setPreviewPainOverrides({})
    const next = { ...readinessCheckIn, ...patch }
    setReadinessCheckIn(next)
    setReadinessTouched(true)
    setWorkoutReadinessMode(resolveReadinessMode(next))
  }

  function replacePreviewExercise(exerciseId: string, replacement: ExercisePlan) {
    setPreviewPainOverrides((current) => ({ ...current, [exerciseId]: replacement }))
  }

  function skipPreviewExercise(exerciseId: string) {
    setPreviewPainOverrides((current) => ({ ...current, [exerciseId]: 'skip' }))
  }

  const {
    editingExercise,
    editDraft,
    setEditingExercise,
    startEditExercise,
    updateEditDraft,
    saveProgramExercise,
  } = useProgramEditing({
    setProgramData,
    setActiveExerciseIndex,
    setLogs,
    notify,
  })


  const {
    setCoachNextSetHint,
    visibleNextSetRecommendation,
    getLocalNextSetRecommendation,
    requestServerNextSet,
  } = useCoachRecommendations({
    activeUserId,
    activeExercise,
    activeLog,
    activeWorkoutDayExercises: activeWorkoutDay.exercises,
    activeExerciseIndex,
    exerciseLibrary: programData.exerciseLibrary,
    availableMinutes: readinessCheckIn.availableMinutes,
    readinessCheckIn,
    logs,
  })
  const {
    updateSetWeight,
    updateSetReps,
    editCompletedSet,
    addSet,
    removeSet,
    markSetDone,
    markSetStarted,
    updateExercisePain,
  } = useWorkoutSetActions({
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
  })
  // Issue #268: начало подхода — момент окончания отдыха (переход
  // restRemainingSeconds >0 → 0, естественный или по «Пропустить»). Первое
  // взаимодействие с полями подхода не годится: степперы и RIR-кружки
  // пользователь трогает ПОСЛЕ физического подхода, до «Готово», — такой
  // таймстемп лёг бы рядом с performedAt и не отделил бы чистый отдых.
  const prevRestRemainingRef = useRef(restRemainingSeconds)
  useEffect(() => {
    const prevRemaining = prevRestRemainingRef.current
    prevRestRemainingRef.current = restRemainingSeconds
    if (prevRemaining > 0 && restRemainingSeconds === 0) {
      markSetStarted(activeSetIndex)
    }
  }, [restRemainingSeconds, activeSetIndex, markSetStarted])
  const {
    selectWorkoutDay,
            startWorkout,
            beginPreparedWorkout,
            addExerciseToCurrentWorkout,
            replaceCurrentExerciseInCurrentWorkout,
            removeCurrentExerciseFromWorkout,
            replaceNextExerciseInCurrentWorkout,
            acceptCoachDecision,
            goToNextExercise,
  } = useWorkoutNavigation({
    activeWorkoutDay,
    activeWorkoutDayBase,
    activeExerciseIndex,
    logs,
    nextExercise,
    nextTargets,
    activeUserId,
    hasActiveDraft: restoredDraftKey === activeDraftId(),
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
  })
  const {
    selectedWeekDates,
    editingPlannedWorkoutId,
    editingPlannedDate,
    setEditingPlannedWorkoutId,
    setEditingPlannedDate,
    weekDateOptions,
	    toggleWeekDate,
	    shiftPlanningWeek: _shiftPlanningWeek,
	    savePlannedWorkoutDate,
	    regeneratePlannedWorkout,
	    cancelPlannedWorkout,
	    markPlannedWorkoutUnavailable,
	    resetPlanningStart: _resetPlanningStart,
	  } = usePlannedWorkouts({
    activeUserId,
    plannedWorkouts,
    setPlannedWorkouts,
    scheduledWorkoutDays,
    firstWorkoutDay,
    selectWorkoutDay,
    notify,
  })

  function navigate(next: Screen, options?: { allowReviewExit?: boolean }) {
    if (screen === 'review' && !options?.allowReviewExit && !['review', 'session'].includes(next)) {
      notify('Сначала сохрани тренировку, чтобы прогресс попал в историю')
      setScreen('review')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    setScreen(next)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const {
    updateQuestionnaire,
    saveQuestionnaire,
    reloadProgramDataForUser,
  } = useQuestionnaire({
    activeUserId,
    activeProfile,
    allUserWorkoutDays,
    activeWorkoutDayId,
    firstWorkoutDay,
    nextTargets,
    setProgramData,
    setActiveWorkoutDayId,
    setActiveExerciseIndex,
    setLogs,
    createInitialLogs,
    notify,
  })

  const { selectUser } = useUserSelection({
    programData,
    activeWorkoutDayId,
    activeWorkoutDay,
    history,
    users,
    setActiveUserId,
    setActiveWorkoutDayId,
    setActiveExerciseIndex,
    setLogs,
    resetCoachTodayWorkout: () => {
      setActiveSessionWorkoutDay(null)
      setDraftSessionExercises(null)
      setRestoredDraftKey(null)
      setCoachTodayWorkoutDay(null)
      setCoachTodaySummary('')
    },
    notify,
  })

  useEffect(() => {
    let cancelled = false
    loadCoachMemoryAndState(activeUserId)
      .then((result) => {
        if (!cancelled) {
          setCoachMemory(result.coachMemory)
          setCoachState(result.coachState)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCoachMemory(null)
          setCoachState(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeUserId, history.length, plannedWorkouts.length])

  // Issue #39: replay offline-queued requests when connectivity returns.
  // Also checks on app startup (in case the user was offline when they
  // saved a workout and reopened the app with internet).
  useEffect(() => {
    let cancelled = false
    async function tryReplay() {
      const { replayQueuedRequests, getQueuedCount } = await import('./lib/offlineQueue')
      const count = await getQueuedCount()
      if (count === 0) return
      const { sent, abandoned } = await replayQueuedRequests()
      if (!cancelled && sent > 0) {
        notify(`Отправлено в базу: ${sent} отложенн${sent === 1 ? 'ая' : 'ых'} трениров${sent === 1 ? 'ка' : 'ок'}`)
        // Reload history from server to reflect the synced data.
        try {
          const { loadWorkoutHistoryFromApi } = await import('./data/workoutApi')
          const remoteHistory = await loadWorkoutHistoryFromApi()
          setHistory(remoteHistory)
        } catch { /* non-fatal */ }
      }
      // Issue #465: записи, исчерпавшие попытки, удалены из очереди — о потере
      // сообщаем явно, а не выбрасываем молча.
      if (!cancelled && abandoned > 0) {
        notify(`Не доставлено в базу: ${abandoned} трениров${abandoned === 1 ? 'ка' : 'ки'}. Сервер отклонил запрос — откройте тренировку и сохраните заново.`)
      }
    }
    // Try on startup.
    tryReplay()
    // Listen for 'online' event.
    window.addEventListener('online', tryReplay)
    return () => {
      cancelled = true
      window.removeEventListener('online', tryReplay)
    }
  }, [notify, setHistory])

  // Issue #419: единственный повод задать вопрос на экране итогов — отклонение
  // фактического веса от плана. Не больше одного вопроса за тренировку.
  const reviewDeviationTarget = useMemo(
    () => pickWeightDeviationQuestionTarget(
      activeWorkoutDay.exercises.map((exercise) => ({
        exerciseId: exercise.id,
        exerciseName: exercise.name,
        targetWeight: exercise.targetWeight,
        weightStep: exercise.weightStep,
        sets: logs[exercise.id]?.sets ?? [],
      })),
    ),
    [activeWorkoutDay, logs],
  )
  // Issue #246/#419: пустой/нетронутый ответ — это молчание, а не наблюдение.
  // На сервер уходит null, LLM для пустого ответа не вызывается.
  const postWorkoutSignalInput = reviewDeviationTarget && deviationAnswer.trim() !== ''
    ? {
        exerciseId: reviewDeviationTarget.exerciseId,
        exerciseName: reviewDeviationTarget.exerciseName,
        assignedWeight: reviewDeviationTarget.targetWeight,
        actualWeight: reviewDeviationTarget.actualWeight,
        deviation: reviewDeviationTarget.deviation,
        responseText: deviationAnswer.trim(),
      }
    : null

          const { saveWorkoutAndExit, isSavingWorkout } = useWorkoutSave({
    activeUserId,
    activeWorkoutDay,
    activeExerciseIndex,
    // Issue #246: нетронутый чек-ин — это дефолт панели, а не наблюдение
    // пользователя. В БД уходит null, и энергия/крепатура читают отсутствие
    // данных, а не «всё нормально». Preview/reviewEntry дефолт не трогают —
    // там он нужен для локальной адаптации тренировки.
    readinessCheckIn: readinessTouched ? readinessCheckIn : null,
    logs,
    postWorkoutSignal: postWorkoutSignalInput,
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
  })
  const reviewEntry = useMemo(() => createWorkoutHistoryEntry({
    userId: activeUserId,
    workoutDayId: activeWorkoutDay.id,
    workoutDayName: activeWorkoutDay.name,
    exercises: exercisesForReview(activeWorkoutDay.exercises, activeExerciseIndex, logs),
    logs,
    readinessCheckIn,
    history,
  }), [activeUserId, activeWorkoutDay, activeExerciseIndex, logs, readinessCheckIn, history])
  const reviewDebrief = reviewEntry.debrief
  // Issue #167: отклонение фактических повторов от ожидаемых на том же весе.
  // Считаем и показываем; на решения тренера пока не влияет.
  const reviewRepDeviation = useMemo(
    () => computeSessionRepDeviation(reviewEntry, userHistory),
    [reviewEntry, userHistory],
  )
  // Issue #419: вопрос на экране итогов. Два фиксированных варианта по знаку
  // отклонения; ни один не упоминает отказ/предельный вес, поэтому отдельной
  // подростковой формулировки не требуется.
  const reviewDeviationQuestion: DeviationQuestion | null = reviewDeviationTarget
    ? {
        prompt: reviewDeviationTarget.heavier
          ? `Ты взял ${formatWeight(reviewDeviationTarget.actualWeight)} кг вместо ${formatWeight(reviewDeviationTarget.targetWeight)} на «${reviewDeviationTarget.exerciseName}» — было легко или просто захотелось?`
          : `Ты взял ${formatWeight(reviewDeviationTarget.actualWeight)} кг вместо ${formatWeight(reviewDeviationTarget.targetWeight)} на «${reviewDeviationTarget.exerciseName}» — что помешало: устал, болит, не было времени или другое?`,
        answer: deviationAnswer,
        onChange: setDeviationAnswer,
      }
    : null


  // Issue #368: без программы из базы (или её сохранённой копии) мок не показываем.
  if (programLoad.status !== 'ready') {
    return <ProgramLoadGate state={programLoad} onRetry={retryProgramLoad} />
  }

  return (
    <ProgramProvider value={{
      users,
      activeUser,
      activeUserId,
      workoutDays,
      exerciseLibrary: programData.exerciseLibrary,
      plannedWorkouts,
      userHistory,
      nextTargets,
      coachTodaySummary,
    }}>
      <>
        <AppShell mode={screen === 'session' ? 'gym' : 'default'}>
          {toast && <div className="toast show" data-testid="toast">{toast}</div>}

          {screen === 'home' && (
            <CoachHomePage
              activeWorkoutDay={activeWorkoutDay}
              manualWorkoutDaySelected={manualWorkoutDaySelected || restoredDraftKey === activeDraftId()}
              scheduledWorkoutDays={scheduledWorkoutDays}
              allUserWorkoutDays={allUserWorkoutDays}
              extraExercisesByDay={extraExercisesByDay}
              coachMemory={coachMemory}
              coachState={coachState}
              coachTodayWorkoutDay={coachTodayWorkoutDay}
              setCoachTodayWorkoutDay={setCoachTodayWorkoutDay}
              coachTodaySummary={coachTodaySummary}
              setCoachTodaySummary={setCoachTodaySummary}
              extraWorkoutDayIds={extraWorkoutDayIds}
              setExtraWorkoutDayIds={setExtraWorkoutDayIds}
              setActiveWorkoutDayId={setActiveWorkoutDayId}
              setActiveExerciseIndex={setActiveExerciseIndex}
              setLogs={setLogs}
              onSelectUser={selectUser}
              onNavigate={navigate}
              onStartWorkout={startWorkout}
              onSelectWorkoutDay={selectWorkoutDay}
              notify={notify}
            />
          )}

        {(screen === 'preview' || screen === 'session' || screen === 'review') && (
          <GymPage
            screen={screen}
            wakeLockStatus={wakeLockStatus}
            activeWorkoutDay={activeWorkoutDay}
            previewWorkoutDay={previewWorkoutDay}
            activeExercise={activeExercise}
            activeExerciseIndex={activeExerciseIndex}
            activeLog={activeLog}
            activeSetIndex={activeSetIndex}
            previousSetsSummary={previousSetsSummary}
            visibleNextSetRecommendation={visibleNextSetRecommendation}
            allSetsCompleted={allSetsCompleted}
            restRemainingSeconds={restRemainingSeconds}
            draftStatus={draftStatus}
            nextExercise={nextExercise}
            exerciseAddSuggestion={exerciseAddSuggestion}
            progressionSummary={progressionSummary}
            totalVolume={totalVolume}
            reviewDebrief={reviewDebrief}
            reviewRepDeviation={reviewRepDeviation}
            reviewDeviationQuestion={reviewDeviationQuestion}
            isSavingWorkout={isSavingWorkout}
            workoutReadinessMode={workoutReadinessMode}
            readinessOptions={readinessOptions}
            readinessCheckIn={readinessCheckIn}
            onNavigate={navigate}
            onReadinessModeChange={setWorkoutReadinessMode}
            onReadinessCheckInChange={updateReadinessCheckIn}
            onBeginPreparedWorkout={beginPreparedWorkout}
            onClearRestTimer={clearRestTimer}
            onExtendRest={(seconds) => setRestRemainingSeconds((current) => current + seconds)}
            onEditCompletedSet={editCompletedSet}
            onRemoveSet={removeSet}
            onUpdateSetWeight={updateSetWeight}
            onUpdateSetReps={updateSetReps}
            onMarkSetDone={markSetDone}
            onAddSet={addSet}
            onRemoveCurrentExercise={removeCurrentExerciseFromWorkout}
            onAddExerciseToCurrentWorkout={addExerciseToCurrentWorkout}
            onReplaceCurrentExercise={replaceCurrentExerciseInCurrentWorkout}
            onReplaceNextExercise={replaceNextExerciseInCurrentWorkout}
            onReplacePreviewExercise={replacePreviewExercise}
            onSkipPreviewExercise={skipPreviewExercise}
            onRestoreSkipped={Object.values(previewPainOverrides).includes('skip')
              ? () => setPreviewPainOverrides({})
              : undefined}
            onAcceptCoachDecision={acceptCoachDecision}
            onGoToNextExercise={goToNextExercise}
            onUpdateExercisePain={updateExercisePain}
            onSaveAndExit={saveWorkoutAndExit}
            estimateWorkoutMinutes={estimateWorkoutMinutes}
            logs={logs}
            sheetOpen={sheetOpen}
            setSheetOpen={setSheetOpen}
            exerciseGuideOpen={exerciseGuideOpen}
            setExerciseGuideOpen={setExerciseGuideOpen}
            exercisePickerOpen={exercisePickerOpen}
            setExercisePickerOpen={setExercisePickerOpen}
          />
        )}

        {screen === 'progress' && (
          <Suspense fallback={null}>
            <ProgressPage progressDashboard={progressDashboard} activeUserId={activeUserId} />
          </Suspense>
        )}

        {screen === 'profile' && (
          <Suspense fallback={null}>
            <ProfilePage
              activeProfile={activeProfile}
              activeUser={activeUser}
              onSelectUser={selectUser}
              onUpdateQuestionnaire={updateQuestionnaire}
              onSaveQuestionnaire={saveQuestionnaire}
            />
          </Suspense>
        )}

        {screen === 'plan' && (
          <Suspense fallback={null}>
            <PlanPage
              activeProfile={activeProfile}
              activeWorkoutDay={activeWorkoutDay}
              trainingCalendar={trainingCalendar}
              selectedWeekDates={selectedWeekDates}
              weekDateOptions={weekDateOptions}
              editingPlannedWorkoutId={editingPlannedWorkoutId}
              editingPlannedDate={editingPlannedDate}
              coachState={coachState}
              onToggleWeekDate={toggleWeekDate}
              setEditingPlannedWorkoutId={setEditingPlannedWorkoutId}
              setEditingPlannedDate={setEditingPlannedDate}
              onSavePlannedWorkoutDate={savePlannedWorkoutDate}
              onRegeneratePlannedWorkout={regeneratePlannedWorkout}
              onCancelPlannedWorkout={cancelPlannedWorkout}
              onMarkPlannedWorkoutUnavailable={markPlannedWorkoutUnavailable}
              onSelectWorkoutDay={selectWorkoutDay}
              onStartWorkout={startWorkout}
              onStartEditExercise={startEditExercise}
            />
          </Suspense>
        )}

        {screen === 'library' && (
          <Suspense fallback={null}>
            <LibraryPage />
          </Suspense>
        )}

        {screen === 'onboarding' && (
          <OnboardingPage onComplete={() => setScreen('home')} />
        )}
      </AppShell>

      {screen !== 'onboarding' && (
        <BottomNav screen={screen} onNavigate={navigate} onStartWorkout={() => startWorkout()} />
      )}

      {editingExercise && editDraft && (
        <ProgramExerciseEditor
          exercise={editingExercise}
          draft={editDraft}
          onUpdateDraft={updateEditDraft}
          onSave={saveProgramExercise}
          onClose={() => setEditingExercise(null)}
        />
      )}

      {/* Issue #70: exercisePickerOpen, exerciseGuideOpen, sheetOpen modals
          moved to GymPage — they only appear during session/preview/review */}
      </>
    </ProgramProvider>
  )
}

export default App
