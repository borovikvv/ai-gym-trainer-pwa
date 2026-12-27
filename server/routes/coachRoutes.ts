import { Router } from 'express'
import { llmAuditScope, setRef } from '../lib/llmAuditScope.js'
import { pool } from '../db.js'
import { buildLiveStrategyDecision, requestLlmLiveStrategy } from '../coachBrain.js'
import type { ExerciseRef } from '../../shared/types.js'
import { loadExerciseLibrarySuggestions, recordExerciseLibrarySuggestions } from '../services/librarySuggestions.js'
import { buildNextSetDecision } from '../coachSetAdvisor.js'
import { buildWorkoutTodayPlan } from '../coachToday.js'
import { recommendNextSet } from '../coachEngine.js'
import { buildCoachDecisionLogEntry, storeCoachDecisionLog } from '../coachDecisionLog.js'
import { loadCoachMemoryForUser, loadCoachStateForUser, loadExerciseLibrary, loadExerciseMovementMeta, loadUserProfile, loadUserWorkoutDays, loadRecentHistory } from '../services/programService.js'
import { getUserTrainingPolicy } from '../userTrainingPolicies.js'
import { canonicalExerciseId } from '../../shared/exerciseIdentity.js'
import { buildCoachNextSetEvent, buildWorkoutTodayEvent, logActivity } from '../activityLog.js'
import { analyzeProgress } from '../coachProgressAnalysis.js'
import { reviewProgram } from '../coachProgramReview.js'
import { buildPersonalModelNote, loadAthleteSignalsNote } from '../coachProgramReviewContext.js'
import { applyAdjustVolumeChanges, applyAddDeloadChanges, applyChangeFocusChanges, applySwapExerciseChanges, refreshAppliedActionStatuses, revertProgramChangeAction, type ProgramDayForActions } from '../coachProgramActions.js'
import { countTrainingRecords, exportTrainingRecords } from "../coachTrainingRecord.js"
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile } from '../../src/domain/estimatedOneRepMax.js'
import { requireAllowedUserId } from '../privateUsers.js'
import { llmRateLimiter } from '../rateLimit.js'
import { loadGoals, loadLongTermMemoryBlock, loadMemoryFacts, refreshGoalProgress } from '../coachLongTermMemory.js'
import { buildBlockSummary } from '../blockSummary.js'
import { dateToDateOnly, startOfWeek } from '../utils.js'

export const coachRoutes = Router()

// Issue #97: middleware requireAllowedUserId imported from privateUsers.js
// (issue #150 — deduplicated). For GET :userId checks req.params.userId,
// for POST checks req.body.userId.

