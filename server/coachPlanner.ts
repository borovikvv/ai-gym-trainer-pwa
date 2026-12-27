// Issue #66 (#36 decomposition): all `any` replaced with concrete types.
// Removed `// @ts-nocheck` pragma — the file now compiles under tsc.
import type { CoachState, MesocycleState, VolumeLandmark, WorkoutHistoryEntry } from '../shared/types.js'
import { canonicalExerciseId } from '../shared/exerciseIdentity.js'
import type { LibrarySuggestion } from '../shared/librarySuggestions.js'
import { isLibraryName, makeLibrarySuggestion } from './services/librarySuggestions.js'
import { isTimedExerciseName, labelForLower, normalizeExerciseMuscleGroup, normalizeMuscleGroup } from '../shared/muscleGroups.js'
import { formatWeight, roundWeight } from '../shared/format.js'
// Issue #192: прогрессия по повторам, когда веса нет — правило одно на тренера,
// планировщик и оба дебрифа.
import {
  isWeightlessProgression,
  isDisproportionateStep,
  resolveWeightDirection,
  nextRepRange,
  BODYWEIGHT_REP_CEILING,
  TIMED_SECONDS_CEILING,
} from '../shared/weightDirection.js'
import { getVolumeLandmarks, classifyVolumeStatus, getVolumeRecommendation } from './volumeLandmarks.js'
import { getUserTrainingPolicy, type UserTrainingPolicy } from './userTrainingPolicies.js'
import { isDeloadWeek, applyDeloadReduction } from './mesocycle.js'
import { findReplacementForFatigue, type LibraryExercise } from './exerciseMatcher.js'

const russianWeekdayOrder = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
export const COACH_PERSONA = 'Профиль тренера: персональный силовой тренер, спокойный и строгий по технике. Приоритеты: безопасность, постепенная прогрессия, восстановление, баланс недели, понятные короткие подсказки. Не гони пользователя в отказ без причины, не создавай две одинаковые ближайшие тренировки, не ставь запрещённые упражнения и не ломай цель анкеты.'

// ---------------------------------------------------------------------------
// Input / output interfaces
// ---------------------------------------------------------------------------

interface ProfileForPlanner {
  userId?: string
  age?: number | null
  trainingDays?: string[]
}

interface ExerciseInput {
  exerciseId?: string
  id?: string
  programExerciseId?: string
  name?: string
  muscleGroup?: string
  muscle_group?: string
  setsCount?: number
  sets_count?: number
  repMin?: number
  rep_min?: number
  repMax?: number
  rep_max?: number
  targetWeight?: number
  target_weight?: number
  weightStep?: number
  weight_step?: number
  restSeconds?: number
  rest_seconds?: number
  targetMuscles?: string[]
  target_muscles?: string[]
  movementPattern?: string | null
  movement_pattern?: string | null
  equipment?: string | null
  exerciseType?: string | null
  exercise_type?: string | null
  difficultyLevel?: string | null
  difficulty_level?: string | null
  weightDirection?: string | null
  weight_direction?: string | null
  /** Issue #192: варианты замены из справочника — опора для шага после потолка. */
  alternatives?: Array<{ name?: string; reason?: string }> | null
}

interface NormalizedLibraryExercise {
  id: string
  name: string
  muscleGroup: string
  muscleKey: string
  setsCount: number
  repMin: number
  repMax: number
  targetWeight: number
  weightStep: number
  restSeconds: number
  targetMuscles: string[]
  movementPattern: string | null
  equipment: string | null
  exerciseType: string | null
  difficultyLevel: string | null
  /** Issue #173: 'load' | 'assistance' из справочника; null = по имени. */
  weightDirection: string | null
}

interface WorkoutDayInput {
  id?: string
  dayKey?: string
  name?: string
  label?: string
  description?: string
  sortOrder?: number
  exercises?: ExerciseInput[]
}

interface CompletedWorkout {
  workoutDayId?: string
}

interface BuildSafeCoachPlanInput {
  profile?: ProfileForPlanner
  workoutDays?: WorkoutDayInput[]
  completedWorkout?: CompletedWorkout | null
  history?: WorkoutHistoryEntry[]
  now?: Date
  coachState?: CoachState | Partial<CoachState> | null
  exerciseLibrary?: ExerciseInput[]
}

