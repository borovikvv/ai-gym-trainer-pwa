import { historyAtCompletion } from './sessionHistory.js'
// Issue #67 (#36 decomposition): all `any` replaced with concrete types.
import type { CoachState, WorkoutHistoryEntry } from '../../shared/types.js'
import { nonFatal, type DbClient } from '../dbClient.js'
import type { SafeCoachPlan, CoachPlanChange } from '../coachPlanner.js'
import { COACH_PERSONA, buildCoachPrompt, buildSafeCoachPlan, clampCoachPlanToNextWorkout, chooseNextWorkoutDay, daysUntilNextTrainingDay } from '../coachPlanner.js'
import { computeCoachState } from '../coachState.js'
import { buildCoachDecisionLogEntry, storeCoachDecisionLog } from '../coachDecisionLog.js'
import { loadExerciseLibrary, loadRecentHistory, loadUserProfile, loadUserWorkoutDays } from './programService.js'
// Issue #107: LLM prompt includes analysis flags so it can reason about plateaus/overtraining
import { analyzeProgress } from '../coachProgressAnalysis.js'
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile } from '../../src/domain/estimatedOneRepMax.js'
import type { ProgressAnalysis } from '../coachProgressAnalysis.js'
import { requestLlmJsonDetailed } from '../lib/llmClient.js'
import { logLlmOutcome } from '../activityLog.js'
import { recordExerciseLibrarySuggestions } from './librarySuggestions.js'
import { loadLongTermMemoryBlock } from '../coachLongTermMemory.js'

interface CompletedEntry {
  userId: string
  id: string
  completedAt?: string
  workoutDayId?: string
  debrief?: { qualityScore?: number } | null
  exercises?: WorkoutHistoryEntry['exercises']
}

interface ProfileForPlanning {
  userId?: string
  age?: number | null
  goal?: string
  level?: string
  workoutsPerWeek?: number
  trainingDays?: string[]
  weightKg?: number | null
}

interface WorkoutDayRef {
  id?: string
  name?: string
  label?: string
  exercises?: Array<{ programExerciseId?: string; name?: string }>
}

interface RequestLlmCoachPlanParams {
  profile: ProfileForPlanning
  workoutDays: WorkoutDayRef[]
  completedWorkout: CompletedEntry
  history: WorkoutHistoryEntry[]
  nextWorkoutDay: WorkoutDayRef | null
  coachState: CoachState | null
  exerciseLibrary: unknown[]
  // Issue #107: structured analysis flags so LLM can reason about plateaus
  analysisResult?: ProgressAnalysis | null
  // Фаза 2: блок долгосрочной памяти
  longTermMemory?: string
}

interface LlmPlan extends Partial<SafeCoachPlan> {
  source?: string
  nextWorkoutDayId?: string
}

// Issue #95 → #408 → #412: cap the LLM call so a slow provider falls back to
// rules instead of hanging. Since #408 planning runs after the response,
// outside the save transaction, so the cap only bounds the wait; 12s covers
// the observed max of 7.6s (see #412).
const LLM_TIMEOUT_MS = 12000

