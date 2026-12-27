import type { CoachState, WorkoutHistoryEntry } from '../shared/types.js'
import { canonicalExerciseId } from '../shared/exerciseIdentity.js'
import {
  normalizeArmSubMuscles,
  normalizeBackPullPattern,
  normalizeExerciseMuscleGroup,
  normalizeLegSubMuscles,
} from '../shared/muscleGroups.js'
import type { ExerciseAnalysisFlag } from './coachProgressAnalysis.js'
import { dateToDateOnly, startOfWeek } from './utils.js'
import {
  daysBetweenDates,
  emptyPreferences,
  emptyWeeklyContext,
  hasActivePainFlag,
  isBannedExercise,
  isCoachDecisionRestricted,
  isCoachMemoryRestricted,
  isHighFatigue,
  isMachineLike,
  isFreeWeightLike,
  isRecoveryRestricted,
  latestExerciseHistory,
  matchesExercisePreference,
  normalizeText,
} from './workoutExerciseEligibility.js'
import type {
  CoachDecisionForGenerator,
  CoachMemoryForGenerator,
  LibraryExerciseInput,
  NormalizedLibraryExercise,
  NormalizedPreferences,
  WeeklyContext,
} from './plannedWorkoutGenerator.js'

export interface ChooseBestExerciseParams {
  muscleKey: string
  library: NormalizedLibraryExercise[]
  coachState: CoachState | null
  coachMemory: CoachMemoryForGenerator | null
  coachDecision: CoachDecisionForGenerator | null
  history: WorkoutHistoryEntry[]
  usedExerciseIds: Set<string>
  // Issue #309: под-мышцы, уже занятые более ранним слотом в ЭТОМ дне —
  // дубль слота группы не должен вслепую повторять тот же под-ключ.
  usedSubMuscleKeys?: Set<string>
  lowReadiness: boolean
  preferences: NormalizedPreferences
  weeklyContext: WeeklyContext
  // Issue #106: skip plateau exercises when alternatives exist
  exerciseFlags?: ExerciseAnalysisFlag[]
}

export interface ReasonForExerciseParams {
  exercise: NormalizedLibraryExercise
  coachState: CoachState | null
  recent: CompletedExerciseHistoryEntry | null
  lowReadiness: boolean
  weeklyContext: WeeklyContext
  policy: string | null | undefined
}

export interface CompletedExerciseHistoryEntry {
  nextRecommendedWeight?: number
}

export function normalizeExerciseLibrary(exerciseLibrary: LibraryExerciseInput[]): NormalizedLibraryExercise[] {
  return (exerciseLibrary ?? []).map((exercise) => {
    const muscleKey = normalizeExerciseMuscleGroup(exercise.muscleGroup ?? exercise.muscle_group ?? '', exercise.name ?? '')
    return {
      id: canonicalExerciseId(exercise) ?? '',
      name: String(exercise.name ?? ''),
      muscleGroup: exercise.muscleGroup ?? exercise.muscle_group ?? '',
      muscleKey,
      setsCount: Number(exercise.setsCount ?? exercise.sets_count ?? 2),
      repMin: Number(exercise.repMin ?? exercise.rep_min ?? 8),
      repMax: Number(exercise.repMax ?? exercise.rep_max ?? 12),
      targetWeight: Number(exercise.targetWeight ?? exercise.target_weight ?? 0),
      weightStep: Number(exercise.weightStep ?? exercise.weight_step ?? 2.5),
      restSeconds: Number(exercise.restSeconds ?? exercise.rest_seconds ?? 90),
      weightDirection: (exercise.weightDirection ?? exercise.weight_direction ?? null) as string | null,
      // Issue #171: метаданные движения — вход для isAxialFreeWeight.
      equipment: (exercise.equipment ?? null) as string | null,
      exerciseType: (exercise.exerciseType ?? exercise.exercise_type ?? null) as string | null,
      movementPattern: (exercise.movementPattern ?? exercise.movement_pattern ?? null) as string | null,
      // Issue #293/#305: под-мышцы ног и рук — из target_muscles; паттерн тяги
      // спины — из названия (target_muscles там анатомия, не направление).
      subMuscleKeys: muscleKey === 'legs'
        ? normalizeLegSubMuscles(exercise.targetMuscles ?? exercise.target_muscles ?? null)
        : muscleKey === 'arms'
        ? normalizeArmSubMuscles(exercise.targetMuscles ?? exercise.target_muscles ?? null)
        : muscleKey === 'back'
        ? normalizeBackPullPattern(exercise.name ?? '')
        : [],
    }
  }).filter((exercise) => exercise.id && exercise.name)
}

