import type { ExercisePlan, WorkoutDay  } from '../../shared/types'
import type { ExerciseAddSuggestion } from '../domain/exerciseSuggestion'
import type { ExerciseLog } from '../domain/workoutHistory'
import type { WorkoutSetInput } from '../domain/progression'
import type { NextSetHint } from './gymTypes'
import { useEffect, useRef } from 'react'
import { isTimedExercise } from '../domain/exerciseMetrics'
import { NextSetCoachCard } from './NextSetCoachCard'
import { InfoHint } from './ui'
import { CurrentStepCard } from './CurrentStepCard'
import { PainQuestionnaire } from './PainQuestionnaire'
import { Plus, Trash2 } from 'lucide-react'
import type { WakeLockStatus } from '../hooks/useWakeLock'

type GymScreenProps = {
  activeWorkoutDay: WorkoutDay
  // Issue #458: честный индикатор удержания экрана во время тренировки.
  wakeLockStatus: WakeLockStatus
  activeExercise: ExercisePlan
  activeExerciseIndex: number
  activeLog: ExerciseLog
  activeSetIndex: number
  previousSetsSummary: string
  visibleNextSetRecommendation: NextSetHint | null
  allSetsCompleted: boolean
  restRemainingSeconds: number
  draftStatus: string
  nextExercise?: ExercisePlan
  exerciseAddSuggestion: ExerciseAddSuggestion | null
  formatWeight: (weight: number) => string
  navigate: (screen: 'home' | 'review') => void
  openExerciseGuide: () => void
  openReplacementSheet: () => void
  openExercisePicker: () => void
  clearRestTimer: () => void
  extendRest: (seconds: number) => void
  editCompletedSet: (setIndex: number) => void
  updateSetWeight: (setIndex: number, value: string, source?: 'coach') => void
  updateSetReps: (setIndex: number, value: string) => void
        markSetDone: (setIndex: number, patch?: Partial<WorkoutSetInput>) => void
        addSet: () => void
        removeCurrentExercise: () => void
        removeSet: (setIndex: number) => void
        addSuggestedExercise: () => void
        applyCoachExerciseSuggestion: (recommendation: NextSetHint) => void
        acceptCoachDecision: (recommendation: NextSetHint) => void
        goToNextExercise: () => void
        // Issue #163: post-exercise pain questionnaire
        onUpdateExercisePain: (painData: Partial<Pick<ExerciseLog, 'pain' | 'painLocation' | 'painIntensity' | 'redFlags'>>) => void
}