coachRoutes.post('/coach/next-set', requireAllowedUserId, llmRateLimiter, async (req, res) => {
  const body = req.body ?? {}
  const context = body.context ?? {}
  const coachState = context.coachState || (body.userId ? await loadCoachStateForUser(pool, body.userId) : null)

  // Issue #87: when the exercise has no explicit targetWeight (e.g. barbell
  // movements like squat / bench / deadlift where the user picks the load)
  // and the user has not completed any set yet, look up the last working
  // weight from workout_sets so recommendNextSet can pre-fill it instead
  // of returning 0.
  const exercisePayload = body.exercise ?? {}
  const completedSets = body.completedSets ?? []
  const needsLastKnownWeight =
    exercisePayload &&
    exercisePayload.id &&
    body.userId &&
    !Number(exercisePayload.targetWeight) &&
    Array.isArray(completedSets) &&
    completedSets.filter((set) => set?.completed !== false && Number(set?.reps) > 0).length === 0

  if (needsLastKnownWeight) {
    const last = await pool.query(
      `select weight
       from public.workout_sets
       where user_id = $1 and exercise_id = $2 and completed = true and weight > 0
       order by created_at desc
       limit 1`,
      [body.userId, exercisePayload.id],
    )
    if (last.rows.length > 0) {
      exercisePayload.lastKnownWeight = Number(last.rows[0].weight)
    }
  }

  // Issue #171: ограничения выводятся из ВОЗРАСТА профиля и из метаданных
  // движения в справочнике — не из идентификатора пользователя и не из того,
  // что прислал клиент. Оба источника читаются здесь и дальше идут одним
  // набором в правила и в кламп LLM.
  const [profile, movementMeta] = await Promise.all([
    body.userId ? loadUserProfile(pool, String(body.userId)) : Promise.resolve(null),
    exercisePayload.id
      ? loadExerciseMovementMeta(pool, canonicalExerciseId(String(exercisePayload.id)))
      : Promise.resolve(null),
  ])
  if (movementMeta) Object.assign(exercisePayload, movementMeta)
  const userTrainingPolicy = getUserTrainingPolicy(profile ?? String(body.userId ?? ''))

  const rulesDecision = recommendNextSet({
    userId: body.userId,
    exercise: exercisePayload,
    userTrainingPolicy,
    completedSets,
    remainingSets: body.remainingSets,
    pain: Boolean(body.pain),
    context: { ...context, coachState },
  })

  // Фаза 1 (план развития): LLM refines the rules baseline on every set,
  // clamped by user policy; falls back to rulesDecision on any failure.
  const ref = setRef(body.userId, exercisePayload.id, body.setPerformedAt)
  const { decision, prompt, clamped } = await llmAuditScope.run(ref, buildNextSetDecision, {
    client: pool,
    userId: String(body.userId ?? ''),
    policy: userTrainingPolicy,
    exercise: exercisePayload,
    completedSets,
    remainingSets: Number(body.remainingSets ?? 0),
    pain: Boolean(body.pain),
    sessionSoFar: Array.isArray(body.sessionSoFar) ? body.sessionSoFar : undefined,
    session: context.session ?? {},
    rulesDecision,
  })

  logActivity('coach.next_set', buildCoachNextSetEvent({ body, recommendation: decision, coachState }))
  // Per-set decision log: auditable "почему тренер так сказал" + raw material
  // for per-set training records (Level 4). Non-fatal on failure.
  try {
    const logEntry = buildCoachDecisionLogEntry({
      userId: String(body.userId ?? ''),
      sessionId: body.sessionId ?? null,
      decisionType: 'next_set',
      source: decision.source,
      inputs: { coachState },
      decision: {
        summary: decision.reason,
        exerciseId: exercisePayload.id ?? null,
        action: decision.action,
        recommendedWeight: decision.recommendedWeight,
        recommendedReps: decision.recommendedReps,
        recommendedRestSeconds: decision.recommendedRestSeconds,
        targetRpe: decision.targetRpe ?? null,
        detail: decision.detail ?? null,
        prompt,
        clamped: clamped?.wasClamped ?? false,
      },
    })
    await storeCoachDecisionLog(pool, logEntry)
  } catch (logError) {
    console.error('next_set decision log failed (non-fatal):', logError instanceof Error ? logError.message : logError)
  }

  res.json({ ok: true, recommendation: decision, coachState, source: decision.source })
})

coachRoutes.get('/coach/state/:userId', requireAllowedUserId, async (req, res) => {
  const coachState = await loadCoachStateForUser(pool, String(req.params.userId))
  res.json({ ok: true, coachState })
})

coachRoutes.get('/coach/memory/:userId', requireAllowedUserId, async (req, res) => {
  const userId = String(req.params.userId)
  const { coachMemory, coachState, blockGoal, weeklyVolume } = await loadCoachMemoryForUser(pool, userId)
  // Фаза 2: единая «память тренера» — статистическая (coachMemory) +
  // долгосрочные факты и цели.
  const [memoryFacts, goals] = await Promise.all([
    loadMemoryFacts(pool, userId, 'active').catch(() => []),
    loadGoals(pool, userId, 'all').catch(() => []),
  ])
  // Issue #174: blockGoal — цель текущего блока со сверкой факта и ожидания.
  // Issue #166: weeklyVolume — недельные цели по группам, факт и остаток.
  res.json({ ok: true, coachMemory, coachState, memoryFacts, goals, blockGoal, weeklyVolume })
})

// Issue #350: итог мезоцикла на разгрузочной неделе. preferredExerciseId — как
// в syncBlockGoalForUser: первая активная цель с упражнением.
coachRoutes.get('/coach/block-summary/:userId', requireAllowedUserId, async (req, res) => {
  const userId = String(req.params.userId)
  const { coachState, blockGoal, e1rmHistories, history, profile } = await loadCoachMemoryForUser(pool, userId)
  const goals = await loadGoals(pool, userId, 'active').catch(() => [])
  const summary = buildBlockSummary({
    goal: blockGoal,
    mesocycle: coachState.mesocycle,
    e1rmHistories,
    history,
    profile: {
      age: profile?.age,
      level: profile?.level,
      goal: profile?.goal,
      workoutsPerWeek: profile?.workoutsPerWeek,
    },
    preferredExerciseId: goals.find((goal) => goal.exerciseId)?.exerciseId ?? null,
  })
  res.json({ ok: true, summary })
})