export function chooseBestExerciseForMuscle({ muscleKey, library, coachState, coachMemory, coachDecision, history, usedExerciseIds, usedSubMuscleKeys = new Set(), lowReadiness, preferences, weeklyContext, exerciseFlags = [] }: ChooseBestExerciseParams): NormalizedLibraryExercise | null {
  if (isRecoveryRestricted(muscleKey, weeklyContext) || isCoachMemoryRestricted(muscleKey, coachMemory) || coachDecision?.avoidMuscleGroups?.includes(muscleKey)) return null
  // Issue #106: build a set of plateau exercise ids (recommendation =
  // swap_exercise) so we can skip them IF alternatives exist for this muscle
  const plateauIds = new Set(
    exerciseFlags
      .filter((f) => f.recommendation === 'swap_exercise')
      .map((f) => f.exerciseId),
  )
  const candidates = library
    .filter((exercise) => exercise.muscleKey === muscleKey)
    .filter((exercise) => !usedExerciseIds.has(exercise.id))
    .filter((exercise) => !isBannedExercise(exercise, preferences))
    .filter((exercise) => !isCoachDecisionRestricted(exercise, coachDecision))
    .filter((exercise) => lowReadiness ? !isHighFatigue(exercise.muscleKey, coachState) : true)
    .sort((a, b) => exerciseScore(b, coachState, history, lowReadiness, preferences, weeklyContext, coachMemory, coachDecision) - exerciseScore(a, coachState, history, lowReadiness, preferences, weeklyContext, coachMemory, coachDecision))
  // Issue #106: prefer non-plateau candidates; only fall back to a plateau
  // exercise if no alternative exists for this muscle group
  const nonPlateau = candidates.filter((c) => !plateauIds.has(c.id))
  // Issue #309: дубль слота группы (второе упражнение arms/back/legs в том же
  // дне) раньше не знал, какой под-ключ уже занят первым слотом — бицепс мог
  // повториться дублем arms, горизонтальная тяга — дублем back. Предпочитаем
  // кандидата со свежим (ещё не занятым в этом дне) под-ключом, но только как
  // прибавку поверх уже существующих приоритетов (плато остаётся сильнее): при
  // отсутствии кандидата со свежим под-ключом откатываемся к прежнему выбору.
  const hasFreshSubMuscle = (exercise: NormalizedLibraryExercise) =>
    exercise.subMuscleKeys.length === 0 || exercise.subMuscleKeys.some((key) => !usedSubMuscleKeys.has(key))
  // Issue #482: на границе фазы блока уходящие occupant'ы этой группы
  // (использовались в блоке, но не в текущей фазе) уступают слот — новый
  // кандидат предпочитается с другим регионом стимула (Fonseca et al. 2014:
  // смена полезна, когда меняет регион, а не название упражнения).
  const rotatedSubMuscleKeys = new Set<string>()
  const phaseStart = weeklyContext.phaseStartedOn
  if (phaseStart) {
    for (const occupant of library) {
      if (occupant.muscleKey !== muscleKey) continue
      const weeks = weeklyContext.blockUsageWeeks?.get(occupant.id)
      if (!weeks || weeks.size === 0) continue
      if ([...weeks].some((week) => week >= phaseStart)) continue
      for (const key of occupant.subMuscleKeys) rotatedSubMuscleKeys.add(key)
    }
  }
  const hasDifferentRegion = (exercise: NormalizedLibraryExercise) =>
    exercise.subMuscleKeys.length === 0 || !exercise.subMuscleKeys.some((key) => rotatedSubMuscleKeys.has(key))
  // Issue #528: при доказанном перекосе low/low сначала выбираем регион рук
  // среди безопасных кандидатов без плато и дубля под-ключа, затем упражнение.
  const freshNonPlateau = nonPlateau.filter(hasFreshSubMuscle)
  const preferredArmRegion = freshNonPlateau.filter((exercise) => armStalenessBonus(exercise, coachState, weeklyContext, coachMemory) > 0)
  return preferredArmRegion.find(hasDifferentRegion)
    ?? preferredArmRegion[0]
    ?? freshNonPlateau.find(hasDifferentRegion)
    ?? freshNonPlateau[0]
    ?? nonPlateau[0]
    ?? candidates.filter(hasFreshSubMuscle)[0]
    ?? candidates[0]
    ?? null
}