export interface CoachPlanChange {
  programExerciseId?: string
  exerciseId?: string
  exerciseName?: string
  targetWeight: number
  setsCount: number
  repMin: number
  repMax: number
  intensityTarget?: string
  restSeconds?: number
  todayGoal?: string
  coachFocus?: string
}

export interface SafeCoachPlan {
  source: string
  summary: string
  nextWorkoutDayId: string | null
  changes: CoachPlanChange[]
  warnings: string[]
  librarySuggestions?: LibrarySuggestion[]
  /** Issue #272: фиксируем факт клампа — правила молча правят LLM или нет. */
  clamped: boolean
}

interface ClampCoachPlanInput {
  plan?: Partial<SafeCoachPlan> | null
  nextWorkoutDay: WorkoutDayInput | null
  exerciseLibrary?: ExerciseInput[]
}

interface ChooseNextWorkoutDayInput {
  workoutDays?: WorkoutDayInput[]
  completedWorkout?: CompletedWorkout | null
  now?: Date
  profile?: ProfileForPlanner
}

interface BuildCoachPromptInput {
  profile?: ProfileForPlanner
  workoutDays?: WorkoutDayInput[]
  completedWorkout?: CompletedWorkout | null
  history?: WorkoutHistoryEntry[]
  nextWorkoutDay?: WorkoutDayInput | null
  coachState?: CoachState | Partial<CoachState> | null
  exerciseLibrary?: ExerciseInput[]
  // Issue #107: structured analysis flags so LLM can reason about plateaus
  analysisResult?: {
    exerciseFlags?: Array<{
      exerciseId: string
      exerciseName: string
      status: string
      recommendation: string
      reason: string
      weeksStagnant?: number
      slopePerWeek?: number
    }>
    globalFlags?: {
      overtraining: boolean
      overtrainingReason?: string
      recommendedDeload: boolean
      muscleImbalance?: Array<{ muscleGroup: string; status: string }>
    }
    summary?: string
  } | null
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function buildSafeCoachPlan({
  profile,
  workoutDays,
  completedWorkout,
  history = [],
  now = new Date(),
  coachState = null,
  exerciseLibrary = [],
}: BuildSafeCoachPlanInput): SafeCoachPlan {
  const nextWorkoutDay = chooseNextWorkoutDay({ workoutDays, completedWorkout, now, profile })
  if (!nextWorkoutDay) {
    return {
      source: 'rules',
      summary: 'Не удалось определить следующую тренировку: нет активных дней программы.',
      nextWorkoutDayId: null,
      changes: [],
      warnings: ['Нет активных тренировочных дней.'],
      clamped: false,
    }
  }

  const daysUntilNext = daysUntilNextTrainingDay(profile?.trainingDays ?? [], nextWorkoutDay, workoutDays ?? [], now)
  const recoveryNote = daysUntilNext !== null && daysUntilNext <= 0
    ? 'следующая тренировка сегодня — держим объём умеренным и без отказа'
    : 'после текущей тренировки даём рабочую, но контролируемую нагрузку'

  const mesocycleDeload = isDeloadWeek((coachState as { mesocycle?: MesocycleState | null })?.mesocycle ?? null)

  const library = normalizeExerciseLibrary(exerciseLibrary)
  const usedExerciseIds = new Set((workoutDays ?? []).flatMap((day) => (day.exercises ?? []).map((exercise) => canonicalExerciseId(exercise))))
  const changes: CoachPlanChange[] = nextWorkoutDay.exercises!.map((exercise) => {
    const recent = latestExerciseHistory(history, exercise.exerciseId)
    let targetWeight = recent?.nextRecommendedWeight ?? Number(exercise.targetWeight ?? 0)
    const hadPain = Boolean(recent?.pain)
    const hardRecent = (recent?.sets ?? []).some((set) => set.completed && Number(set.rpe) >= 9)
    let setsCount = daysUntilNext !== null && daysUntilNext <= 0 ? Math.max(2, Math.min(Number(exercise.setsCount ?? 0), 2)) : Number(exercise.setsCount ?? 0)

    let muscleGroupSetsLast7Days = 0
    // Issue #171: передаём профиль целиком — из него берётся возраст. Раньше
    // сюда уходил один userId, и возрастная фаза всегда выходила 'adult'.
    const ageProfile: UserTrainingPolicy | null = getUserTrainingPolicy(profile ?? null)
    const phase = ageProfile?.ageRecoveryProfile?.phase ?? 'adult'
    const volumeMuscleKey = normalizeExerciseMuscleGroup(exercise.muscleGroup ?? exercise.muscle_group ?? '', exercise.name ?? '')
    const baseLandmarks = getVolumeLandmarks(volumeMuscleKey, phase)
    const overrideLandmarks = (coachState as { volumeLandmarkOverrides?: Record<string, VolumeLandmark | undefined> })?.volumeLandmarkOverrides?.[volumeMuscleKey]
    const landmarks = overrideLandmarks ?? baseLandmarks

    if (landmarks) {
      const nowMs = new Date().getTime()
      const sevenDaysAgoMs = nowMs - 7 * 86_400_000
      for (const session of history ?? []) {
        const sessionTime = new Date(session.completedAt ?? (session as { completed_at?: string }).completed_at ?? '').getTime()
        if (sessionTime < sevenDaysAgoMs) continue
        for (const loggedExercise of session.exercises ?? []) {
          const emk = normalizeMuscleGroup(`${loggedExercise.muscleGroup ?? (loggedExercise as { muscle_group?: string }).muscle_group ?? ''} ${loggedExercise.exerciseName ?? (loggedExercise as { name?: string }).name ?? ''}`)
          if (emk === volumeMuscleKey) {
            muscleGroupSetsLast7Days += (loggedExercise.sets ?? []).filter((s) => s?.completed !== false && Number(s?.reps) > 0).length
          }
        }
      }
      const volumeStatus = classifyVolumeStatus(muscleGroupSetsLast7Days, landmarks)
      if (volumeStatus === 'at_mrv' || volumeStatus === 'above_mrv') {
        setsCount = Math.min(setsCount, 2)
      } else if (volumeStatus === 'above_mav') {
        setsCount = Math.min(setsCount, 3)
      }
    }
    const volumeRec = landmarks ? getVolumeRecommendation(volumeMuscleKey, muscleGroupSetsLast7Days, phase) : null
    let volumeNote = volumeRec && volumeRec.priority >= 3 ? `Объём на ${volumeMuscleKey} высокий — снижаем подходы. ` : ''

    // Issue #192: у упражнений с весом тела рычаг прогрессии — диапазон
    // повторов, а не вес: harderWeight(0, 0) вернёт тот же ноль, и совет
    // повысить нагрузку упирался в пустоту. Новый диапазон пишется в
    // program_exercises (applyPlanAndLog), откуда генератор плана его и читает
    // (enrichExerciseLibraryWithWorkoutDays) — цель доживает до следующей
    // сессии без отдельной колонки в БД.
    let repMin = Number(exercise.repMin ?? 0)
    let repMax = Number(exercise.repMax ?? 0)
    let repProgressNote = ''
    const weightless = isWeightlessProgression(targetWeight, Number(exercise.weightStep ?? exercise.weight_step ?? 0))
    // Issue #343: шаг веса непропорционален рабочему весу (например, +2.5 кг к
    // 10 кг — это +25%) — рост идёт по повторам, как у безвесовых, пока
    // диапазон не упрётся в потолок. Для assisted (гравитрон) «вес» —
    // противовес, а не рабочая нагрузка, порог не применяем.
    const direction = resolveWeightDirection({
      name: exercise.name,
      weightDirection: exercise.weightDirection ?? exercise.weight_direction ?? null,
    })
    const disproportionateStep = !weightless && direction !== 'assistance' && isDisproportionateStep(targetWeight, Number(exercise.weightStep ?? exercise.weight_step ?? 0))
    // Условие идемпотентно: сдвигаем диапазон только если прошлая сессия
    // дотянула до ТЕКУЩЕЙ верхней границы. После сдвига (15 → 16) та же
    // история её уже не достаёт, и повторный прогон плана не двигает цель
    // второй раз без новых данных.
    const topReps = Math.max(0, ...(recent?.sets ?? []).filter((set) => set.completed !== false).map((set) => Number(set.reps) || 0))
    if ((weightless || disproportionateStep) && !hadPain && recent?.progressionType === 'increase' && repMax > 0 && topReps >= repMax) {
      const timed = isTimedExerciseName(`${exercise.exerciseId ?? exercise.id ?? ''} ${exercise.name ?? ''}`)
      const unit = timed ? 'времени' : 'повторам'
      const next = nextRepRange({ repMin, repMax, timed })
      if (next.atCeiling) {
        // Issue #343: потолок диапазона. Для безвесовых зовём на вариант
        // посложнее; при непропорциональном шаге вес уже увеличен
        // calculateProgression (recent.nextRecommendedWeight → targetWeight),
        // диапазон не трогаем.
        if (weightless) {
          const harder = harderAlternative(exercise.alternatives, library)
          repProgressNote = harder
            ? `${exercise.name}: потолок по ${unit} — дальше растём не объёмом, а сложностью: ${harder.name}. `
            : `${exercise.name}: потолок по ${unit} — дальше нужен более сложный вариант движения. `
        }
      } else {
        repMin = next.repMin
        repMax = next.repMax
        repProgressNote = weightless
          ? `${exercise.name}: вес добавить некуда, растём по ${unit} — ${repMin}–${repMax}. `
          : `${exercise.name}: шаг +${Number(exercise.weightStep ?? exercise.weight_step ?? 0)} кг слишком большой для этого веса, растём по ${unit} — ${repMin}–${repMax}. `
      }
    }

    let deloadIntensityTarget: string | undefined
    if (mesocycleDeload) {
      const deload = applyDeloadReduction({
        name: exercise.name,
        weightDirection: direction,
        setsCount,
        targetWeight,
        repMin,
        repMax,
        weightStep: Number(exercise.weightStep ?? exercise.weight_step ?? 2.5),
      })
      setsCount = deload.setsCount
      targetWeight = deload.targetWeight
      repMin = deload.repMin
      repMax = deload.repMax
      deloadIntensityTarget = deload.intensityTarget
      if (!volumeNote.includes('Разгрузка')) {
        volumeNote = deload.deloadNote + ' ' + volumeNote
      }
    }

    const baseChange: CoachPlanChange = {
      programExerciseId: exercise.programExerciseId,
      targetWeight: roundWeight(targetWeight),
      setsCount,
      repMin,
      repMax,
      intensityTarget: deloadIntensityTarget,
      restSeconds: Number(exercise.restSeconds ?? 0),
      todayGoal: formatTodayGoal(targetWeight, setsCount, repMin),
      coachFocus: hadPain
        ? `${exercise.name}: была боль в истории — вес не повышаем, техника и амплитуда важнее.`
        : hardRecent
          ? `${exercise.name}: после тяжёлой прошлой работы держим качество, без отказа.`
          : `${volumeNote}${repProgressNote}${exercise.name}: ${recoveryNote}.`,
    }

    const replacement = findReplacementForFatigue(
      exercise as LibraryExercise,
      library as unknown as LibraryExercise[],
      usedExerciseIds,
      coachState as Parameters<typeof findReplacementForFatigue>[3],
    )
    if (!replacement) return baseChange

    usedExerciseIds.add(replacement.id)
    return {
      ...baseChange,
      exerciseId: replacement.id,
      exerciseName: replacement.name,
      targetWeight: roundWeight(replacement.targetWeight ?? 0),
      setsCount: replacement.setsCount ?? 0,
      repMin: replacement.repMin ?? 0,
      repMax: replacement.repMax ?? 0,
      restSeconds: replacement.restSeconds ?? 0,
      todayGoal: formatTodayGoal(replacement.targetWeight ?? 0, replacement.setsCount ?? 0, replacement.repMin ?? 0),
      coachFocus: `${replacement.name}: замена вместо ${exercise.name}, потому что ${labelForLower(exerciseMuscleKey(exercise))} ещё не восстановились. Держим умеренный объём и качество движения.`,
    }
  })

  const adaptiveNote = changes.some((change) => change.exerciseId)
    ? ' План скорректирован с учётом восстановления и доступной библиотеки упражнений.'
    : ''
  return {
    source: 'rules',
    summary: `Следующая реальная тренировка — ${nextWorkoutDay.name} · ${nextWorkoutDay.label}. ${recoveryNote}.${adaptiveNote}`,
    nextWorkoutDayId: nextWorkoutDay.id ?? null,
    changes,
    warnings: [],
    clamped: false,
  }
}

export function clampCoachPlanToNextWorkout({
  plan,
  nextWorkoutDay,
  exerciseLibrary = [],
}: ClampCoachPlanInput): SafeCoachPlan {
  const warnings = [...(Array.isArray(plan?.warnings) ? plan.warnings : [])]
  const allowedById = new Map((nextWorkoutDay?.exercises ?? []).map((exercise) => [exercise.programExerciseId, exercise]))
  const library = normalizeExerciseLibrary(exerciseLibrary)
  const changes: CoachPlanChange[] = []
  const librarySuggestions: LibrarySuggestion[] = []
  let clamped = false

  for (const rawChange of Array.isArray(plan?.changes) ? plan.changes : []) {
    const base = allowedById.get(rawChange?.programExerciseId)
    const replacement = rawChange?.exerciseId ? library.find((exercise) => exercise.id === rawChange.exerciseId) : null
    const unknownReplacement = !replacement && (
      !!rawChange?.exerciseId ||
      (!!rawChange?.exerciseName && !isLibraryName(rawChange.exerciseName, base ? [...library, base] : library))
    )
    if (unknownReplacement) {
      const suggestion = makeLibrarySuggestion('post_workout_plan', { ...rawChange, reason: rawChange?.coachFocus })
      if (suggestion) librarySuggestions.push(suggestion)
      warnings.push(`Замена ${suggestion?.exerciseName ?? suggestion?.exerciseId ?? ''} не найдено в библиотеке — оставлено текущее упражнение.`)
      clamped = true
    }
    if (!base) {
      warnings.push(`Изменение ${rawChange?.programExerciseId ?? 'без id'} отклонено: упражнение не из следующей тренировки.`)
      continue
    }
    // Issue #114: clamped-значения выводим заранее, чтобы вывести из них же
    // todayGoal. Раньше строка цели бралась как есть из ответа LLM — отдельной
    // сырой строкой, которая не гарантированно совпадала со склампленным весом
    // (например, LLM прислал targetWeight 999 → после клампа 54.5, а todayGoal
    // оставался «999×8»). Теперь цель детерминированно выводится из факта.
    const clampedTargetWeight = clampNumber(
      Number(rawChange?.targetWeight),
      Math.max(0, Number(base.targetWeight ?? 0) - Number(base.weightStep ?? 0) * 2),
      Number(base.targetWeight ?? 0) + Number(base.weightStep ?? 0) * 2,
      Number(base.targetWeight ?? 0),
    )
    const clampedSetsCount = Math.round(clampNumber(Number(rawChange?.setsCount), 1, 4, Number(base.setsCount ?? 0)))
    // Issue #192: границы диапазона зависят от единицы измерения. Жёсткие 6–15
    // срезали и выросшую цель по отжиманиям (16 → 15, прогрессия откатывалась
    // на следующем же плане), и планку, у которой это вообще секунды.
    const timed = isTimedExerciseName(`${base.exerciseId ?? base.id ?? ''} ${base.name ?? ''}`)
    // Пол не поднимает цель выше того, что уже стоит в программе: у «дед бага»
    // в справочнике 8–12, и жёсткие 15 секунд раздували бы его при любом ответе
    // LLM — кламп обязан ограничивать, а не назначать.
    const repFloor = timed ? Math.min(15, Number(base.repMin) || 15) : 6
    const repCeiling = timed
      ? TIMED_SECONDS_CEILING
      : isWeightlessProgression(Number(base.targetWeight ?? 0), Number(base.weightStep ?? 0))
        ? BODYWEIGHT_REP_CEILING
        : 15
    const clampedRepMin = Math.round(clampNumber(Number(rawChange?.repMin), repFloor, repCeiling, Number(base.repMin ?? 0)))
    const clampedRepMax = Math.round(clampNumber(Number(rawChange?.repMax), repFloor, repCeiling, Number(base.repMax ?? 0)))
    const clampedRestSeconds = Math.round(clampNumber(Number(rawChange?.restSeconds), 45, 240, Number(base.restSeconds ?? 0)))
    clamped =
      clamped ||
      wasFieldClamped(Number(rawChange?.targetWeight), clampedTargetWeight) ||
      wasFieldClamped(Number(rawChange?.setsCount), clampedSetsCount) ||
      wasFieldClamped(Number(rawChange?.repMin), clampedRepMin) ||
      wasFieldClamped(Number(rawChange?.repMax), clampedRepMax) ||
      wasFieldClamped(Number(rawChange?.restSeconds), clampedRestSeconds)
    const change: CoachPlanChange = {
      programExerciseId: base.programExerciseId,
      targetWeight: clampedTargetWeight,
      setsCount: clampedSetsCount,
      repMin: clampedRepMin,
      repMax: clampedRepMax,
      restSeconds: clampedRestSeconds,
      todayGoal: formatTodayGoal(clampedTargetWeight, clampedSetsCount, clampedRepMin).slice(0, 140),
      coachFocus: String((!unknownReplacement && rawChange?.coachFocus) || `${base.name}: держим технику и не работаем в отказ.`).slice(0, 500),
    }
    if (replacement) {
      change.exerciseId = replacement.id
      change.exerciseName = replacement.name
    }
    changes.push(change)
  }

  for (const change of changes) {
    if (change.repMax < change.repMin) {
      change.repMax = change.repMin
      clamped = true
    }
  }

  return {
    source: plan?.source === 'llm' ? 'llm' : 'rules',
    summary: librarySuggestions.length
      ? 'Замена вне справочника отклонена. Остальные допустимые изменения сохранены.'
      : String(plan?.summary || `Следующая тренировка — ${nextWorkoutDay?.name ?? 'не определена'}.`).slice(0, 800),
    nextWorkoutDayId: nextWorkoutDay?.id ?? plan?.nextWorkoutDayId ?? null,
    changes,
    warnings,
    ...(librarySuggestions.length ? { librarySuggestions } : {}),
    clamped,
  }
}

export function chooseNextWorkoutDay({ workoutDays, completedWorkout }: ChooseNextWorkoutDayInput): WorkoutDayInput | null {
  const activeDays = [...(workoutDays ?? [])].sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0))
  if (activeDays.length === 0) return null
  const completedId = String(completedWorkout?.workoutDayId ?? '')
  const completedIndex = activeDays.findIndex((day) => day.id === completedId || day.dayKey === completedId)
  if (completedIndex < 0) return activeDays[0]
  return activeDays[(completedIndex + 1) % activeDays.length]
}