coachRoutes.post('/coach/live-strategy', requireAllowedUserId, llmRateLimiter, async (req, res) => {
  const body = req.body ?? {}
  const context = body.context ?? {}
  // Issue #171: возраст — вход политики; без него подросток получал бы
  // взрослые границы RPE в клампе стратегии.
  const [coachState, strategyProfile, exerciseLibrary] = await Promise.all([
    context.coachState ?? (body.userId ? loadCoachStateForUser(pool, body.userId) : null),
    body.userId ? loadUserProfile(pool, String(body.userId)) : null,
    loadExerciseLibrary(pool).catch((error: unknown) => {
      console.warn('live strategy library unavailable:', error)
      return null
    }),
  ])
  const decision = await buildLiveStrategyDecision({
    userId: body.userId,
    age: strategyProfile?.age ?? null,
    exercise: body.exercise,
    completedSets: body.completedSets,
    coachState,
    session: context.session ?? {},
    exerciseLibrary: (exerciseLibrary ?? []) as ExerciseRef[],
    // If the DB library is unavailable, use rules rather than inventing missing items.
    requestLlm: exerciseLibrary ? requestLlmLiveStrategy : null,
  })
  await recordExerciseLibrarySuggestions(pool, body.userId, decision.librarySuggestions ?? [])
  const logEntry = buildCoachDecisionLogEntry({
    userId: body.userId,
    sessionId: body.sessionId ?? null,
    decisionType: 'live_strategy',
    source: decision.source,
    inputs: { coachState },
    decision,
  })
  await storeCoachDecisionLog(pool, logEntry)
  res.json({ ok: true, decision, coachState })
})

coachRoutes.get('/coach/library-suggestions/:userId', requireAllowedUserId, async (req, res) => {
  const library = await loadExerciseLibrary(pool) as ExerciseRef[]
  const suggestions = await loadExerciseLibrarySuggestions(pool, String(req.params.userId), library)
  res.json({ ok: true, suggestions })
})

coachRoutes.post('/coach/workout-today', requireAllowedUserId, async (req, res) => {
  const userId = String(req.body?.userId ?? '')
  // Note: requireAllowedUserId already validated userId is present and allowed.
  // The check below is kept as a defensive fallback.
  if (!userId) return res.status(400).json({ error: 'userId is required' })
  const [profile, workoutDays, exerciseLibrary, coachState] = await Promise.all([
    loadUserProfile(pool, userId),
    loadUserWorkoutDays(pool, userId),
    loadExerciseLibrary(pool),
    loadCoachStateForUser(pool, userId),
  ])
  const plan = buildWorkoutTodayPlan({
    profile,
    workoutDays: workoutDays as Parameters<typeof buildWorkoutTodayPlan>[0]['workoutDays'],
    exerciseLibrary: exerciseLibrary as Parameters<typeof buildWorkoutTodayPlan>[0]['exerciseLibrary'],
    coachState,
    now: new Date(),
  })
  logActivity('coach.workout_today', buildWorkoutTodayEvent({ userId, plan, coachState }))
  res.json({ ok: true, plan })
})

// Issue #84: AI Level 2 — progress analysis (with daily caching)
coachRoutes.get('/coach/progress-analysis/:userId', requireAllowedUserId, llmRateLimiter, async (req, res) => {
  const userId = String(req.params.userId)
  const now = new Date()

  // Check cache: progress_analysis from last 24 hours
  const cacheCutoff = new Date(now.getTime() - 24 * 86_400_000)
  const cached = await pool.query(
    `select body from public.recommendations
     where user_id = $1 and recommendation_type = 'progress_analysis'
       and created_at >= $2
     order by created_at desc limit 1`,
    [userId, cacheCutoff],
  )

  if (cached.rows.length > 0) {
    const analysis = JSON.parse(cached.rows[0].body)
    res.json({ ok: true, analysis, cached: true })
    return
  }

  // No cache → generate
  const { coachMemory, coachState, profile } = await loadCoachMemoryForUser(pool, userId)
  const history = await loadRecentHistory(pool, userId)
  // Issue #173: bodyWeightKg для e1RM упражнений с помощью (гравитрон).
  const e1rmHistories = buildAllExerciseE1RMHistories(history, e1rmOptionsForProfile(profile)).map((h) => ({
    exerciseId: h.exerciseId,
    exerciseName: h.exerciseName,
    muscleGroup: h.muscleGroup,
    currentBest: h.currentBest,
    trendDirection: h.trend.direction,
    slopePerWeek: h.trend.slopePerWeek,
    dataPointCount: h.trend.dataPointCount,
  }))
  const analysis = await analyzeProgress({
    userId,
    history,
    e1rmHistories,
    coachState,
    coachMemory,
    now,
    longTermMemory: await loadLongTermMemoryBlock(pool, userId),
  })

  // Save to DB (non-fatal)
  try {
    await pool.query(
      `insert into public.recommendations (user_id, recommendation_type, title, body, source)
       values ($1, 'progress_analysis', 'Анализ прогресса', $2, $3)`,
      [userId, JSON.stringify(analysis), 'llm'],
    )
  } catch (saveErr) {
    console.error('progress_analysis save failed (non-fatal):', saveErr instanceof Error ? saveErr.message : saveErr)
  }

  res.json({ ok: true, analysis })
})