/**
 * Issue #482: признак якорного упражнения блока — preferred, слот в прогрессии
 * (progress_possible) или непрерывная история в текущем блоке (≥2 недели
 * использования). Якоря держат слот весь блок, второй эшелон ротируется на
 * границах фаз.
 */
export function isAnchorExercise(
  exercise: { id?: string; name?: string; exerciseId?: string; exerciseName?: string },
  coachState: CoachState | null,
  preferences: NormalizedPreferences,
  weeksInBlock: number,
): boolean {
  const id = String(exercise.id ?? exercise.exerciseId ?? '')
  const name = String(exercise.name ?? exercise.exerciseName ?? '')
  const isPreferred = preferences.preferredExerciseNames?.some((preference) => {
    const normalized = normalizeText(preference)
    return Boolean(normalized) && (normalizeText(id).includes(normalized) || normalizeText(name).includes(normalized))
  }) ?? false
  return isPreferred
    || coachState?.exercises?.[id]?.status === 'progress_possible'
    || weeksInBlock >= 2
}

/** Issue #482: ослабленный штраф повтора для слота, удерживаемого внутри блока. */
const REPEAT_PENALTY_IN_BLOCK = 6
/** Issue #482: бонус непрерывности якоря — перекрывает «свежесть» кандидата без сигналов. */
const ANCHOR_HOLD_BONUS = 12

// Issue #526: эвристика скоринга deload, а не ограничения нагрузки.
// Давно не работавший регион получает ограниченный бонус при дисбалансе давности.
const LEG_STALE_MIN_DAYS = 14
const LEG_STALE_MIN_GAP = 7
const LEG_STALE_BASE_BONUS = 24
const LEG_STALE_MAX_BONUS = 40

// Issue #528: более мягкая эвристика для рук; 5 vs 3 дня уже дисбаланс.
const ARM_STALE_MIN_DAYS = 5
const ARM_STALE_MIN_GAP = 2
const ARM_STALE_BASE_BONUS = 24
const ARM_STALE_MAX_BONUS = 40

function armStalenessBonus(
  exercise: NormalizedLibraryExercise,
  coachState: CoachState | null,
  weeklyContext: WeeklyContext,
  coachMemory: CoachMemoryForGenerator | null,
): number {
  if (exercise.muscleKey !== 'arms' || exercise.subMuscleKeys.length !== 1
    || (coachState?.muscleGroups?.arms?.fatigue ?? 'low') !== 'low'
    || weeklyContext.recentExerciseIds?.has(exercise.id)
    || hasActivePainFlag(exercise.id, coachState, coachMemory)) return 0
  const biceps = coachState?.subMuscleGroups?.biceps
  const triceps = coachState?.subMuscleGroups?.triceps
  if (biceps?.fatigue !== 'low' || triceps?.fatigue !== 'low') return 0
  const bicepsDays = biceps.lastTrainedDaysAgo
  const tricepsDays = triceps.lastTrainedDaysAgo
  if (typeof bicepsDays !== 'number' || typeof tricepsDays !== 'number'
    || !Number.isFinite(bicepsDays) || !Number.isFinite(tricepsDays)
    || bicepsDays < 0 || tricepsDays < 0) return 0
  const key = exercise.subMuscleKeys[0]
  if (key !== 'biceps' && key !== 'triceps') return 0
  const targetDays = key === 'biceps' ? bicepsDays : tricepsDays
  const gap = targetDays - (key === 'biceps' ? tricepsDays : bicepsDays)
  if (targetDays < ARM_STALE_MIN_DAYS || gap < ARM_STALE_MIN_GAP) return 0
  return Math.min(ARM_STALE_MAX_BONUS, ARM_STALE_BASE_BONUS + gap - ARM_STALE_MIN_GAP)
}

