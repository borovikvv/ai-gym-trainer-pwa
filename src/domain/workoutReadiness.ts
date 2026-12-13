import type { ExercisePlan, WorkoutDay  } from '../../shared/types'
import { matchesPainArea } from '../../shared/painAreaMuscleMap'
import { normalizeExerciseMuscleGroup } from '../../shared/muscleGroups'
import { easierOf, easierWeight, harderWeight, isWeightlessProgression, resolveWeightDirection } from '../../shared/weightDirection'
import { isTimedExercise } from './exerciseMetrics'
import { isTeenAge } from '../../shared/teenLimits'
import { formatWeight } from '../lib/format'
import { getCanonicalExerciseId } from './exerciseIdentity'
import type { ReadinessCheckIn } from './readinessCheckIn'

const ACCESSORY_MUSCLE_KEYS = ['arms', 'shoulders', 'core']

// Issue #346: оценка длительности должна учитывать не только подходы и отдых,
// но и общую разминку один раз за тренировку и переходы между упражнениями.
const GENERAL_WARMUP_MINUTES = 8
const EXERCISE_TRANSITION_MINUTES = 1.5

export type ReadinessMode = 'normal' | 'light' | 'very_light' | 'heavy'

export type ReadinessOption = {
  mode: ReadinessMode
  label: string
  summary: string
  multiplier: number
}

export const readinessOptions: ReadinessOption[] = [
  { mode: 'normal', label: 'Обычно', summary: 'работаем по плану', multiplier: 1 },
  { mode: 'light', label: 'Полегче', summary: 'снизим нагрузку примерно на один шаг', multiplier: 0.95 },
  { mode: 'very_light', label: 'Очень легко', summary: 'сильно снизим объём и вес', multiplier: 0.9 },
  { mode: 'heavy', label: 'Готов тяжело', summary: 'прибавим шаг в весе, где это безопасно, и держим фокус на технике', multiplier: 1 },
]

export function roundToStep(weight: number, step: number) {
  if (!step) return Number(weight.toFixed(1))
  return Number((Math.round(weight / step) * step).toFixed(1))
}

export function adaptExerciseForReadiness(exercise: ExercisePlan, mode: ReadinessMode, checkIn?: ReadinessCheckIn, age?: number | null): ExercisePlan {
  const option = readinessOptions.find((item) => item.mode === mode) ?? readinessOptions[0]
  const targetedState = targetedReadinessState(exercise, checkIn)
  const step = exercise.weightStep ?? 2.5
  const direction = resolveWeightDirection(exercise)
  const weight = exercise.targetWeight
  const fixed = exercise.equipment === 'bodyweight' || isTimedExercise(exercise) || isWeightlessProgression(weight, step)
  // Округление нестандартного веса до шага не должно делать облегчение тяжелее.
  const ease = (base: number, multiplier: number) => fixed ? base : easierOf(
    base, roundToStep(easierWeight(base, base * (1 - multiplier), direction), step), direction,
  )
  const nextWeight = mode === 'heavy' && !fixed && !isTeenAge(age)
    ? roundToStep(harderWeight(weight, step, direction), step)
    : mode === 'light' || mode === 'very_light' ? ease(weight, option.multiplier) : weight
  const baseSetsCount = mode === 'very_light'
    ? Math.max(1, exercise.setsCount - 1)
    : exercise.setsCount
  const nextSetsCount = targetedState === 'pain'
    ? 1
    : targetedState === 'sore'
      ? Math.max(1, baseSetsCount - 1)
      : baseSetsCount
  const targetedWeight = targetedState === 'pain'
    ? ease(easierOf(weight, nextWeight, direction), 0.85)
    : targetedState === 'sore'
      ? ease(easierOf(weight, nextWeight, direction), 0.95)
      : nextWeight
  const nextRestSeconds = mode === 'heavy'
    ? Math.min(240, exercise.restSeconds + 30)
    : mode === 'very_light'
      ? Math.max(45, exercise.restSeconds - 15)
      : exercise.restSeconds
  const targetedFocus = targetedState === 'pain'
    ? 'Есть боль в связанной зоне: убираем риск, держим безопасную амплитуду.'
    : targetedState === 'sore'
      ? 'Отмечена забитость этой группы: режем объём и не гонимся за весом.'
      : ''
  return {
    ...exercise,
    setsCount: nextSetsCount,
    targetWeight: targetedWeight,
    prescription: `${nextSetsCount}×${exercise.repMin}–${exercise.repMax} · рекомендовано ${formatWeight(targetedWeight)} кг · отдых ${nextRestSeconds} сек`,
    todayGoal: mode === 'normal'
      ? exercise.todayGoal
      : mode === 'heavy'
        ? `тяжело, но без развала техники · ${exercise.repMin}–${exercise.repMax}`
        : `${option.summary} · ${exercise.repMin}–${exercise.repMax}`,
    coachFocus: mode === 'normal'
      ? `${targetedFocus ? `${targetedFocus} ` : ''}${exercise.coachFocus}`
      : `${targetedFocus ? `${targetedFocus} ` : ''}${option.summary}. ${exercise.coachFocus}`,
    restSeconds: nextRestSeconds,
  }
}