export function GymScreen({
  activeWorkoutDay,
  wakeLockStatus,
  activeExercise,
  activeExerciseIndex,
  activeLog,
  activeSetIndex,
  previousSetsSummary,
  visibleNextSetRecommendation,
  allSetsCompleted,
  restRemainingSeconds,
  draftStatus,
  nextExercise,
  exerciseAddSuggestion,
  formatWeight,
  navigate,
  openExerciseGuide,
  openReplacementSheet,
  openExercisePicker,
  clearRestTimer,
  extendRest,
  editCompletedSet,
  updateSetWeight,
  updateSetReps,
        markSetDone,
        addSet,
        removeCurrentExercise,
        removeSet,
        addSuggestedExercise,
        applyCoachExerciseSuggestion,
        acceptCoachDecision,
        goToNextExercise,
        onUpdateExercisePain,
}: GymScreenProps) {
  const timedExercise = isTimedExercise(activeExercise)

  // Coach recommendation autofill: when the coach recommends a weight/reps
  // for the next set, automatically fill the active set's input fields.
  // Only applies to 'continue', 'hold_load', 'reduce_load' actions (not
  // stop/replace/skip/finish — those need user interaction).
  const lastAppliedRecKey = useRef<string | null>(null)
  useEffect(() => {
    if (!visibleNextSetRecommendation) return
    const rec = visibleNextSetRecommendation
    const isAutofillAction = ['continue', 'hold_load', 'reduce_load'].includes(rec.action)
    if (!isAutofillAction) return
    if (allSetsCompleted) return
    if (activeSetIndex < 0) return

    // Avoid re-applying the same recommendation (would override user edits)
    const recKey = `${activeExercise.id}:${activeSetIndex}:${rec.weight}:${rec.reps}`
    if (lastAppliedRecKey.current === recKey) return
    lastAppliedRecKey.current = recKey

    // Check if the set already has the recommended values (user may have
    // already entered them manually)
    const currentSet = activeLog.sets[activeSetIndex]
    if (currentSet && currentSet.weight === rec.weight && currentSet.reps === rec.reps) return

    // Apply recommendation
    updateSetWeight(activeSetIndex, String(rec.weight), 'coach')
    updateSetReps(activeSetIndex, String(rec.reps))
  }, [visibleNextSetRecommendation, activeSetIndex, activeExercise.id, allSetsCompleted, activeLog.sets, updateSetWeight, updateSetReps])

  // Separate: is this a "continue/hold/reduce" recommendation (show inline)
  // or a "stop/replace/skip/finish" (show as separate card)?
  const rec = visibleNextSetRecommendation
  const isInlineRec = rec && ['continue', 'hold_load', 'reduce_load'].includes(rec.action) && !allSetsCompleted
  const isCardRec = rec && !['continue', 'hold_load', 'reduce_load'].includes(rec.action)

  // Issue #114: один источник правды для «какой вес делать прямо сейчас».
  // Карточка «Цель» раньше всегда показывала статичный activeExercise.todayGoal
  // (план цикла), а поле ввода заполнялось живой рекомендацией тренера — веса
  // расходились и было непонятно, что поднимать. Теперь «Цель» показывает живую
  // рекомендацию (когда она есть), совпадая с инпутом; статичный план цикла
  // уходит в приглушённый подпись и виден только когда он отличается от того,
  // что тренер советует прямо сейчас.
  const liveGoal = isInlineRec && rec.weight > 0
    ? (timedExercise
        ? `${rec.reps || activeExercise.repMin} сек`
        : `${formatWeight(rec.weight)} кг × ${rec.reps || activeExercise.repMin}`)
    : null
  const plannedWeight = activeExercise.targetWeight
  const differsFromPlan = isInlineRec && rec.weight > 0 && !timedExercise
    && Math.abs(rec.weight - plannedWeight) >= 0.05
  const cyclePlanTrend = differsFromPlan
    ? `план цикла ${formatWeight(plannedWeight)} кг`
    : undefined

  // Issue #122: progress fraction for slim top bar
  const totalExercises = activeWorkoutDay.exercises.length
  const progressFraction = totalExercises > 0 ? (activeExerciseIndex + 1) / totalExercises : 0

  return (
    <section className="screen active session-screen">
      {/* Issue #122: slim top bar — ← Выйти · progress · i/N */}
      <div className="session-top-bar">
        <button className="session-top-bar__back" type="button" onClick={() => {
          if (window.confirm('Выйти из тренировки? Несохранённый прогресс будет потерян.')) {
            navigate('home')
          }
        }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5M12 19l-7-7 7-7" /></svg>
          Выйти
        </button>
        <div className="session-top-bar__progress" aria-hidden="true">
          <div className="session-top-bar__progress-fill" style={{ width: `${progressFraction * 100}%` }} />
        </div>
        <span className="session-top-bar__counter">{activeExerciseIndex + 1} / {totalExercises}</span>
        {wakeLockStatus !== 'idle' && (
          <span
            className="wake-lock-indicator"
            data-testid="wake-lock-indicator"
            data-state={wakeLockStatus}
          >
            {wakeLockStatus === 'active'
              ? 'экран не гаснет'
              : 'экран может погаснуть · Автоблокировка: Никогда'}
          </span>
        )}
      </div>
      <span className="sr-only" data-testid="gym-active-day">Вкладка «Зал» · {activeWorkoutDay.name}</span>
      <span className="sr-only" data-testid="gym-progress-counter">Сейчас · {activeExerciseIndex + 1} из {totalExercises}</span>

      {/* Issue #122: exercise header */}
      <div className="gym-exercise-head">
        <div className="gym-exercise-head__copy">
          <span className="eyebrow">{activeExercise.prescription}</span>
          <h2>{activeExercise.name}</h2>
        </div>
        <div className="gym-exercise-head__actions">
          <button className="secondary compact" type="button" onClick={openExerciseGuide} aria-label={`Открыть описание упражнения: ${activeExercise.name}`}>Техника</button>
          <button className="secondary compact" type="button" onClick={openReplacementSheet}>Замена</button>
        </div>
      </div>

      {/* Фаза 3.1: фокусная карточка «что сейчас делать» — работа или отдых.
          Логгер (степперы + RIR + Готово) — первым, как в прототипе. */}
      <CurrentStepCard
        exercise={activeExercise}
        activeLog={activeLog}
        activeSetIndex={activeSetIndex}
        allSetsCompleted={allSetsCompleted}
        recommendation={isInlineRec ? rec : null}
        restRemainingSeconds={restRemainingSeconds}
        timedExercise={timedExercise}
        formatWeight={formatWeight}
        updateSetWeight={updateSetWeight}
        updateSetReps={updateSetReps}
        addSet={addSet}
        markSetDone={markSetDone}
        extendRest={extendRest}
        skipRest={clearRestTimer}
        removeSet={removeSet}
      />

      {/* Compact "Прошлый раз / Цель" — инлайн, как в прототипе (не большие карточки).
          Issue #114: «Цель» отражает живого тренера; план цикла — приглушённо. */}
      <div className="gym-prevgoal">
        <div>
          <span className="gym-prevgoal__label">Прошлый раз</span>
          <b className="gym-prevgoal__value">{previousSetsSummary}</b>
        </div>
        <div>
          <span className="gym-prevgoal__label">Цель</span>
          <b className="gym-prevgoal__value gym-prevgoal__value--goal">{liveGoal ?? activeExercise.todayGoal}</b>
          {cyclePlanTrend && <span className="gym-prevgoal__trend">{cyclePlanTrend}</span>}
        </div>
      </div>

      {/* Issue #122: set chips row — done / current / upcoming */}
      <div className="set-chips" role="tablist" aria-label="Подходы">
        {activeLog.sets.map((set, i) => {
          const isDone = set.completed
          const isCurrent = i === activeSetIndex && !isDone && !allSetsCompleted
          const chipClass = isDone ? 'set-chip--done' : isCurrent ? 'set-chip--current' : 'set-chip--upcoming'
          const label = isDone
            ? (timedExercise ? `${set.reps} сек` : set.weight > 0 ? `${formatWeight(set.weight)}×${set.reps}` : `${set.reps}`)
            : isCurrent ? 'сейчас' : `${i + 1}`
          return (
            <button
              key={i}
              className={`set-chip ${chipClass}`}
              onClick={() => isDone && editCompletedSet(i)}
              aria-label={`Подход ${i + 1}${isDone ? ': выполнен' : isCurrent ? ': текущий' : ''}`}
            >
              <span className="set-chip__num">{i + 1}</span>
              <span className="set-chip__value">{label}</span>
            </button>
          )
        })}
      </div>

      {/* «Дальше» — только когда все подходы сделаны (как в прототипе). */}
      {allSetsCompleted && (
        <div className="next-card session-next-card">
          <div>
            <div className="muted">{nextExercise ? 'Дальше' : 'Финиш'}</div>
            <b>{nextExercise ? nextExercise.name : 'Все упражнения пройдены'}</b>
            {nextExercise && <div className="muted">{nextExercise.prescription}</div>}
          </div>
        </div>
      )}

      {/* Issue #163: post-exercise pain questionnaire — after all sets done */}
      {allSetsCompleted && (
        <PainQuestionnaire
          pain={activeLog.pain}
          painLocation={activeLog.painLocation}
          painIntensity={activeLog.painIntensity}
          redFlags={activeLog.redFlags}
          onPainChange={onUpdateExercisePain}
          onStopSession={() => navigate('review')}
        />
      )}

      {/* Issue #122: dashed "Добавить упражнение" + danger "Удалить" */}
      <button className="gym-add-exercise-btn" type="button" onClick={openExercisePicker}>
        <Plus size={16} aria-hidden="true" /> Добавить упражнение
      </button>
      <button className="gym-remove-exercise-btn" type="button" onClick={removeCurrentExercise}>
        <Trash2 size={14} aria-hidden="true" /> Удалить текущее упражнение
      </button>

      {/* Coach card — only for stop/replace/skip/finish actions. */}
      {isCardRec && (
        <NextSetCoachCard
          recommendation={visibleNextSetRecommendation}
          allSetsCompleted={allSetsCompleted}
          formatWeight={formatWeight}
          onApplySuggestedExercise={applyCoachExerciseSuggestion}
          onAcceptCoachDecision={acceptCoachDecision}
        />
      )}

      {exerciseAddSuggestion && (
        <div className="card coach-add-exercise">
          <div className="coach-add-exercise__head">
            <div className="label">Тренер предлагает добавить</div>
            <InfoHint hint={exerciseAddSuggestion.reason} />
          </div>
          <b className="coach-add-exercise__name">{exerciseAddSuggestion.exercise.name}</b>
          <button
            className="secondary compact coach-add-exercise__action"
            onClick={addSuggestedExercise}
            aria-label={`Добавить предложенное упражнение: ${exerciseAddSuggestion.exercise.name}`}
          >
            добавить
          </button>
        </div>
      )}

      {draftStatus && (
        <p className="autosave-line" role="status">{draftStatus}</p>
      )}
      <span className="sr-only">Прошлый раз: {previousSetsSummary}</span>

      {/* Issue #122: sticky action bar — one state-labeled primary
          (Пропустить → / Следующее → / К разбору →) + компактный Финиш,
          как в прототипе (nextCta + Финиш). */}
      <div className="gym-action-bar">
        <button
          className="primary"
          type="button"
          onClick={nextExercise ? goToNextExercise : () => navigate('review')}
          aria-label={
            !allSetsCompleted ? 'Пропустить упражнение'
              : nextExercise ? 'Перейти к следующему упражнению'
                : 'К разбору тренировки'
          }
        >
          {!allSetsCompleted ? 'Пропустить →' : nextExercise ? 'Следующее →' : 'К разбору →'}
        </button>
        <button className="gym-action-bar__finish" type="button" onClick={() => navigate('review')} aria-label="Завершить всю тренировку">
          Финиш
        </button>
      </div>
    </section>
  )
}
