import type { WorkoutDay, ExercisePlan, Screen } from '../../shared/types'
import type { PlanChange } from '../domain/planExplanation'
import type { ExerciseLog } from '../domain/workoutHistory'
import type { NextSetHint } from '../components/gymTypes'
import type { ExerciseAddSuggestion } from '../domain/exerciseSuggestion'
import type { ReadinessCheckIn } from '../domain/readinessCheckIn'
import { useState } from 'react'
import { useProgram } from '../contexts/ProgramContext'
import { useBodyWeightLog } from '../hooks/useBodyWeightLog'
import { BodyWeightCard } from '../components/BodyWeightCard'
import { PreWorkoutPreview } from '../components/PreWorkoutPreview'
import { GymScreen } from '../components/GymScreen'
import { WorkoutReviewScreen, type DeviationQuestion } from '../components/WorkoutReviewScreen'
import { ExercisePickerSheet } from '../components/ExercisePickerSheet'
import { ExerciseGuideModal } from '../components/ExerciseGuideModal'
import { ReplacementSheet } from '../components/ReplacementSheet'
import { formatWeight } from '../lib/format'
import type { WakeLockStatus } from '../hooks/useWakeLock'

type ReadinessMode = 'normal' | 'light' | 'very_light' | 'heavy'

interface ReadinessOption {
  mode: ReadinessMode
  label: string
  summary: string
  multiplier: number
}

interface GymPageProps {
  screen: Screen
  // Issue #458: состояние wake lock — показываем на экране «Зал» честно.
  wakeLockStatus: WakeLockStatus
  // Workout data
  activeWorkoutDay: WorkoutDay
  previewWorkoutDay: WorkoutDay
  planChanges: PlanChange[]
  activeExercise: ExercisePlan | undefined
  activeExerciseIndex: number
  activeLog: ExerciseLog | undefined
  activeSetIndex: number
  previousSetsSummary: string
  visibleNextSetRecommendation: NextSetHint | null
  allSetsCompleted: boolean
  restRemainingSeconds: number
  draftStatus: unknown
  nextExercise: ExercisePlan | undefined
  exerciseAddSuggestion: ExerciseAddSuggestion | null
  // Review data
  progressionSummary: import("../domain/progression").ProgressionResult[]
  totalVolume: number
  reviewDebrief: import("../domain/workoutDebrief").WorkoutDebrief | null | undefined
  // Issue #167: отклонение фактических повторов от ожидаемых на том же весе
  reviewRepDeviation: import("../domain/repExpectation").SessionRepDeviation | null | undefined
  // Issue #419: вопрос тренера на экране итогов (один повод за тренировку)
  reviewDeviationQuestion: DeviationQuestion | null | undefined
  isSavingWorkout: boolean
  // Readiness
  workoutReadinessMode: ReadinessMode
  readinessOptions: ReadinessOption[]
  readinessCheckIn: ReadinessCheckIn
  // Navigation
  onNavigate: (screen: Screen, options?: { allowReviewExit?: boolean }) => void
  // Workout actions
  onReadinessModeChange: (mode: ReadinessMode) => void
  onReadinessCheckInChange: (patch: Partial<ReadinessCheckIn>) => void
  onBeginPreparedWorkout: () => void
  onClearRestTimer: () => void
  onExtendRest: (seconds: number) => void
  onEditCompletedSet: (setIndex: number) => void
  onRemoveSet: (setIndex: number) => void
  onUpdateSetWeight: (setIndex: number, weight: string, source?: 'coach') => void
  onUpdateSetReps: (setIndex: number, reps: string) => void
  onMarkSetDone: (setIndex: number) => void
  onAddSet: () => void
  onRemoveCurrentExercise: () => void
  onAddExerciseToCurrentWorkout: (exercise: ExercisePlan) => void
  onReplaceCurrentExercise: (replacement: ExercisePlan) => void
  onReplaceNextExercise: (exercise: ExercisePlan) => void
  onReplacePreviewExercise: (exerciseId: string, replacement: ExercisePlan) => void
  onRestoreSkipped?: () => void
  onSkipPreviewExercise: (exerciseId: string) => void
  onAcceptCoachDecision: (recommendation: NextSetHint) => void
  onGoToNextExercise: () => void
  onUpdateExercisePain: (painData: Partial<Pick<ExerciseLog, 'pain' | 'painLocation' | 'painIntensity' | 'redFlags'>>) => void
  onSaveAndExit: () => void
  // Utils
  estimateWorkoutMinutes: (day: WorkoutDay) => number
  // Issue #82: logs for progress bar computation
  logs: Record<string, ExerciseLog>
  // Modal state (owned by App.tsx, triggered by useWorkoutNavigation)
  sheetOpen: boolean
  setSheetOpen: (open: boolean) => void
  exerciseGuideOpen: boolean
  setExerciseGuideOpen: (open: boolean) => void
  exercisePickerOpen: boolean
  setExercisePickerOpen: (open: boolean) => void
}