export function adaptWorkoutDayForReadiness(day: WorkoutDay, mode: ReadinessMode, checkIn?: ReadinessCheckIn, age?: number | null): WorkoutDay {
  const option = readinessOptions.find((item) => item.mode === mode) ?? readinessOptions[0]
  const exercises = day.exercises.map((exercise) => adaptExerciseForReadiness(exercise, mode, checkIn, age))
  return {
    ...day,
    id: mode === 'normal' ? day.id : `${day.id}-${mode}`,
    name: day.name,
    description: mode === 'normal' ? day.description : `${day.description} ${option.summary}.`,
    exercises,
  }
}

export function targetedReadinessState(exercise: ExercisePlan, checkIn?: ReadinessCheckIn) {
  if (!checkIn) return 'none'
  if ((checkIn.painAreas ?? []).some((area) => matchesPainArea(exercise, area))) return 'pain'
  if ((checkIn.soreMuscleGroups ?? []).some((group) => matchesPainArea(exercise, group))) return 'sore'
  return 'none'
}

export type PainAlternativeSuggestion =
  | { type: 'replace'; alternative: ExercisePlan['alternatives'][number]; replacement: ExercisePlan }
  | { type: 'skip' }

// Issue #339: при боли в связанной зоне предлагаем замену вместо «1 подход,
// −15%» — тренер в такой ситуации меняет движение, а не просто облегчает то же.
export function suggestPainSafeAlternative(
  exercise: ExercisePlan,
  painAreas: string[],
  exerciseLibrary: ExercisePlan[],
): PainAlternativeSuggestion | null {
  if (!painAreas.some((area) => matchesPainArea(exercise, area))) return null

  for (const alternative of exercise.alternatives) {
    const replacement = exerciseLibrary.find((item) => item.name.toLowerCase() === alternative.name.toLowerCase())
      ?? {
        ...exercise,
        id: getCanonicalExerciseId({ name: alternative.name }),
        name: alternative.name,
        previous: 'замена на сегодня',
        coachFocus: `${alternative.name}: ${alternative.reason}`,
      }
    if (!painAreas.some((area) => matchesPainArea(replacement, area))) {
      return { type: 'replace', alternative, replacement }
    }
  }
  return { type: 'skip' }
}

// Issue #339: применить выбор пользователя (замена/пропуск) на предпросмотре
// к дню до начала тренировки.
export function applyPreviewPainOverrides(
  day: WorkoutDay,
  overrides: Record<string, ExercisePlan | 'skip'>,
): WorkoutDay {
  if (Object.keys(overrides).length === 0) return day
  const exercises = day.exercises
    .filter((exercise) => overrides[exercise.id] !== 'skip')
    .map((exercise) => {
      const override = overrides[exercise.id]
      return override && override !== 'skip' ? override : exercise
    })
  return { ...day, exercises }
}

export function estimateWorkoutMinutes(day: WorkoutDay) {
  const workMinutes = day.exercises.reduce((sum, exercise) => sum + exercise.setsCount * 2.2 + (exercise.setsCount * exercise.restSeconds) / 60, 0)
  const transitionMinutes = Math.max(0, day.exercises.length - 1) * EXERCISE_TRANSITION_MINUTES
  return Math.max(20, Math.round(workMinutes + GENERAL_WARMUP_MINUTES + transitionMinutes))
}

export function fitWorkoutDayToAvailableMinutes(day: WorkoutDay, availableMinutes: number): WorkoutDay {
  if (!(availableMinutes > 0)) return day
  const dayWith = (exercises: ExercisePlan[]): WorkoutDay => ({ ...day, exercises })
  const fits = (exercises: ExercisePlan[]) => estimateWorkoutMinutes(dayWith(exercises)) <= availableMinutes
  if (fits(day.exercises)) return day

  let exercises = day.exercises.slice()

  while (exercises.length > 1 && !fits(exercises)) {
    const last = exercises[exercises.length - 1]
    const muscleKey = normalizeExerciseMuscleGroup(last.muscleGroup, last.name)
    if (!ACCESSORY_MUSCLE_KEYS.includes(muscleKey)) break
    exercises = exercises.slice(0, -1)
  }

  while (!fits(exercises)) {
    let reduced = false
    for (let i = exercises.length - 1; i >= 0; i--) {
      if (fits(exercises)) break
      const exercise = exercises[i]
      if (exercise.setsCount > 1) {
        exercises[i] = exerciseWithReducedSet(exercise)
        reduced = true
      }
    }
    if (!reduced) break
  }

  while (exercises.length > 1 && !fits(exercises)) {
    exercises = exercises.slice(0, -1)
  }

  return dayWith(exercises)
}

function exerciseWithReducedSet(exercise: ExercisePlan): ExercisePlan {
  const setsCount = exercise.setsCount - 1
  return {
    ...exercise,
    setsCount,
    prescription: `${setsCount}×${exercise.repMin}–${exercise.repMax} · рекомендовано ${formatWeight(exercise.targetWeight)} кг · отдых ${exercise.restSeconds} сек`,
  }
}