export async function planAndApplyNextWorkout(client: DbClient, completedEntry: CompletedEntry): Promise<SafeCoachPlan | null> {
  const [profile, workoutDays, recent, exerciseLibrary] = await Promise.all([
    loadUserProfile(client, completedEntry.userId),
    loadUserWorkoutDays(client, completedEntry.userId),
    loadRecentHistory(client, completedEntry.userId, completedEntry.completedAt),
    loadExerciseLibrary(client),
  ]) as unknown as [ProfileForPlanning, WorkoutDayRef[], WorkoutHistoryEntry[], unknown[]]
  const history = historyAtCompletion(completedEntry as WorkoutHistoryEntry, recent)
  const nextWorkoutDay = chooseNextWorkoutDay({ workoutDays, completedWorkout: completedEntry })
  if (!nextWorkoutDay) return null
  // Issue #137: coachState для правки СЛЕДУЮЩЕЙ тренировки считаем на её дату,
  // а не на момент завершения текущей. Иначе только что отработанная группа
  // всегда выглядит как «тренирована 0 дней назад», и планировщик занижает
  // нагрузку на сессию, до которой ещё 2-3 дня восстановления.
  // buildSafeCoachPlan ниже остаётся на completedAt — ему now нужен как точка
  // отсчёта, чтобы посчитать те же daysUntilNext.
  const completedAt = new Date(completedEntry.completedAt ?? Date.now())
  const daysUntilNext = daysUntilNextTrainingDay(
    profile?.trainingDays ?? [],
    nextWorkoutDay as unknown as Parameters<typeof daysUntilNextTrainingDay>[1],
    workoutDays as unknown as Parameters<typeof daysUntilNextTrainingDay>[2],
    completedAt,
  ) ?? 0
  const coachState = computeCoachState({
    profile,
    workoutDays: workoutDays as unknown as Parameters<typeof computeCoachState>[0]['workoutDays'],
    history,
    now: new Date(completedAt.getTime() + daysUntilNext * 86_400_000),
    exerciseLibrary: exerciseLibrary as unknown as Parameters<typeof computeCoachState>[0]['exerciseLibrary'],
  })

  const rulesPlan = buildSafeCoachPlan({
    profile,
    workoutDays: workoutDays as unknown as Parameters<typeof buildSafeCoachPlan>[0]['workoutDays'],
    completedWorkout: completedEntry,
    history,
    now: new Date(completedEntry.completedAt ?? Date.now()),
    coachState,
    exerciseLibrary: exerciseLibrary as unknown as NonNullable<Parameters<typeof buildSafeCoachPlan>[0]>["exerciseLibrary"],
  })

  // Issue #107: run progress analysis so LLM can reason about plateaus,
  // overtraining, and muscle imbalance when planning the next workout.
  let analysisResult: ProgressAnalysis | null = null
  try {
    // Issue #173: bodyWeightKg для e1RM упражнений с помощью (гравитрон).
    const e1rmHistories = buildAllExerciseE1RMHistories(history, e1rmOptionsForProfile(profile))
    analysisResult = await analyzeProgress({
      userId: completedEntry.userId,
      history,
      e1rmHistories: e1rmHistories.map((h) => ({
        exerciseId: h.exerciseId,
        exerciseName: h.exerciseName,
        muscleGroup: h.muscleGroup,
        currentBest: h.currentBest,
        trendDirection: h.trend.direction,
        slopePerWeek: h.trend.slopePerWeek,
        dataPointCount: h.trend.dataPointCount,
      })),
      coachState,
      coachMemory: null,
      now: new Date(completedEntry.completedAt ?? Date.now()),
    })
  } catch (err) {
    console.warn('analyzeProgress in planAndApplyNextWorkout (non-fatal):', err instanceof Error ? err.message : err)
  }

  // Фаза 2: долгосрочная память (травмы, реакции, цели) — в промпт планировщика.
  // Через nonFatal: планирование идёт внутри транзакции сохранения тренировки,
  // и проглоченная внутри ошибка чтения убила бы её целиком (см. dbClient).
  const longTermMemory = await nonFatal(client, 'longTermMemory', () => loadLongTermMemoryBlock(client, completedEntry.userId), '')

  const llmPlan = await requestLlmCoachPlan({ profile, workoutDays, completedWorkout: completedEntry, history: history.slice(1), nextWorkoutDay, coachState, exerciseLibrary, analysisResult, longTermMemory })

  // Issue #107: LLM is primary, rules are guardrails.
  // If LLM gave a plan, use it (after clamping). Rules only fill in
  // exerciseId when LLM didn't suggest a specific replacement — they do
  // NOT replace LLM decisions wholesale.
  if (llmPlan) {
    const safePlan = clampCoachPlanToNextWorkout({ plan: llmPlan, nextWorkoutDay, exerciseLibrary: exerciseLibrary as unknown as NonNullable<Parameters<typeof clampCoachPlanToNextWorkout>[0]>["exerciseLibrary"] })
    await recordExerciseLibrarySuggestions(client, completedEntry.userId, safePlan.librarySuggestions ?? [], completedEntry.id)
    // If LLM produced at least one valid change after clamping, use it.
    // Only fall back to rules if ALL changes were rejected by the clamp.
    if (safePlan.changes.length > 0) {
      // Fill in exerciseId from rules for changes where LLM didn't specify one
      // (safety: ensure the exercise is valid even if LLM left it blank)
      const rulesReplacements = new Map(rulesPlan.changes.filter((change) => change.exerciseId).map((change) => [change.programExerciseId, change]))
      safePlan.changes = safePlan.changes.map((change) => {
        const safeReplacement: CoachPlanChange | undefined = rulesReplacements.get(change.programExerciseId)
        if (!safeReplacement || change.exerciseId) return change
        return { ...change, ...safeReplacement, coachFocus: `${safeReplacement.coachFocus} ${change.coachFocus ?? ''}`.slice(0, 500) }
      })
      logLlmOutcome('coachPlanningService', 'ok', null)
      return applyPlanAndLog(client, completedEntry, safePlan, nextWorkoutDay, coachState)
    }
    // LLM plan was fully rejected by clamp → fall through to rules
    logLlmOutcome('coachPlanningService', 'fallback', 'rejected_by_clamp')
  }

  // Fallback: no LLM (no API key, timeout, or all changes rejected)
  return applyPlanAndLog(client, completedEntry, rulesPlan, nextWorkoutDay, coachState)
}