export function exerciseScore(
  exercise: NormalizedLibraryExercise,
  coachState: CoachState | null,
  history: WorkoutHistoryEntry[],
  lowReadiness: boolean,
  preferences: NormalizedPreferences = emptyPreferences(),
  weeklyContext: WeeklyContext = emptyWeeklyContext(),
  coachMemory: CoachMemoryForGenerator | null = null,
  coachDecision: CoachDecisionForGenerator | null = null,
): number {
  let score = 0
  if (isBannedExercise(exercise, preferences)) return -10000
  if (isCoachDecisionRestricted(exercise, coachDecision)) return -9800
  if (isCoachMemoryRestricted(exercise.muscleKey, coachMemory)) return -9500
  const fatigue = coachState?.muscleGroups?.[exercise.muscleKey as keyof typeof coachState.muscleGroups]?.fatigue ?? 'low'
  if (fatigue === 'low') score += 30
  if (fatigue === 'medium') score += lowReadiness ? 0 : 12
  if (fatigue === 'high') score -= 100
  // Issue #293: мягкий штраф по под-мышцам ног — сигнал внутри уже разрешённой
  // группы, а не блокировка (числа сознательно меньше хард-фильтра группы,
  // минус 100 при fatigue high). У кандидата с двумя утомлёнными под-мышцами
  // штраф суммируется, у свежего — ноль (фолбэк low, если поля нет).
  for (const subKey of exercise.subMuscleKeys) {
    const subFatigue = coachState?.subMuscleGroups?.[subKey as keyof typeof coachState.subMuscleGroups]?.fatigue ?? 'low'
    if (subFatigue === 'high') score -= 60
    else if (subFatigue === 'medium') score -= 20
  }
  // Issue #526: при разгрузке не отдавать единственный слот ног якорю,
  // если другой регион давно не получал фактической нагрузки.
  const legAges = weeklyContext.legSubMuscleLastTrainedDays
  if (coachState?.mesocycle?.isDeload === true && exercise.muscleKey === 'legs' && fatigue === 'low'
    && legAges?.size && exercise.subMuscleKeys.every((key) => (coachState?.subMuscleGroups?.[key]?.fatigue ?? 'low') === 'low')
    && !weeklyContext.recentExerciseIds?.has(exercise.id) && !hasActivePainFlag(exercise.id, coachState, coachMemory)) {
    const freshestDays = Math.min(...legAges.values())
    const oldestTargetDays = Math.max(...exercise.subMuscleKeys.map((key) => legAges.get(key) ?? -Infinity))
    const gap = oldestTargetDays - freshestDays
    if (Number.isFinite(oldestTargetDays) && Number.isFinite(freshestDays)
      && oldestTargetDays >= LEG_STALE_MIN_DAYS && freshestDays < LEG_STALE_MIN_DAYS && gap >= LEG_STALE_MIN_GAP) {
      score += Math.min(LEG_STALE_MAX_BONUS, LEG_STALE_BASE_BONUS + gap - LEG_STALE_MIN_GAP)
    }
  }
  score += armStalenessBonus(exercise, coachState, weeklyContext, coachMemory)
  if (latestExerciseHistory(history, exercise.id)) score += 8
  if (coachState?.exercises?.[exercise.id]?.status === 'progress_possible') score += 8
  if (coachState?.exercises?.[exercise.id]?.status === 'pain') score -= 80
  // Issue #223: тот же фиксированный список жил и в скоринге — он тянул руки и
  // плечи обратно в разгрузочный день через филлеры, даже когда паттерн уже
  // выбрал свежие группы. Слот получает не «лёгкая группа из списка», а та,
  // которую давно не трогали.
  if (lowReadiness && (weeklyContext.recentMuscleCounts?.get(exercise.muscleKey) ?? 0) > 0) score -= 12
  if (!lowReadiness && ['legs', 'back', 'chest'].includes(exercise.muscleKey)) score += 5
  if (preferences.focusMuscleKeys?.includes(exercise.muscleKey)) score += 14
  if (coachDecision?.priorityMuscleGroups?.includes(exercise.muscleKey)) score += 18
  if (coachDecision?.exercisePolicies?.[exercise.id] === 'progress_possible') score += 8
  if (coachDecision?.exercisePolicies?.[exercise.id] === 'consolidate') score += 4
  const isPreferredExercise = preferences.preferredExerciseNames?.some((name) => matchesExercisePreference(exercise, name)) ?? false
  if (isPreferredExercise) score += 20
  if (preferences.exerciseStyle === 'machines' && isMachineLike(exercise)) score += 10
  if (preferences.exerciseStyle === 'free_weights' && isFreeWeightLike(exercise)) score += 10
  if (preferences.exerciseStyle === 'bodyweight' && exercise.targetWeight === 0) score += 12
  if (isRecoveryRestricted(exercise.muscleKey, weeklyContext)) score -= 9000
  // Issue #482: ось периодизации в скоринге. Раньше штрафы повтора работали
  // одинаково во всех фазах блока, поэтому состав дня менялся каждую неделю и
  // непрерывность прогрессии терялась ровно там, где ротация самая частая
  // (перевыбранный слот стартовал с дефолта справочника, #263). Теперь:
  //  - якорь (preferred / progress_possible / ≥2 недели использования в блоке)
  //    держит слот весь блок — бонус непрерывности и ослабленный штраф;
  //  - второй эшелон удерживается внутри фазы блока (использовался в текущей
  //    фазе) и ротируется на её границе (использовался только в предыдущей —
  //    полный штраф −34);
  //  - «свежий повтор» ≤3 дней (−120) не ослабляется никому: соседние дни
  //    должны различаться.
  //  Без блочного контекста (idle, нет цикла) — прежнее поведение.
  const blockWeeks = weeklyContext.blockUsageWeeks?.get(exercise.id)
  const weeksInBlock = blockWeeks?.size ?? 0
  const usedInCurrentPhase = weeksInBlock > 0 && weeklyContext.phaseStartedOn != null
    && [...(blockWeeks ?? [])].some((week) => week >= weeklyContext.phaseStartedOn!)
  const isAnchor = isAnchorExercise(exercise, coachState, preferences, weeksInBlock)
  if (isAnchor && weeksInBlock > 0) score += ANCHOR_HOLD_BONUS
  if (weeklyContext.recentExerciseIds?.has(exercise.id)) score -= 120
  // Issue #239: предпочтение перевешивает обычную ротацию (previousExerciseIds —
  // окно до 7 дней, 6 дней это нормальный перерыв между тренировками группы),
  // но не «свежий повтор» (recentExerciseIds, ≤3 дня): тренировался позавчера —
  // предпочтение проигрывает альтернативе.
  if (weeklyContext.previousExerciseIds?.has(exercise.id)) {
    const repeatPenalty = isPreferredExercise ? 10 : 34
    const holdsSlotInBlock = weeksInBlock > 0 && (isAnchor || usedInCurrentPhase)
    score -= holdsSlotInBlock ? Math.min(repeatPenalty, REPEAT_PENALTY_IN_BLOCK) : repeatPenalty
  }
  const previousMuscleCount = weeklyContext.previousMuscleCounts?.get(exercise.muscleKey) ?? 0
  if (previousMuscleCount > 1 && !preferences.focusMuscleKeys?.includes(exercise.muscleKey)) score -= 6
  const recentMuscleCount = weeklyContext.recentMuscleCounts?.get(exercise.muscleKey) ?? 0
  if (recentMuscleCount > 1 && !preferences.focusMuscleKeys?.includes(exercise.muscleKey)) score -= 18
  // Issue #166: сессия тратит остаток недельной цели — группа с недобором идёт
  // вперёд, выбравшая свою цель уступает место.
  const remainingWeeklySets = weeklyContext.weeklyVolume?.[exercise.muscleKey]?.remainingSets
  if (Number.isFinite(remainingWeeklySets)) {
    if (remainingWeeklySets >= 3) score += 18
    else if (remainingWeeklySets > 0) score += 8
    else score -= 25
  }
  if (exercise.targetWeight > 0) score += 1
  return score
}

