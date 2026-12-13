import type { WorkoutDay  } from '../../shared/types'
import type { CompletedExerciseHistory, WorkoutHistoryEntry } from './workoutHistory'
import { getCanonicalExerciseId } from './exerciseIdentity'
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile, sparklineData, trendDescription, type ExerciseE1RMHistory } from './estimatedOneRepMax'
import { isAssistedExercise } from '../lib/muscleGroups'
// Issue #109: use isTimedExercise to distinguish timed (plank) from bodyweight (push-up)
import { isTimedExercise } from './exerciseMetrics'
// Issue #192: одна проверка «прогрессия не про вес» на все тексты тренера.
import { isWeightlessProgression, nextRepRange, TIMED_SECONDS_STEP } from '../../shared/weightDirection'

export type ExerciseProgressStatus = 'растёт' | 'можно повысить' | 'закрепляем' | 'застой' | 'перегрузка' | 'была боль' | 'нет данных'

export type ProgressDashboard = {
  overview: {
    workouts14d: number
    totalVolume14d: number
    exercisesGrowing: number
    stalledExercises: number
    overloadSets: number
    painMarks: number
  }
  summary: string
  focus: Array<{
    exerciseId: string
    exerciseName: string
    status: ExerciseProgressStatus
    text: string
  }>
  exerciseStatuses: Array<{
    exerciseId: string
    exerciseName: string
    muscleGroup: string
    status: ExerciseProgressStatus
    lastResult: string
    nextTarget: string
    note: string
  }>
  recentWorkouts: Array<{
    sync?: WorkoutHistoryEntry['sync']
    id: string
    title: string
    volume: number
    note: string
  }>
  coachDecisions: Array<{
    title: string
    body: string
    source: string
  }>
  e1RMHistories: Array<{
    exerciseId: string
    exerciseName: string
    muscleGroup: string
    currentBest: number
    trendDirection: string
    trendText: string
    sparkline: Array<{ x: number; y: number }>
    dataPointCount: number
  }>
}

export function buildProgressDashboard(input: {
  history: WorkoutHistoryEntry[]
  workoutDays: WorkoutDay[]
  now?: Date
  /** Issue #173: вес тела — для e1RM упражнений с помощью (гравитрон). */
  bodyWeightKg?: number | null
  /** Issue #171: возраст — по нему e1RM отбрасывает подходы короче пяти
   *  повторов, чтобы экран прогресса и тренер считали силу одинаково. */
  age?: number | null
}): ProgressDashboard {
  const now = input.now ?? new Date()
  const recentCutoffMs = now.getTime() - 14 * 24 * 60 * 60 * 1000
  const sortedHistory = [...input.history].sort((a, b) => b.completedAt.localeCompare(a.completedAt))
  const recentHistory = sortedHistory.filter((workout) => new Date(workout.completedAt).getTime() >= recentCutoffMs)
  const programExercises = uniqueProgramExercises(input.workoutDays)
  const latestByExercise = latestExercisesById(sortedHistory)
  // Issue #192: у упражнений без веса и шага цель — повторы (у планки секунды),
  // а не килограммы. Считаем это один раз на упражнение: и подпись цели, и
  // текст фокуса читают отсюда, а не пересобирают условие каждый по-своему.
  const nextTargetById = new Map<string, NextTarget>()
  const exerciseStatuses = programExercises.map((exercise) => {
    const latest = latestByExercise.get(getCanonicalExerciseId(exercise))
    const status = exerciseStatus(latest)
    const nextTarget = resolveNextTarget(exercise, latest)
    nextTargetById.set(exercise.id, nextTarget)
    return {
      exerciseId: exercise.id,
      exerciseName: exercise.name,
      muscleGroup: exercise.muscleGroup,
      status,
      lastResult: latest ? completedSetsSummary(latest) : 'нет данных',
      nextTarget: nextTarget.label,
      note: latest?.progressionReason ?? `Стартовая цель: ${exercise.todayGoal || exercise.prescription}`,
    }
  })

  const overview = {
    workouts14d: recentHistory.length,
    totalVolume14d: recentHistory.reduce((sum, workout) => sum + workout.totalVolume, 0),
    exercisesGrowing: exerciseStatuses.filter((item) => item.status === 'можно повысить' || item.status === 'растёт').length,
    stalledExercises: exerciseStatuses.filter((item) => item.status === 'застой' || item.status === 'закрепляем').length,
    overloadSets: recentHistory.flatMap((workout) => workout.exercises).flatMap((exercise) => exercise.sets).filter((set) => set.completed && set.rpe >= 9).length,
    painMarks: recentHistory.flatMap((workout) => workout.exercises).filter((exercise) => exercise.pain).length,
  }

  const focus = exerciseStatuses
    .filter((item) => item.status !== 'нет данных')
    .slice(0, 3)
    .map((item) => ({
      exerciseId: item.exerciseId,
      exerciseName: item.exerciseName,
      status: item.status,
      text: focusText(item, nextTargetById.get(item.exerciseId)),
    }))

  const recentWorkouts = sortedHistory.slice(0, 5).map((workout) => ({
    id: workout.id,
    sync: workout.sync,
    title: `${formatShortDate(workout.completedAt)} · ${workout.workoutDayName}`,
    volume: workout.totalVolume,
    note: workoutNote(workout),
  }))

  const coachDecisions = sortedHistory
    .flatMap((workout) => workout.exercises.map((exercise) => ({ workout, exercise })))
    .filter(({ exercise }) => exercise.progressionReason)
    .slice(0, 5)
    .map(({ exercise }) => ({
      title: exercise.exerciseName,
      body: exercise.progressionReason,
      source: 'правила прогрессии',
    }))

  const e1RMHistories = buildAllExerciseE1RMHistories(
    input.history,
    e1rmOptionsForProfile({ age: input.age, weightKg: input.bodyWeightKg }),
  )
    .slice(0, 8)
    .map((h: ExerciseE1RMHistory) => ({
      exerciseId: h.exerciseId,
      exerciseName: h.exerciseName,
      muscleGroup: h.muscleGroup,
      currentBest: h.currentBest,
      trendDirection: h.trend.direction,
      trendText: trendDescription(h.trend),
      sparkline: sparklineData(h, 12),
      dataPointCount: h.dataPoints.length,
    }))

  return {
    overview,
    summary: summaryText({ overview, exerciseStatuses }),
    focus,
    exerciseStatuses,
    recentWorkouts,
    coachDecisions,
    e1RMHistories,
  }
}