export function buildCoachPrompt({
  profile,
  workoutDays: _workoutDays,
  completedWorkout,
  history,
  nextWorkoutDay,
  coachState,
  exerciseLibrary = [],
  analysisResult = null,
}: BuildCoachPromptInput): string {
  // Issue #107: include structured analysis flags in the prompt so LLM can
  // reason about plateaus, overtraining, and muscle imbalance.
  const analysisText = analysisResult
    ? `\n\nАнализ прогресса:\n${analysisResult.summary ?? ''}\n\nФлаги по упражнениям:\n${JSON.stringify(analysisResult.exerciseFlags ?? [])}\n\nГлобальные флаги:\n${JSON.stringify(analysisResult.globalFlags ?? {})}\n\nУчитывай эти флаги: при плато (recommendation=swap_exercise) — замени упражнение; при trending_up (increase_weight) — повысь вес на 1 шаг; при trending_down (decrease_weight) — снизь вес; при overtraining=true — снизь объём; при recommendedDeload=true — сделай разгрузочную тренировку.`
    : ''
  return `${COACH_PERSONA}\n\nПроанализируй завершённую тренировку и скорректируй ТОЛЬКО следующую календарную тренировку.\n\nАнкета: ${JSON.stringify(profile)}\n\nCoach State пользователя: ${JSON.stringify(coachState ?? null)}\n\nЗавершённая тренировка: ${JSON.stringify(completedWorkout)}\n\nПоследняя история: ${JSON.stringify((history ?? []).slice(0, 6))}\n\nСледующая тренировка, которую можно менять: ${JSON.stringify(nextWorkoutDay)}\n\nДоступная библиотека упражнений для замен: ${JSON.stringify((exerciseLibrary ?? []).map((exercise) => ({ id: exercise.id, name: exercise.name, muscleGroup: exercise.muscleGroup, setsCount: exercise.setsCount, repMin: exercise.repMin, repMax: exercise.repMax, targetWeight: exercise.targetWeight, weightStep: exercise.weightStep, restSeconds: exercise.restSeconds })))}${analysisText}\n\nВерни строго JSON без markdown в формате: {"summary":"...","changes":[{"programExerciseId":"...","exerciseId":"optional-library-exercise-id","exerciseName":"optional","targetWeight":50,"setsCount":3,"repMin":8,"repMax":10,"restSeconds":120,"todayGoal":"...","coachFocus":"..."}],"warnings":["..."]}. Учитывай восстановление, усталость мышечных групп, фактическую частоту тренировок, подходы на пределе, боль и цель пользователя. Если мышцы следующей тренировки не восстановились, можешь заменить упражнение на упражнение из библиотеки для другой, более свежей группы мышц, указав точный exerciseId из списка; не выдумывай идентификаторы. Не повышай вес при боли или низком восстановлении. Не меняй programExerciseId вне следующей тренировки.`
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function normalizeExerciseLibrary(exerciseLibrary: ExerciseInput[]): NormalizedLibraryExercise[] {
  return (exerciseLibrary ?? []).map((exercise) => ({
    id: canonicalExerciseId(exercise) ?? '',
    name: String(exercise.name ?? ''),
    muscleGroup: exercise.muscleGroup ?? exercise.muscle_group ?? '',
    muscleKey: exerciseMuscleKey(exercise),
    setsCount: Number(exercise.setsCount ?? exercise.sets_count ?? 2),
    repMin: Number(exercise.repMin ?? exercise.rep_min ?? 10),
    repMax: Number(exercise.repMax ?? exercise.rep_max ?? 12),
    targetWeight: Number(exercise.targetWeight ?? exercise.target_weight ?? 0),
    weightStep: Number(exercise.weightStep ?? exercise.weight_step ?? 2.5),
    restSeconds: Number(exercise.restSeconds ?? exercise.rest_seconds ?? 90),
    targetMuscles: exercise.targetMuscles ?? exercise.target_muscles ?? [],
    movementPattern: exercise.movementPattern ?? exercise.movement_pattern ?? null,
    equipment: exercise.equipment ?? null,
    exerciseType: exercise.exerciseType ?? exercise.exercise_type ?? null,
    difficultyLevel: exercise.difficultyLevel ?? exercise.difficulty_level ?? null,
    weightDirection: exercise.weightDirection ?? exercise.weight_direction ?? null,
  })).filter((exercise) => exercise.id && exercise.name)
}

function exerciseMuscleKey(exercise: ExerciseInput): string {
  return normalizeExerciseMuscleGroup(exercise.muscleGroup ?? exercise.muscle_group ?? '', exercise.name ?? '')
}

function latestExerciseHistory(history: WorkoutHistoryEntry[], exerciseId: string | undefined): WorkoutHistoryEntry['exercises'][number] | null {
  return [...(history ?? [])]
    .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))
    .flatMap((workout) => workout.exercises ?? [])
    .find((exercise) => canonicalExerciseId(exercise) === canonicalExerciseId(exerciseId)) ?? null
}