/**
 * Issue #482: карта «канонический id → ISO-недели использования внутри
 * текущего блока». Неделя — понедельник её ISO-ключа; учитывается только
 * выполненная история после cycleStartedOn. Якорь блока — упражнение с ≥2
 * неделями использования; occupant текущей фазы — использовавшийся в фазе,
 * начавшейся не раньше phaseStartedOn.
 */
export function buildBlockUsageWeeks(history: WorkoutHistoryEntry[], cycleStartedOn: string | null): Map<string, Set<string>> {
  const usage = new Map<string, Set<string>>()
  if (!cycleStartedOn) return usage
  for (const workout of history ?? []) {
    const completedOn = String(workout?.completedAt ?? '').slice(0, 10)
    if (!completedOn || completedOn < cycleStartedOn) continue
    const weekKey = dateToDateOnly(startOfWeek(new Date(workout.completedAt as string)))
    for (const exercise of workout.exercises ?? []) {
      const id = canonicalExerciseId(exercise)
      if (!id) continue
      if (!usage.has(id)) usage.set(id, new Set())
      usage.get(id)!.add(weekKey)
    }
  }
  return usage
}

/** Issue #526: известная давность фактической нагрузки под-мышц ног на дату плана. */
export function buildLegSubMuscleLastTrainedDays(
  history: WorkoutHistoryEntry[],
  normalizedLibrary: NormalizedLibraryExercise[],
  scheduledDate: string,
): Map<string, number> {
  const keysById = new Map(normalizedLibrary.filter((e) => e.muscleKey === 'legs').map((e) => [e.id, e.subMuscleKeys]))
  const ages = new Map<string, number>()
  for (const workout of history ?? []) {
    const age = daysBetweenDates(workout?.completedAt, scheduledDate)
    if (!Number.isFinite(age) || age <= 0) continue
    for (const exercise of workout.exercises ?? []) {
      const keys = keysById.get(canonicalExerciseId(exercise) ?? '')
      if (!keys?.length || !exercise.sets?.some((set) => set?.completed !== false && set?.isWarmup !== true && Number(set?.reps) > 0)) continue
      for (const key of keys) ages.set(key, Math.min(ages.get(key) ?? age, age))
    }
  }
  return ages
}

