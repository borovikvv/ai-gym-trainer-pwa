// Issue #65 (#36 decomposition): all `any` replaced with concrete types.
import type { CoachState, ExerciseRef } from '../shared/types.js'
import { getUserTrainingPolicy, type UserTrainingPolicy } from './userTrainingPolicies.js'
import { requestLlmJsonDetailed } from './lib/llmClient.js'
import { logLlmOutcome } from './activityLog.js'
import type { LibrarySuggestion } from '../shared/librarySuggestions.js'
import { isLibraryName, makeLibrarySuggestion } from './services/librarySuggestions.js'

const ALLOWED_LIVE_ACTIONS = new Set([
  'hold_strategy',
  'reduce_remaining_volume',
  'replace_next_exercise',
  'add_accessory',
  'finish_workout_early',
])

// ---------------------------------------------------------------------------
// Input / output interfaces
// ---------------------------------------------------------------------------

interface SetInput {
  weight?: number
  reps?: number
  rpe?: number
  completed?: boolean
}

interface SessionContext {
  availableMinutes?: number
  nextExercise?: ExerciseRef | null
  workoutExercises?: ExerciseRef[]
  exerciseLibrary?: ExerciseRef[]
}

interface RequestLlmLiveStrategyArgs {
  userId: string
  exercise: ExerciseRef
  completedSets: SetInput[]
  coachState: CoachState | Partial<CoachState>
  session: SessionContext
  rulesDecision: LiveStrategyDecision
}

interface BuildLiveStrategyDecisionInput {
  userId: string
  /** Issue #171: возраст из профиля — по нему выводится политика (без него
   *  политика собиралась из одного userId и возраст в неё не попадал). */
  age?: number | null
  exercise: ExerciseRef
  completedSets?: SetInput[]
  coachState?: CoachState | Partial<CoachState>
  session?: SessionContext
  exerciseLibrary?: ExerciseRef[]
  requestLlm?: ((args: RequestLlmLiveStrategyArgs) => Promise<LiveStrategyDecision | null>) | null
}

interface LiveStrategyAction {
  type: string
  reason: string
  exerciseId?: string
  exerciseName?: string
  programExerciseId?: string
}

interface LiveStrategyConstraints {
  maxRpe: number
  allowFailure: boolean
  maxAdditionalExercises: number
}

interface LiveStrategyDecision {
  source: 'llm' | 'rules'
  decisionType: 'live_strategy'
  summary: string
  actions: LiveStrategyAction[]
  constraints: LiveStrategyConstraints
  warnings: string[]
  librarySuggestions?: LibrarySuggestion[]
  /** Issue #272: фиксируем факт клампа — правила молча правят LLM или нет. */
  clamped: boolean
}

interface ClampLiveStrategyInput {
  userId: string
  age?: number | null
  exerciseLibrary?: ExerciseRef[]
}