// Issue #107: extracted helper — applies a plan to the DB and logs it.
// Used by both LLM-primary path and rules-fallback path.
async function applyPlanAndLog(
  client: DbClient,
  completedEntry: CompletedEntry,
  safePlan: SafeCoachPlan,
  nextWorkoutDay: WorkoutDayRef,
  coachState: CoachState | null,
): Promise<SafeCoachPlan> {
  for (const change of safePlan.changes) {
    await client.query(
      `update public.program_exercises
       set exercise_id = coalesce($9, exercise_id),
           target_weight = $2,
           sets_count = $3,
           rep_min = $4,
           rep_max = $5,
           rest_seconds = $6,
           today_goal = $7,
           coach_focus = $8
       where id = $1`,
      [
        change.programExerciseId,
        change.targetWeight,
        change.setsCount,
        change.repMin,
        change.repMax,
        change.restSeconds,
        change.todayGoal,
        change.coachFocus,
        change.exerciseId ?? null,
      ],
    )
  }

  await client.query(
    `insert into public.recommendations (user_id, session_id, recommendation_type, title, body, source)
     values ($1,$2,'post_workout_plan','Следующая тренировка перестроена',$3,$4)`,
    [completedEntry.userId, completedEntry.id, formatCoachPlanRecommendation(safePlan, nextWorkoutDay), safePlan.source],
  )
  const logEntry = buildCoachDecisionLogEntry({
    userId: completedEntry.userId,
    sessionId: completedEntry.id,
    decisionType: 'post_workout_plan',
    source: safePlan.source,
    inputs: { coachState },
    decision: safePlan,
  })
  await storeCoachDecisionLog(client, logEntry)
  return safePlan
}

async function requestLlmCoachPlan({ profile, workoutDays, completedWorkout, history, nextWorkoutDay, coachState, exerciseLibrary, analysisResult = null, longTermMemory = '' }: RequestLlmCoachPlanParams): Promise<LlmPlan | null> {
  const basePrompt = buildCoachPrompt({ profile, workoutDays: workoutDays as unknown as NonNullable<Parameters<typeof buildCoachPrompt>[0]>["workoutDays"], completedWorkout, history, nextWorkoutDay, coachState, exerciseLibrary: exerciseLibrary as unknown as NonNullable<Parameters<typeof buildCoachPrompt>[0]>["exerciseLibrary"], analysisResult })
  const prompt = longTermMemory ? `${longTermMemory}\n\n${basePrompt}` : basePrompt
  const { data: parsed, reason } = await requestLlmJsonDetailed<Partial<LlmPlan>>({
    tier: 'mid',
    caller: 'coachPlanningService',
    timeoutMs: LLM_TIMEOUT_MS,
    temperature: 0.2,
    system: `${COACH_PERSONA} Возвращай только валидный JSON.`,
    prompt,
  })
  if (!parsed) {
    logLlmOutcome('coachPlanningService', 'fallback', reason)
    return null
  }
  return { ...parsed, source: 'llm', nextWorkoutDayId: nextWorkoutDay?.id }
}

// Issue #299: the deterministic cascade regenerator (regeneratePlannedWorkout)
// picks the next workout's composition by its own scoring, so the itemized
// changes of this plan would not match what actually lands in the calendar.
// We no longer publish exercise/weight composition in the recommendation text —
// only a fixed anchor naming the next program day and explicitly excluding the
// just-finished workout from the addressed target.
function formatCoachPlanRecommendation(plan: SafeCoachPlan, nextWorkoutDay: WorkoutDayRef): string {
  const dayName = nextWorkoutDay?.name ?? nextWorkoutDay?.label ?? 'не определена'
  const anchor = `Корректировка относится к следующей тренировке по программе «${dayName}», не к той, что вы только что выполнили. Точный состав и веса — в календаре: ротация упражнений и недельный объём пересчитают их при сборке.`
  const warnings = (plan.warnings ?? []).length ? `\n\nОграничения: ${(plan.warnings ?? []).join('; ')}` : ''
  return `${anchor}\n\n${plan.summary}${warnings}`
}