// Issue #85: AI Level 3 — program review (with weekly caching)
coachRoutes.get('/coach/program-review/:userId', requireAllowedUserId, llmRateLimiter, async (req, res) => {
  const userId = String(req.params.userId)
  const now = new Date()

  // Check cache: is there a program_review from this ISO week?
  const weekStart = new Date(now)
  const day = weekStart.getDay()
  weekStart.setDate(weekStart.getDate() - (day === 0 ? 6 : day - 1))
  weekStart.setHours(0, 0, 0, 0)

  const cached = await pool.query(
    `select body from public.recommendations
     where user_id = $1 and recommendation_type = 'program_review'
       and created_at >= $2
     order by created_at desc limit 1`,
    [userId, weekStart],
  )

  if (cached.rows.length > 0) {
    const review = JSON.parse(cached.rows[0].body)
    // Issue #420: отмена меняет статус только в журнале действий.
    try {
      await refreshAppliedActionStatuses(pool, userId, review.changes ?? [])
    } catch (refreshErr) {
      console.warn('refreshAppliedActionStatuses (non-fatal):', refreshErr instanceof Error ? refreshErr.message : refreshErr)
    }
    res.json({ ok: true, review, cached: true })
    return
  }

  // No cache → generate new review
  const [profile, programDays, memoryResult, exerciseLibrary] = await Promise.all([
    loadUserProfile(pool, userId),
    loadUserWorkoutDays(pool, userId),
    loadCoachMemoryForUser(pool, userId),
    // Issue #442: белый список замен агент строит из полного справочника.
    loadExerciseLibrary(pool),
  ])
  const { coachMemory, coachState, e1rmHistories } = memoryResult
  const history = await loadRecentHistory(pool, userId)
  // Фаза 2: «путь к цели» — правила считают траекторию по e1RM-трендам и
  // обновляют progress_note каждой активной цели; свежие оценки попадают в
  // блок памяти для LLM-обзора. Сбой не мешает самому обзору.
  try {
    await refreshGoalProgress(pool, userId, e1rmHistories ?? [], now)
  } catch (goalErr) {
    console.warn('refreshGoalProgress (non-fatal):', goalErr instanceof Error ? goalErr.message : goalErr)
  }
  // Issue #420: агент читает ответы атлета (#419). Колонка post_workout_signal
  // накатывается миграцией — до неё обзор идёт без этого блока.
  let athleteSignalsNote = ''
  try {
    athleteSignalsNote = await loadAthleteSignalsNote(pool, userId, now)
  } catch (signalErr) {
    console.warn('loadAthleteSignalsNote (non-fatal):', signalErr instanceof Error ? signalErr.message : signalErr)
  }
  const generatedAt = new Date()
  const review = await reviewProgram({
    userId,
    history,
    programDays: programDays as Parameters<typeof reviewProgram>[0]['programDays'],
    coachState,
    coachMemory,
    longTermMemory: await loadLongTermMemoryBlock(pool, userId),
    personalModelNote: buildPersonalModelNote(history, programDays as ProgramDayForActions[]),
    athleteSignalsNote,
    profile: {
      goal: profile.goal,
      level: profile.level,
      age: profile.age,
      workoutsPerWeek: profile.workoutsPerWeek,
      bannedExercises: profile.bannedExercises,
      preferredExercises: profile.preferredExercises,
    },
    now: generatedAt,
  })

  // Issue #420: недельный агент применяет adjust_volume автоматически (решение
  // владельца 5-7), с возможностью отмены. Рамки объёма — детерминированный
  // гейт внутри applyAdjustVolumeChange. Остальные типы изменений остаются
  // предложениями: под них нет готовой мутации. Статус применения кладём в
  // change.appliedAction до кэширования — недельный кэш не даёт применить
  // одно и то же повторно.
  const ageRecoveryPhase = getUserTrainingPolicy(profile)?.ageRecoveryProfile?.phase ?? 'adult'
  // Отдельное соединение на весь проход: журнал и мутация идут в одной
  // транзакции (begin/commit на одном соединении).
  const applyClient = await pool.connect()
  try {
    await applyAdjustVolumeChanges(applyClient, {
      userId,
      changes: review.changes,
      programDays: programDays as ProgramDayForActions[],
      history,
      e1rmHistories: e1rmHistories ?? [],
      ageRecoveryPhase,
      now: generatedAt,
    })
    // Issue #443: change_focus двигает недельную цель подходов группы. Неделя —
    // та же, что уже создана syncWeeklyVolumeTargets для текущего момента.
    await applyChangeFocusChanges(applyClient, {
      userId,
      changes: review.changes,
      ageRecoveryPhase,
      weekStart: dateToDateOnly(startOfWeek(generatedAt)),
      now: generatedAt,
    })
    // Issue #442: замена упражнения — после adjust_volume, чтобы не менять состав
    // programDays раньше, чем adjust_volume найдёт упражнения по именам.
    await applySwapExerciseChanges(applyClient, {
      userId,
      changes: review.changes,
      programDays: programDays as ProgramDayForActions[],
      exerciseLibrary: exerciseLibrary as Parameters<typeof applySwapExerciseChanges>[1]['exerciseLibrary'],
      coachState,
      coachMemory,
      profile: profile as Parameters<typeof applySwapExerciseChanges>[1]['profile'],
      history,
      now: generatedAt,
    })
    // Issue #444: назначение разгрузочной недели агентом (гейт внутри).
    // Последним: каскад пересобирает неделю уже с заменами и новыми целями.
    await applyAddDeloadChanges(applyClient, {
      userId,
      changes: review.changes,
      mesocycleState: coachState?.mesocycle ?? null,
      now: generatedAt,
    })
  } finally {
    applyClient.release()
  }

  // Save to DB for weekly caching (non-fatal)
  try {
    await pool.query(
      `insert into public.recommendations (user_id, recommendation_type, title, body, source)
       values ($1, 'program_review', 'Недельный разбор', $2, $3)`,
      [userId, JSON.stringify(review), review.changes.length > 0 ? 'llm' : 'rules'],
    )
  } catch (saveErr) {
    console.error('program_review save failed (non-fatal):', saveErr instanceof Error ? saveErr.message : saveErr)
  }

  res.json({ ok: true, review })
})