export function reasonForExercise({ exercise, coachState, recent, lowReadiness, weeklyContext = emptyWeeklyContext(), policy = null }: ReasonForExerciseParams): string {
  const fatigue = coachState?.muscleGroups?.[exercise.muscleKey as keyof typeof coachState.muscleGroups]?.fatigue ?? 'unknown'
  const historyText = recent ? 'учтён последний рабочий вес' : 'стартовый вес взят из библиотеки'
  const loadText = lowReadiness ? 'нагрузка снижена из-за восстановления' : 'группа мышц доступна для работы'
  const diversityText = weeklyContext.previousExerciseIds?.size && !weeklyContext.previousExerciseIds.has(exercise.id)
    ? 'учтено разнообразие недели'
    : null
  const policyText = policy === 'consolidate' ? 'решение тренера: закрепить текущий вес' : null
  // Issue #166: расхождение недельной цели и факта видно прямо в плане.
  const weekly = weeklyContext.weeklyVolume?.[exercise.muscleKey]
  const volumeText = weekly ? `недельный объём ${weekly.actualSets}/${weekly.targetSets} подходов` : null
  return `${loadText}; ${exercise.muscleGroup}: усталость ${fatigue}; ${historyText}${diversityText ? `; ${diversityText}` : ''}${volumeText ? `; ${volumeText}` : ''}${policyText ? `; ${policyText}` : ''}.`
}