/**
 * Issue #70 (#37 part 2): Page component for workout screens.
 *
 * Wraps PreWorkoutPreview, GymScreen, WorkoutReviewScreen, and the
 * workout-specific modals (ExercisePickerSheet, ExerciseGuideModal,
 * ReplacementSheet). Moves ~96 lines of JSX + 3 useState from App.tsx
 * into this file.
 *
 * The heavy hooks (useWorkoutSession, useWorkoutSetActions, etc.) stay
 * in App.tsx because their outputs are shared with useActiveWorkoutContext.
 * In #73 (final), as more state moves to context, these hooks can move here.
 */
export function GymPage(props: GymPageProps) {
  const program = useProgram()

  // Modal state is owned by App.tsx (because useWorkoutNavigation hook
  // triggers setExerciseGuideOpen/setExercisePickerOpen). GymPage just
  // renders the modals using the passed-in state + setters.
  const {
    sheetOpen, setSheetOpen,
    exerciseGuideOpen, setExerciseGuideOpen,
    exercisePickerOpen, setExercisePickerOpen,
  } = props

  const { screen, onNavigate } = props

  // Issue #176: вес тела спрашиваем ПЕРЕД тренировкой — после зала измерение
  // занижено обезвоживанием и в тренд не годится. Пропуск живёт до выхода с
  // экрана: закрытая карточка ничего не блокирует и ни на что не влияет.
  const bodyWeight = useBodyWeightLog(program.activeUserId)
  const [bodyWeightDismissed, setBodyWeightDismissed] = useState(false)
  const bodyWeightCard = bodyWeight.shouldAsk && !bodyWeightDismissed
    ? (
      <BodyWeightCard
        isSaving={bodyWeight.isSaving}
        lastKnownKg={bodyWeight.trend?.latestKg ?? null}
        onSubmit={(weightKg) => { void bodyWeight.record(weightKg) }}
        onDismiss={() => setBodyWeightDismissed(true)}
      />
    )
    : null

  if (screen !== 'preview' && !props.activeExercise) {
    return (
      <section className="screen active">
        <p role="status">В тренировке нет упражнений.</p>
        <button className="primary" onClick={() => onNavigate('plan', { allowReviewExit: true })}>Открыть календарь</button>
      </section>
    )
  }

  return (
    <>
      {screen === 'preview' && (
        <PreWorkoutPreview
          workoutDay={props.previewWorkoutDay}
          planChanges={props.planChanges}
          readinessMode={props.workoutReadinessMode}
          readinessOptions={props.readinessOptions}
          readinessCheckIn={props.readinessCheckIn}
          onReadinessModeChange={props.onReadinessModeChange}
          onReadinessCheckInChange={props.onReadinessCheckInChange}
          onBack={() => onNavigate('home')}
          onBegin={props.onBeginPreparedWorkout}
          estimateWorkoutMinutes={props.estimateWorkoutMinutes}
          formatWeight={formatWeight}
          bodyWeightCard={bodyWeightCard}
          exerciseLibrary={program.exerciseLibrary}
          onReplacePreviewExercise={props.onReplacePreviewExercise}
          onSkipPreviewExercise={props.onSkipPreviewExercise}
          onRestoreSkipped={props.onRestoreSkipped}
          onOpenCalendar={() => onNavigate('plan')}
        />
      )}

      {screen === 'session' && (
        <GymScreen
          activeWorkoutDay={props.activeWorkoutDay}
          wakeLockStatus={props.wakeLockStatus}
          activeExercise={props.activeExercise!}
          activeExerciseIndex={props.activeExerciseIndex}
          activeLog={props.activeLog!}
          activeSetIndex={props.activeSetIndex}
          previousSetsSummary={props.previousSetsSummary}
          visibleNextSetRecommendation={props.visibleNextSetRecommendation}
          allSetsCompleted={props.allSetsCompleted}
          restRemainingSeconds={props.restRemainingSeconds}
          draftStatus={props.draftStatus as string}
          nextExercise={props.nextExercise}
          exerciseAddSuggestion={props.exerciseAddSuggestion}
          formatWeight={formatWeight}
          navigate={(nextScreen: Screen) => onNavigate(nextScreen)}
          openExerciseGuide={() => setExerciseGuideOpen(true)}
          openReplacementSheet={() => setSheetOpen(true)}
          openExercisePicker={() => setExercisePickerOpen(true)}
          clearRestTimer={props.onClearRestTimer}
          extendRest={props.onExtendRest}
          editCompletedSet={props.onEditCompletedSet}
          updateSetWeight={props.onUpdateSetWeight}
          updateSetReps={props.onUpdateSetReps}
          markSetDone={props.onMarkSetDone}
          addSet={props.onAddSet}
          removeCurrentExercise={props.onRemoveCurrentExercise}
          removeSet={props.onRemoveSet}
          addSuggestedExercise={() => {
            if (props.exerciseAddSuggestion) props.onAddExerciseToCurrentWorkout(props.exerciseAddSuggestion.exercise)
          }}
          applyCoachExerciseSuggestion={(recommendation: { suggestedExercise?: ExercisePlan; action?: string }) => {
            if (!recommendation.suggestedExercise) return
            if (recommendation.action === 'replace_next_exercise') {
              props.onReplaceNextExercise(recommendation.suggestedExercise)
              return
            }
            props.onAddExerciseToCurrentWorkout(recommendation.suggestedExercise)
          }}
          acceptCoachDecision={props.onAcceptCoachDecision}
          goToNextExercise={props.onGoToNextExercise}
          onUpdateExercisePain={props.onUpdateExercisePain}
        />
      )}

      {screen === 'review' && (
        <WorkoutReviewScreen
          progressionSummary={props.progressionSummary}
          totalVolume={props.totalVolume}
          debrief={props.reviewDebrief}
          repDeviation={props.reviewRepDeviation}
          deviationQuestion={props.reviewDeviationQuestion}
          isSaving={props.isSavingWorkout}
          onBackToWorkout={() => onNavigate('session')}
          onSaveAndExit={props.onSaveAndExit}
        />
      )}

      {/* Workout-specific modals — moved from App.tsx */}
      {exercisePickerOpen && (
        <ExercisePickerSheet
          exerciseLibrary={program.exerciseLibrary}
          activeExercises={props.activeWorkoutDay.exercises}
          onAddExercise={props.onAddExerciseToCurrentWorkout}
          onClose={() => setExercisePickerOpen(false)}
        />
      )}

      {exerciseGuideOpen && props.activeExercise && (
        <ExerciseGuideModal
          exercise={props.activeExercise}
          onClose={() => setExerciseGuideOpen(false)}
        />
      )}

      {sheetOpen && props.activeExercise && (
        <ReplacementSheet
          exercise={props.activeExercise}
          exerciseLibrary={program.exerciseLibrary}
          onClose={() => setSheetOpen(false)}
          onChooseReplacement={(replacement: ExercisePlan) => {
            props.onReplaceCurrentExercise(replacement)
            setSheetOpen(false)
          }}
        />
      )}
    </>
  )
}