// Issue #420: отмена применённого недельным агентом изменения плана.
// Владелец строки проверяется внутри revertProgramChangeAction.
coachRoutes.post('/coach/program-change/:actionId/revert', requireAllowedUserId, async (req, res) => {
  const userId = String(req.body?.userId ?? '')
  const actionId = String(req.params.actionId ?? '')
  const client = await pool.connect()
  try {
    const action = await revertProgramChangeAction(client, { actionId, userId })
    if (!action) return res.status(404).json({ error: 'program change action not found' })
    res.json({ ok: true, action })
  } finally {
    client.release()
  }
})

// Issue #86: AI Level 4 — training record status + export
coachRoutes.get('/coach/training-records/:userId', requireAllowedUserId, async (req, res) => {
  const userId = String(req.params.userId)
  const count = await countTrainingRecords(pool, userId)
  const ready = count >= 50
  res.json({ ok: true, count, readyForFineTuning: ready, minRequired: 50 })
})

coachRoutes.get('/coach/training-records/:userId/export', requireAllowedUserId, async (req, res) => {
  const userId = String(req.params.userId)
  const jsonl = await exportTrainingRecords(pool, userId)
  res.setHeader('Content-Type', 'application/jsonl')
  res.setHeader('Content-Disposition', `attachment; filename="training-records-${userId}.jsonl"`)
  res.send(jsonl)
})

// Issue #108: return the latest training record's decision.changes so the
// frontend can show "what the coach changed" instead of raw analysis text.
coachRoutes.get('/coach/training-records/:userId/latest', requireAllowedUserId, async (req, res) => {
  const userId = String(req.params.userId)
  const result = await pool.query(
    `select body, created_at
     from public.recommendations
     where user_id = $1 and recommendation_type = 'training_record'
     order by created_at desc
     limit 1`,
    [userId],
  )
  if (result.rows.length === 0) {
    res.json({ ok: true, record: null })
    return
  }
  const record = JSON.parse(result.rows[0].body)
  res.json({
    ok: true,
    record: {
      createdAt: result.rows[0].created_at,
      source: record.decision?.source ?? 'rules',
      changes: record.decision?.changes ?? [],
      summary: record.input?.analysis?.summary ?? null,
    },
  })
})