function uniqueProgramExercises(workoutDays: WorkoutDay[]) {
  const map = new Map<string, WorkoutDay['exercises'][number]>()
  for (const day of workoutDays) {
    for (const exercise of day.exercises) {
      const canonicalExerciseId = getCanonicalExerciseId(exercise)
      if (!map.has(canonicalExerciseId)) map.set(canonicalExerciseId, exercise)
    }
  }
  return Array.from(map.values())
}

function latestExercisesById(history: WorkoutHistoryEntry[]) {
  const map = new Map<string, CompletedExerciseHistory>()
  for (const workout of history) {
    for (const exercise of workout.exercises) {
      const canonicalExerciseId = getCanonicalExerciseId(exercise)
      if (!map.has(canonicalExerciseId)) map.set(canonicalExerciseId, exercise)
    }
  }
  return map
}

function exerciseStatus(exercise: CompletedExerciseHistory | undefined): ExerciseProgressStatus {
  if (!exercise) return 'нет данных'
  if (exercise.pain) return 'была боль'
  if (exercise.progressionType === 'increase') return 'можно повысить'
  if (exercise.progressionType === 'deload') return 'перегрузка'
  const completedSets = exercise.sets.filter((set) => set.completed)
  const maxEffortSets = completedSets.filter((set) => set.rpe >= 9).length
  if (maxEffortSets >= Math.max(1, Math.ceil(completedSets.length / 2))) return 'закрепляем'
  if (exercise.progressionType === 'hold') return 'застой'
  return 'растёт'
}

function completedSetsSummary(exercise: CompletedExerciseHistory) {
  const completedSets = exercise.sets.filter((set) => set.completed && set.reps > 0)
  if (completedSets.length === 0) return 'нет выполненных подходов'
  // Issue #109: check isTimedExercise by name, not by weight === 0.
  // Bodyweight exercises (push-ups, pull-ups) have weight=0 but are
  // rep-based, not timed. Only plank/dead-bug should show 'сек'.
  const isTimed = isTimedExercise({ id: exercise.exerciseId, name: exercise.exerciseName, muscleGroup: exercise.muscleGroup ?? '' })
  return completedSets.map((set) => {
    if (isTimed) return `${set.reps} сек`
    if (set.weight > 0) return `${String(set.weight)}×${set.reps}`
    return `${set.reps}` // bodyweight rep-based (push-ups, etc.)
  }).join(' / ')
}

function weightLabel(weight: number) {
  return weight > 0 ? `${String(weight)} кг` : 'вес тела'
}

/** Issue #192: цель следующей сессии — либо вес, либо диапазон повторов. */
type NextTarget = {
  /** Прогрессия не про вес: отжимания, планка, подтягивания. */
  weightless: boolean
  /** Диапазон измеряется в секундах, а не в повторах. */
  timed: boolean
  /** Диапазон упёрся в потолок — расти дальше некуда. */
  atCeiling: boolean
  label: string
}