interface RawLlmDecision {
  source?: string
  summary?: string
  actions?: Array<{ type?: string; reason?: string; exerciseId?: string; exerciseName?: string; programExerciseId?: string }>
  constraints?: { maxRpe?: number; allowFailure?: boolean; maxAdditionalExercises?: number }
  warnings?: unknown[]
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function buildLiveStrategyDecision({
  userId,
  age = null,
  exercise,
  completedSets = [],
  coachState = {},
  session = {},
  exerciseLibrary = [],
  requestLlm = null,
}: BuildLiveStrategyDecisionInput): Promise<LiveStrategyDecision> {
  const rulesDecision = buildRulesLiveStrategy({ userId, age, exercise, completedSets, coachState })
  if (!requestLlm) return rulesDecision

  try {
    const llmDecision = await requestLlm({
      userId,
      exercise,
      completedSets,
      coachState,
      session: { ...session, exerciseLibrary: exerciseLibrary.map(({ id, name, muscleGroup }) => ({ id, name, muscleGroup })) },
      rulesDecision,
    })
    // A null decision means the transport already logged its fallback outcome
    // inside requestLlmLiveStrategy — do not log the same call twice.
    if (!llmDecision) return clampLiveStrategyDecision(rulesDecision, { userId, age })
    const decision = clampLiveStrategyDecision(llmDecision, { userId, age, exerciseLibrary })
    logLlmOutcome('coachBrain', decision.clamped ? 'degraded' : 'ok', decision.clamped ? 'rejected_by_clamp' : null)
    return decision
  } catch {
    return rulesDecision
  }
}

export async function requestLlmLiveStrategy({
  userId,
  exercise,
  completedSets,
  coachState,
  session,
  rulesDecision,
}: {
  userId: string
  exercise: ExerciseRef
  completedSets: SetInput[]
  coachState: CoachState | Partial<CoachState>
  session: SessionContext
  rulesDecision: LiveStrategyDecision
}): Promise<LiveStrategyDecision | null> {
  const { data: parsed, reason } = await requestLlmJsonDetailed<RawLlmDecision>({
    tier: 'fast',
    caller: 'coachBrain.liveStrategy',
    timeoutMs: 5000,
    temperature: 0.2,
    system: 'Ты персональный силовой тренер. Верни только валидный JSON. Безопасность, техника и восстановление важнее добивания объёма.',
    prompt: buildLiveStrategyPrompt({ userId, exercise, completedSets, coachState, session, rulesDecision }),
  })
  if (!parsed) {
    logLlmOutcome('coachBrain', 'fallback', reason)
    return null
  }
  return { ...parsed, source: 'llm', decisionType: 'live_strategy' } as LiveStrategyDecision
}

export function clampLiveStrategyDecision(
  rawDecision: LiveStrategyDecision | RawLlmDecision,
  { userId, age = null, exerciseLibrary = [] }: ClampLiveStrategyInput,
): LiveStrategyDecision {
  const policy: UserTrainingPolicy | null = getUserTrainingPolicy({ userId, age })
  const rawActions = Array.isArray(rawDecision?.actions) ? rawDecision.actions : []
  const librarySuggestions: LibrarySuggestion[] = []
  let rejectedLibraryAction = false
  const libraryIds = new Set(exerciseLibrary.map((exercise) => exercise.id))
  const actions: LiveStrategyAction[] = rawActions
    .filter((action): action is { type: string; reason?: string; exerciseId?: string; exerciseName?: string; programExerciseId?: string } =>
      typeof action?.type === 'string' && ALLOWED_LIVE_ACTIONS.has(action.type))
    .filter((action) => {
      if (action.type !== 'replace_next_exercise' && action.type !== 'add_accessory') return true
      if (typeof action.exerciseId === 'string' && action.exerciseId && libraryIds.has(action.exerciseId)) return true
      rejectedLibraryAction = true
      const suggestion = makeLibrarySuggestion('live_strategy', action)
      if (suggestion && (suggestion.exerciseId || !isLibraryName(suggestion.exerciseName, exerciseLibrary))) {
        librarySuggestions.push(suggestion)
      }
      return false
    })
    .slice(0, 3)
    .map((action) => ({
      type: action.type,
      reason: String(action.reason ?? '').slice(0, 240),
      ...(action.exerciseId ? { exerciseId: action.exerciseId } : {}),
      ...(action.programExerciseId ? { programExerciseId: action.programExerciseId } : {}),
    }))

  const rawConstraints = (rawDecision as RawLlmDecision)?.constraints ?? {}
  const constraints: LiveStrategyConstraints = {
    maxRpe: policy?.allowFailureSets === false ? 8 : Math.min(10, Number(rawConstraints.maxRpe ?? 9)),
    allowFailure: Boolean(policy?.allowFailureSets && rawConstraints.allowFailure !== false),
    maxAdditionalExercises: Math.min(1, Math.max(0, Number(rawConstraints.maxAdditionalExercises ?? 1))),
  }
  // Issue #272: фиксируем факт клампа — сравнение raw-значений LLM с финальными.
  const maxRpeClamped = Number.isFinite(rawConstraints.maxRpe) && rawConstraints.maxRpe !== constraints.maxRpe
  const allowFailureClamped = typeof rawConstraints.allowFailure === 'boolean' && rawConstraints.allowFailure !== constraints.allowFailure
  const maxAdditionalClamped =
    Number.isFinite(rawConstraints.maxAdditionalExercises) && rawConstraints.maxAdditionalExercises !== constraints.maxAdditionalExercises
  const actionsClamped = rawActions.length !== actions.length
  const libraryWarning = 'Предложение вне справочника отклонено; выполнимы только доступные упражнения.'
  const warnings = Array.isArray(rawDecision?.warnings) ? rawDecision.warnings.slice(0, 3).map((item) => String(item).slice(0, 200)) : []
  if (rejectedLibraryAction) warnings.push(libraryWarning)
  return {
    source: rawDecision?.source === 'llm' ? 'llm' : 'rules',
    decisionType: 'live_strategy',
    summary: rejectedLibraryAction
      ? [actions[0]?.reason, libraryWarning].filter(Boolean).join(' ').slice(0, 400)
      : String(rawDecision?.summary ?? 'Держим текущую стратегию.').slice(0, 400),
    actions: actions.length ? actions : [{ type: 'hold_strategy', reason: 'Нет безопасных изменений.' }],
    constraints,
    warnings,
    ...(librarySuggestions.length ? { librarySuggestions } : {}),
    clamped: actionsClamped || maxRpeClamped || allowFailureClamped || maxAdditionalClamped,
  }
}

function buildLiveStrategyPrompt({
  userId,
  exercise,
  completedSets,
  coachState,
  session,
  rulesDecision,
}: {
  userId: string
  exercise: ExerciseRef
  completedSets: SetInput[]
  coachState: CoachState | Partial<CoachState>
  session: SessionContext
  rulesDecision: LiveStrategyDecision
}): string {
  return `Пользователь: ${userId}

Текущее упражнение: ${JSON.stringify(exercise)}

Завершённые подходы упражнения: ${JSON.stringify(completedSets)}

Coach State: ${JSON.stringify(coachState)}

Контекст тренировки: ${JSON.stringify(session)}

Базовое решение правил: ${JSON.stringify(rulesDecision)}

Задача: оцени не следующий отдельный подход, а стратегию остатка текущей тренировки. Верни строго JSON:
{"summary":"коротко что делать","actions":[{"type":"hold_strategy|reduce_remaining_volume|replace_next_exercise|add_accessory|finish_workout_early","reason":"коротко","exerciseId":"optional","exerciseName":"optional","programExerciseId":"optional"}],"constraints":{"maxRpe":8,"allowFailure":false,"maxAdditionalExercises":0},"warnings":[]}.

Для replace_next_exercise и add_accessory используй только точный exerciseId из session.exerciseLibrary; не выдумывай идентификаторы. Не предлагай отказные подходы подростку. Не повышай нагрузку при боли, низком восстановлении или RPE 9-10. Не добавляй больше одного упражнения.`
}

function buildRulesLiveStrategy({
  userId,
  age = null,
  completedSets,
  coachState,
}: {
  userId: string
  age?: number | null
  exercise: ExerciseRef
  completedSets: SetInput[]
  coachState: CoachState | Partial<CoachState>
}): LiveStrategyDecision {
  const policy: UserTrainingPolicy | null = getUserTrainingPolicy({ userId, age })
  const hardSets = completedSets.filter((set) => Number(set.rpe) >= 9).length
  const lowRecovery = coachState.recoveryStatus === 'low' || Number(coachState.readinessScore ?? 70) < 55

  if (lowRecovery || hardSets >= 2 || (policy?.allowFailureSets === false && hardSets >= 1)) {
    return {
      source: 'rules',
      decisionType: 'live_strategy',
      summary: 'Снизить оставшийся объём и не добивать отказными подходами.',
      actions: [{ type: 'reduce_remaining_volume', reason: 'Высокая тяжесть подходов или восстановление ниже оптимального.' }],
      constraints: {
        maxRpe: policy?.allowFailureSets === false ? 8 : 9,
        allowFailure: false,
        maxAdditionalExercises: 0,
      },
      warnings: [],
      clamped: false,
    }
  }

  return {
    source: 'rules',
    decisionType: 'live_strategy',
    summary: 'Стратегию тренировки можно оставить без изменений.',
    actions: [{ type: 'hold_strategy', reason: 'Подходы идут в рабочем диапазоне.' }],
    constraints: {
      maxRpe: policy?.allowFailureSets === false ? 8 : 9,
      allowFailure: Boolean(policy?.allowFailureSets),
      maxAdditionalExercises: 1,
    },
    warnings: [],
    clamped: false,
  }
}