export function daysUntilNextTrainingDay(
  trainingDays: string[],
  nextWorkoutDay: WorkoutDayInput,
  workoutDays: WorkoutDayInput[],
  now: Date,
): number | null {
  const activeDays = [...(workoutDays ?? [])].sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0))
  const dayIndex = activeDays.findIndex((day) => day.id === nextWorkoutDay?.id)
  const weekday = (trainingDays ?? [])[dayIndex]
  if (!weekday) return null
  const targetIndex = russianWeekdayOrder.findIndex((day) => day.toLowerCase() === String(weekday).toLowerCase())
  if (targetIndex < 0) return null
  const currentIndex = (now.getDay() + 6) % 7
  return (targetIndex - currentIndex + 7) % 7
}

function formatTodayGoal(weight: number, setsCount: number, reps: number): string {
  // Issue #192: без веса цель — это повторы, а не «0×15» (то же правило, что в
  // formatPlannedExerciseGoal на стороне плана).
  const goal = weight > 0 ? `${formatWeight(weight)}×${reps}` : String(reps)
  return Array.from({ length: setsCount }, () => goal).join('/')
}

/**
 * Issue #192: на потолке диапазона рост даёт не ещё один повтор, а более
 * сложный вариант движения. Берём первый вариант из справочника упражнения,
 * у которого есть рычаг веса — с ним прогрессия снова измерима.
 */
function harderAlternative(
  alternatives: ExerciseInput['alternatives'],
  library: NormalizedLibraryExercise[],
): NormalizedLibraryExercise | null {
  for (const alternative of alternatives ?? []) {
    const name = String(alternative?.name ?? '').trim().toLowerCase()
    if (!name) continue
    const match = library.find((item) => item.name.trim().toLowerCase() === name)
    if (match && !isWeightlessProgression(match.targetWeight, match.weightStep)) return match
  }
  return null
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

/** Issue #272: было ли поле зажато клампом (NaN/отсутствие значения клампом не считается). */
function wasFieldClamped(raw: number, clampedValue: number): boolean {
  return Number.isFinite(raw) && raw !== clampedValue
}