function resolveNextTarget(exercise: WorkoutDay['exercises'][number], latest: CompletedExerciseHistory | undefined): NextTarget {
  const weight = latest ? latest.nextRecommendedWeight : exercise.targetWeight
  const timed = isTimedExercise(exercise)
  if (!isWeightlessProgression(weight, exercise.weightStep)) {
    return { weightless: false, timed, atCeiling: false, label: weightLabel(weight) }
  }
  // Диапазон берём из программы: планировщик уже вписал туда цель прошлой
  // сессии, поэтому здесь видно ровно то, что будет выписано в тренировку.
  const unit = timed ? 'сек' : 'повт.'
  const range = exercise.repMin === exercise.repMax ? String(exercise.repMax) : `${exercise.repMin}–${exercise.repMax}`
  return {
    weightless: true,
    timed,
    atCeiling: nextRepRange({ repMin: exercise.repMin, repMax: exercise.repMax, timed }).atCeiling,
    label: `${range} ${unit}`,
  }
}

function formatShortDate(isoDate: string) {
  return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' }).format(new Date(isoDate))
}

function workoutNote(workout: WorkoutHistoryEntry) {
  const pain = workout.exercises.find((exercise) => exercise.pain)
  if (pain) return `${pain.exerciseName}: была боль, прогрессию блокируем`
  const overload = workout.exercises.find((exercise) => exercise.sets.some((set) => set.completed && set.rpe >= 9))
  if (overload) return `${overload.exerciseName}: был подход на пределе`
  const increase = workout.exercises.find((exercise) => exercise.progressionType === 'increase')
  if (increase) return `${increase.exerciseName}: можно аккуратно повысить вес`
  return 'тренировка сохранена, ждём динамику'
}

function focusText(item: ProgressDashboard['exerciseStatuses'][number], nextTarget?: NextTarget) {
  if (item.status === 'можно повысить') {
    // Issue #192: «можно пробовать вес тела» предлагало сделать ровно то, что
    // уже сделано. Без веса прогрессия идёт по повторам, а у потолка диапазона
    // — сменой упражнения на более сложный вариант.
    if (nextTarget?.weightless) {
      if (nextTarget.atCeiling) return `${item.exerciseName}: предел по ${nextTarget.timed ? 'времени' : 'повторам'} — пора на более сложный вариант`
      return nextTarget.timed
        ? `${item.exerciseName}: можно добавить ${TIMED_SECONDS_STEP} секунд — цель ${item.nextTarget}`
        : `${item.exerciseName}: можно добавить повтор — цель ${item.nextTarget}`
    }
    // For assisted exercises (gravitron, assisted dips) "progression" means
    // DECREASING the counterweight, not increasing weight. Phrase accordingly
    // to avoid confusing the user with "можно пробовать 47.5 кг" when the
    // number actually went DOWN.
    const assisted = isAssistedExercise(item.exerciseName)
    return assisted
      ? `${item.exerciseName}: можно уменьшать помощь до ${item.nextTarget}`
      : `${item.exerciseName}: можно пробовать ${item.nextTarget}`
  }
  if (item.status === 'закрепляем') return `${item.exerciseName}: закрепить ${item.lastResult} без отказа`
  if (item.status === 'была боль') return `${item.exerciseName}: не повышать, проверить технику или замену`
  if (item.status === 'перегрузка') return `${item.exerciseName}: разгрузить вес/объём`
  return `${item.exerciseName}: цель — стабильнее выполнить рабочие подходы`
}

function summaryText(input: { overview: ProgressDashboard['overview']; exerciseStatuses: ProgressDashboard['exerciseStatuses'] }) {
  if (input.overview.workouts14d === 0) return 'Пока нет сохранённых тренировок: после первой тренировки здесь появится динамика.'
  const firstHold = input.exerciseStatuses.find((item) => item.status === 'закрепляем' || item.status === 'перегрузка' || item.status === 'была боль')
  const firstIncrease = input.exerciseStatuses.find((item) => item.status === 'можно повысить')
  const parts = []
  if (firstHold) parts.push(`${firstHold.exerciseName}: ${firstHold.status}`)
  if (firstIncrease) {
    // Use the correct verb for assisted vs regular exercises.
    const assisted = isAssistedExercise(firstIncrease.exerciseName)
    parts.push(`${firstIncrease.exerciseName}: ${assisted ? 'можно уменьшать помощь' : 'можно повышать нагрузку'}`)
  }
  return parts.length > 0
    ? parts.join('. ') + '.'
    : 'Динамика спокойная: продолжаем копить историю и повышать нагрузку без рывков.'
}
