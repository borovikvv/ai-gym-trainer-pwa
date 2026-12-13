import { historyAtCompletion } from './sessionHistory.js'
// Issue #67 (#36 decomposition): all `any` replaced with concrete types.
import type { WorkoutHistoryEntry, ReadinessCheckIn, PostWorkoutSignalInput } from '../../shared/types.js'
import type { DbClient } from '../dbClient.js'
import { groupBy, normalizeProgression, normalizeSet } from '../utils.js'
import { planAndApplyNextWorkout } from './coachPlanningService.js'
import { buildWorkoutDebrief, saveWorkoutDebriefRecommendation } from '../coachDebrief.js'
import type { QualityPrescription } from '../../shared/workoutQuality.js'
import { canonicalExerciseId } from '../../shared/exerciseIdentity.js'
// Issue #163: словарь канала боли — им же валидируем то, что прислал браузер
import { PAIN_ZONE_IDS, RED_FLAG_IDS, type PainLog, type PainLogEntry } from '../../shared/painChannel.js'
import { assertAllowedRowOwner } from '../privateUsers.js'
import { cascadeRegenerateFutureWorkouts } from './plannedWorkoutService.js'
import { saveTrainingRecord } from '../coachTrainingRecord.js'
import { invalidateLiveCoachCache } from './liveCoachContext.js'
// Issue #91: load coachState + profile + exercise library to fill the 12
// empty fields in training_record (was passing null/''/0 before)
import { loadCoachStateForUser, loadUserProfile, loadExerciseLibrary, loadRecentHistory } from './programService.js'
// Issue #108: run analysis + compute changes for training records
import { analyzeProgress } from '../coachProgressAnalysis.js'
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile } from '../../src/domain/estimatedOneRepMax.js'
// Issue #167: повторы против ожидания на том же весе — считаем и записываем
import { computeSessionRepDeviation } from '../../src/domain/repExpectation.js'
// Issue #267: расхождение «назначено vs выполнено» по весу — считаем и записываем
import { computeSessionWeightDeviation } from '../../src/domain/weightAdherence.js'
// Issue #268: чистый отдых — начало текущего подхода минус конец предыдущего
import { computeNetRestSeconds } from '../../src/domain/workoutHistory.js'
// Issue #419: разбор ответа атлета на вопрос после тренировки в типизированный сигнал
import { buildPostWorkoutSignal, type PostWorkoutSignal } from '../postWorkoutSignal.js'
import type { TrainingRecordChange } from '../coachTrainingRecord.js'

interface WorkoutSetInput {
  prefilledWeight?: number
  weight?: number
  reps?: number
  rpe?: number
  completed?: boolean
  // Issue #165: client-side ISO timestamp when the set was performed
  performedAt?: string
  // Issue #268: client-side ISO timestamp when the set started
  startedAt?: string
}

interface ExerciseEntryInput {
  exerciseId?: string
  exerciseName?: string
  pain?: boolean
  // Issue #163: pain details from post-exercise questionnaire
  painLocation?: string
  painIntensity?: number
  redFlags?: string[]
  sets?: WorkoutSetInput[]
  nextRecommendedWeight?: number
  progressionType?: string
  progressionReason?: string
  // Issue #162: предписание из плана — опора оценки качества (выполнение
  // плана, а не только RPE). Заполняется best-effort перед расчётом дебрифа.
  planned?: QualityPrescription | null
  // Issue #267: назначенный вес из плана (planned_workout_exercises.target_weight).
  // Проставляется в attachPlannedPrescriptions; null — числового назначения нет.
  assignedWeight?: number | null
  // Issue #413: причины облегчения из плана (planned_workout_exercises.easing_reasons).
  // Проставляется рядом с assignedWeight; входит в training_record для самоаудита.
  assignedEasingReasons?: string[] | null
}

interface WorkoutHistoryEntryInput {
  id?: string
  userId?: string
  workoutDayId?: string
  workoutDayName?: string
  completedAt?: string
  totalVolume?: number
  readinessCheckIn?: ReadinessCheckIn | null
  // Issue #419: ответ атлета на вопрос после тренировки (триггер + текст).
  postWorkoutSignal?: PostWorkoutSignalInput | null
  qualityScore?: number | null
  // Issue #161: user rating 1–5 after workout, optional, null = not rated
  userRating?: number | null
  exercises?: ExerciseEntryInput[]
  debrief?: { qualityScore?: number } | null
}

interface SanitizedSet {
  prefilledWeight?: number
  weight: number
  reps: number
  rpe: number
  completed: true
  performedAt?: string
  startedAt?: string
}

interface SanitizedExercise extends ExerciseEntryInput {
  pain: boolean
  sets: SanitizedSet[]
  volume: number
  nextRecommendedWeight: number
}

interface SanitizedEntry extends WorkoutHistoryEntryInput {
  exercises: SanitizedExercise[]
  totalVolume: number
  qualityScore?: number | null
}

interface WorkoutDraft {
  closed?: boolean
  id?: string
  userId?: string
  workoutDayId?: string
  activeExerciseIndex?: number
  savedAt?: string | Date
  logs?: unknown
}

interface WorkoutDraftRow {
  id: string
  user_id: string
  workout_day_id: string
  active_exercise_index: number | string
  payload: WorkoutDraft | null
  saved_at: Date | string
}

export async function loadWorkoutHistory(client: DbClient, allowedUserIds: string[]): Promise<WorkoutHistoryEntry[]> {
  const sessions = await client.query(
    `select id, user_id, workout_day_id, workout_day_name, completed_at, total_volume, quality_score, readiness_check_in
     from public.workout_sessions
     where user_id = any($1)
     order by completed_at desc`,
    [allowedUserIds],
  )
  const sessionIds = sessions.rows.map((row) => String(row.id))
  if (sessionIds.length === 0) return []

  const [sets, progressions] = await Promise.all([
    client.query(
      `select session_id, exercise_id, exercise_name, set_index, weight, reps, rpe, completed, pain, performed_at
       from public.workout_sets
       where session_id = any($1)
       order by session_id, exercise_id, set_index`,
      [sessionIds],
    ),
    client.query(
      `select session_id, exercise_id, recommended_weight, progression_type, reason
       from public.progression_events
       where session_id = any($1)`,
      [sessionIds],
    ),
  ])

  const setsBySession = groupBy(sets.rows, 'session_id')
  const progressionsBySession = groupBy(progressions.rows, 'session_id')
  return sessions.rows.map((row) => ({
    ...row,
    completed_at: (row.completed_at as Date)?.toISOString?.() ?? row.completed_at,
    total_volume: Number(row.total_volume),
    quality_score: row.quality_score == null ? null : Number(row.quality_score),
    workout_sets: (setsBySession.get(String(row.id)) ?? []).map(normalizeSet),
    progression_events: (progressionsBySession.get(String(row.id)) ?? []).map(normalizeProgression),
  })) as unknown as WorkoutHistoryEntry[]
}

type SaveResult = { debrief: ReturnType<typeof buildWorkoutDebrief> } & (
  | { replayed: true }
  | { replayed: false; correction: boolean; sanitizedEntry: SanitizedEntry; painLog: PainLog | null }
)

// Вызывается внутри транзакции POST. Блокируем ID до первого обращения к
// модели, в том числе когда строки сессии ещё нет. Отдельный SELECT после
// ожидания видит COMMIT победителя при READ COMMITTED.
export async function saveWorkoutHistoryEntry(client: DbClient, entry: WorkoutHistoryEntryInput): Promise<SaveResult> {
  const lock = await client.query(
    `select pg_advisory_xact_lock(hashtext('workout-history'), hashtext($1)),
            sha256(convert_to(($2::jsonb - array['completedAt','debrief','qualityScore','totalVolume','sync'])::text,
                              'UTF8')) as fingerprint`,
    [entry.id, entry],
  )
  // jsonb нормализует порядок ключей. Время попытки (#421) и клиентские
  // расчёты (#496) не меняют версию, порядок подходов и ответ атлета меняют.
  const fingerprint = lock.rows[0]?.fingerprint
  const { rows: [previous] } = await client.query(
    `select s.user_id, s.workout_day_id, s.post_workout_signal, r.debrief,
            exists (select from public.workout_save_receipts where session_id = s.id) as versioned
     from public.workout_sessions s
     left join public.workout_save_receipts r on r.session_id = s.id and r.fingerprint = $2
     where s.id = $1`,
    [entry.id, fingerprint],
  )
  if (previous && (previous.user_id !== entry.userId || previous.workout_day_id !== entry.workoutDayId)) {
    throw Object.assign(new Error('Workout ID belongs to another user or day'), { statusCode: 409 })
  }
  if (previous?.debrief) {
    return { replayed: true, debrief: previous.debrief as SaveResult['debrief'] }
  }

  const sanitizedEntry = sanitizeWorkoutHistoryEntry(entry) as SanitizedEntry
  // #496. Клиент считает предварительный итог без плана. Для записи в БД,
  // ответа и последующего анализа используем один расчёт по данным сервера.
  await attachPlannedPrescriptions(client, sanitizedEntry)
  const debrief = buildWorkoutDebrief(sanitizedEntry as unknown as Parameters<typeof buildWorkoutDebrief>[0])
  sanitizedEntry.qualityScore = debrief.qualityScore
  sanitizedEntry.debrief = debrief

  // Issue #163: build pain_log from exercises with pain details
  const painLog = buildPainLog(entry.exercises ?? [])
  // Issue #419: разбор ответа атлета в типизированный сигнал. null/пустой
  // ответ → null, LLM не вызывается (см. buildPostWorkoutSignal).
  const postWorkoutSignal = await buildPostWorkoutSignal(
    entry.postWorkoutSignal,
    previous?.post_workout_signal as PostWorkoutSignal | null | undefined,
  )
  await client.query(
    `insert into public.workout_sessions (id, user_id, workout_day_id, workout_day_name, completed_at, total_volume, readiness_check_in, quality_score, user_rating, pain_log, post_workout_signal, source)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pwa-api')
     on conflict (id) do update set
       user_id = excluded.user_id,
       workout_day_id = excluded.workout_day_id,
       workout_day_name = excluded.workout_day_name,
       completed_at = excluded.completed_at,
       total_volume = excluded.total_volume,
       readiness_check_in = excluded.readiness_check_in,
       quality_score = excluded.quality_score,
       user_rating = excluded.user_rating,
       pain_log = excluded.pain_log,
       post_workout_signal = excluded.post_workout_signal`,
    [sanitizedEntry.id, sanitizedEntry.userId, sanitizedEntry.workoutDayId, sanitizedEntry.workoutDayName, sanitizedEntry.completedAt, sanitizedEntry.totalVolume, sanitizedEntry.readinessCheckIn ?? null, sanitizedEntry.qualityScore ?? null, sanitizedEntry.userRating ?? null, painLog, postWorkoutSignal],
  )

  await client.query('delete from public.workout_sets where session_id = $1', [sanitizedEntry.id])
  await client.query('delete from public.progression_events where session_id = $1', [sanitizedEntry.id])

  for (const exercise of sanitizedEntry.exercises ?? []) {
    for (const [index, set] of (exercise.sets ?? []).entries()) {
      await client.query(
        `insert into public.workout_sets
         (session_id, user_id, exercise_id, exercise_name, set_index, weight, reps, rpe, completed, pain, skipped, performed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11)`,
        [
          sanitizedEntry.id,
          sanitizedEntry.userId,
          exercise.exerciseId,
          exercise.exerciseName,
          index + 1,
          set.weight,
          set.reps,
          set.rpe,
          Boolean(set.completed),
          Boolean(exercise.pain),
          // Issue #165: уже провалидировано в sanitizeWorkoutHistoryEntry
          set.performedAt ?? null,
        ],
      )
    }
    await client.query(
      `insert into public.progression_events
       (session_id, user_id, exercise_id, exercise_name, recommended_weight, progression_type, reason)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        sanitizedEntry.id,
        sanitizedEntry.userId,
        exercise.exerciseId,
        exercise.exerciseName,
        exercise.nextRecommendedWeight,
        exercise.progressionType,
        exercise.progressionReason,
      ],
    )
  }

  if (previous) {
    await client.query(
      `delete from public.recommendations where session_id = $1 and recommendation_type = 'post_workout_debrief'`,
      [entry.id],
    )
  }
  await saveWorkoutDebriefRecommendation(client, sanitizedEntry as unknown as Parameters<typeof saveWorkoutDebriefRecommendation>[1], debrief)
  await markPlannedWorkoutCompleted(client, sanitizedEntry)
  // В одной транзакции с сессией. Даже если клиент потерял ответ и не смог
  // выполнить DELETE, старый POST больше не воскресит этот черновик.
  if (sanitizedEntry.userId && sanitizedEntry.workoutDayId) {
    await closeDraft(client, sanitizedEntry.userId, sanitizedEntry.workoutDayId, sanitizedEntry.completedAt)
  }

  await client.query(
    `insert into public.workout_save_receipts (session_id, fingerprint, debrief) values ($1,$2,$3)`,
    [entry.id, fingerprint, debrief],
  )
  return { replayed: false, correction: Boolean(previous?.versioned), debrief, sanitizedEntry, painLog }
}

// Issue #408: тяжёлая цепочка тренера (планирование, каскад, обучающая запись,
// инвалидация кэша) вынесена из saveWorkoutHistoryEntry. Раньше она выполнялась
// внутри открытой транзакции до ответа и держала клиента ~1.5–2 минуты, из-за
// чего мобильный запрос обрывался, а повтор из офлайн-очереди гонял LLM заново.
// Теперь запускается fire-and-forget после коммита; каждый шаг и так обёрнут в
// non-fatal try/catch и не кидает наружу.
export async function runPostWorkoutCoachChain(client: DbClient, sanitizedEntry: SanitizedEntry, painLog: PainLog | null): Promise<SafeCoachPlan | null> {
  const debrief = sanitizedEntry.debrief
  // Issue #92: planAndApplyNextWorkout does DB writes + LLM call. If any of
  // them throw (CHECK constraint, connection blip, LLM timeout), the workout
  // itself is already saved above — we must NOT roll it back. Treat planner
  // failure as non-fatal; the plan can be recomputed on next app open.
  let coachPlan: SafeCoachPlan | null = null
  try {
    coachPlan = await planAndApplyNextWorkout(client, { ...sanitizedEntry, debrief } as unknown as Parameters<typeof planAndApplyNextWorkout>[1])
  } catch (err) {
    console.error('planAndApplyNextWorkout after save (non-fatal):', err instanceof Error ? err.message : err)
  }

  // Issue #76 → Фаза 2Б.3 → #169: после сохранения пересобираем только
  // БЛИЖАЙШУЮ запланированную тренировку. Она следующая для пользователя,
  // поэтому свежие данные ей нужны немедленно (ради этого каскад и делался:
  // #137 — устаревшие планы, #136 — вес ниже фактического рабочего). Дальние
  // сессии живут неделю с предпосылками начала недели и пересобираются при
  // недельном планировании: иначе между двумя тренировками меняется десяток
  // переменных сразу и отклик не к чему привязать.
  try {
    await cascadeRegenerateFutureWorkouts(client, { userId: sanitizedEntry.userId!, limit: 1 })
  } catch (err) {
    // Non-fatal — the workout is already saved, planned workout regen
    // can happen on next app open or manual "Обновить".
    console.error('cascadeRegenerateFutureWorkouts after save (non-fatal):', (err as Error).message)
  }

  // Issue #86: Save training record for future fine-tuning (non-fatal)
  // Issue #91: load coachState, userProfile, and exerciseLibrary to fill the
  // 12 fields that were previously null/''/0. Without this, training records
  // are useless for fine-tuning — the model can't learn "state X → plan Y"
  // when state X is all fallback values.
  // Issue #108: also run analyzeProgress and compute decision.changes so
  // the training record captures the full analysis → decision → outcome loop.
  try {
    const recent = await loadRecentHistory(client, sanitizedEntry.userId!, sanitizedEntry.completedAt)
    const fullHistory = historyAtCompletion(sanitizedEntry as unknown as WorkoutHistoryEntry, recent)
    const [coachStateForRecord, userProfileForRecord, exerciseLibraryForRecord] = await Promise.all([
      loadCoachStateForUser(client, sanitizedEntry.userId!, new Date(sanitizedEntry.completedAt!), fullHistory),
      loadUserProfile(client, sanitizedEntry.userId!),
      loadExerciseLibrary(client),
    ])

    // Build a lookup map: exerciseId → { muscleGroup, repMin, repMax }
    const libraryMap = new Map<string, { muscleGroup: string; repMin: number; repMax: number }>()
    for (const libExercise of exerciseLibraryForRecord) {
      const id = String((libExercise as { id?: string }).id ?? '')
      if (id) {
        libraryMap.set(id, {
          muscleGroup: String((libExercise as { muscleGroup?: string }).muscleGroup ?? ''),
          repMin: Number((libExercise as { repMin?: number }).repMin ?? 0),
          repMax: Number((libExercise as { repMax?: number }).repMax ?? 0),
        })
      }
    }

    // Compute lowReadiness and loadPolicy from coachState
    const readinessScore = coachStateForRecord?.readinessScore ?? 70
    const lowReadiness = readinessScore < 55 || coachStateForRecord?.recoveryStatus === 'low'
    const loadPolicy = coachStateForRecord?.weeklyLoadStatus ?? 'unknown'

    // Issue #108: run progress analysis so the training record captures
    // what the LLM knew at workout time (plateaus, overtraining, etc.)
    let analysisResult = null
    try {
      // Issue #173: bodyWeightKg для e1RM упражнений с помощью (гравитрон).
      const e1rmHistories = buildAllExerciseE1RMHistories(fullHistory, e1rmOptionsForProfile(userProfileForRecord))
      analysisResult = await analyzeProgress({
        userId: sanitizedEntry.userId!,
        history: fullHistory,
        e1rmHistories: e1rmHistories.map((h) => ({
          exerciseId: h.exerciseId,
          exerciseName: h.exerciseName,
          muscleGroup: h.muscleGroup,
          currentBest: h.currentBest,
          trendDirection: h.trend.direction,
          slopePerWeek: h.trend.slopePerWeek,
          dataPointCount: h.trend.dataPointCount,
        })),
        coachState: coachStateForRecord as unknown as Parameters<typeof analyzeProgress>[0]['coachState'],
        coachMemory: null,
        now: new Date(sanitizedEntry.completedAt!),
      })
    } catch (analysisErr) {
      console.warn('analyzeProgress in saveTrainingRecord (non-fatal):', analysisErr instanceof Error ? analysisErr.message : analysisErr)
    }

    // Issue #108: compute changes by comparing this workout's exercises
    // with the previous workout's exercises
    const changes: TrainingRecordChange[] = []
    const previousWorkout = fullHistory[1]
    if (previousWorkout) {
      const prevExercises = new Map(
        (previousWorkout.exercises ?? []).map((e) => [e.exerciseId ?? '', e]),
      )
      for (const e of sanitizedEntry.exercises ?? []) {
        const exId = e.exerciseId ?? ''
        const prev = prevExercises.get(exId)
        if (!prev) {
          // New exercise not in previous workout
          changes.push({ exerciseId: exId, type: 'swap', details: 'Новое упражнение' })
          continue
        }
        const prevWeight = prev.nextRecommendedWeight ?? 0
        const currWeight = e.nextRecommendedWeight ?? 0
        const prevSets = (prev.sets ?? []).length
        const currSets = (e.sets ?? []).length
        if (currWeight > prevWeight) {
          changes.push({ exerciseId: exId, type: 'weight_increase', details: `${prevWeight} → ${currWeight} кг` })
        } else if (currWeight < prevWeight) {
          changes.push({ exerciseId: exId, type: 'weight_decrease', details: `${prevWeight} → ${currWeight} кг` })
        } else if (currSets !== prevSets) {
          changes.push({ exerciseId: exId, type: 'volume_change', details: `${prevSets} → ${currSets} подходов` })
        } else {
          changes.push({ exerciseId: exId, type: 'hold', details: 'без изменений' })
        }
      }
    }

    // Issue #167: ожидание строится по истории ДО этой сессии — сама сессия в
    // расчёт не входит (computeSessionRepDeviation отсекает её по дате).
    const repDeviation = computeSessionRepDeviation(
      sanitizedEntry as unknown as Parameters<typeof computeSessionRepDeviation>[0],
      fullHistory.slice(1) as unknown as Parameters<typeof computeSessionRepDeviation>[1],
    )

    // Issue #267: расхождение «назначено vs выполнено» по весу. Назначение
    // (exercise.assignedWeight) проставлено в attachPlannedPrescriptions из
    // planned_workout_exercises.target_weight; на решения коуча не влияет.
    const weightDeviation = computeSessionWeightDeviation(
      sanitizedEntry as unknown as Parameters<typeof computeSessionWeightDeviation>[0],
    )

    // Issue #268: чистый отдых по всей сессии — агрегат, без разбивки по
    // упражнениям (фаза 1: на решения тренера не влияет). Подход без
    // записанного начала даёт null, а не 0 — отсутствие данных не измерение.
    const netRestValues = (sanitizedEntry.exercises ?? []).flatMap((exercise) => computeNetRestSeconds(exercise.sets ?? []))
    const netRestWithData = netRestValues.filter((value) => value !== null)
    const netRest = netRestValues.length > 0
      ? {
          avgNetRestSeconds: netRestWithData.length > 0
            ? Math.round(netRestWithData.reduce((sum, value) => sum + value, 0) / netRestWithData.length)
            : null,
          setsWithData: netRestWithData.length,
          setsWithoutData: netRestValues.length - netRestWithData.length,
        }
      : null

    await saveTrainingRecord(
      client,
      {
        userId: sanitizedEntry.userId!,
        id: sanitizedEntry.id!,
        completedAt: sanitizedEntry.completedAt!,
        totalVolume: sanitizedEntry.totalVolume,
        qualityScore: sanitizedEntry.qualityScore ?? null,
        userRating: sanitizedEntry.userRating ?? null,
        painLog,
        readinessCheckIn: sanitizedEntry.readinessCheckIn ?? null,
        repDeviation,
        weightDeviation,
        netRest,
        exercises: (sanitizedEntry.exercises ?? []).map((e) => ({
          exerciseId: e.exerciseId ?? '',
          exerciseName: e.exerciseName ?? '',
          sets: e.sets ?? [],
          pain: e.pain,
          volume: e.volume,
          nextRecommendedWeight: e.nextRecommendedWeight,
          progressionType: e.progressionType ?? 'hold',
          progressionReason: e.progressionReason ?? '',
          muscleGroup: libraryMap.get(e.exerciseId ?? '')?.muscleGroup ?? '',
        })) as unknown as WorkoutHistoryEntry['exercises'],
      },
      coachStateForRecord as unknown as Parameters<typeof saveTrainingRecord>[2],
      {
        exercises: (sanitizedEntry.exercises ?? []).map((e) => {
          const lib = libraryMap.get(e.exerciseId ?? '')
          return {
            exerciseId: e.exerciseId ?? '',
            exerciseName: e.exerciseName ?? '',
            muscleGroup: lib?.muscleGroup ?? '',
            setsCount: (e.sets ?? []).length,
            repMin: lib?.repMin ?? 0,
            repMax: lib?.repMax ?? 0,
            targetWeight: e.nextRecommendedWeight ?? 0,
          }
        }),
        lowReadiness,
        loadPolicy,
        // Issue #108: capture decision source and changes
        source: coachPlan?.source ?? 'rules',
        changes,
      },
      {
        age: userProfileForRecord.age ?? null,
        goal: userProfileForRecord.goal || undefined,
        level: userProfileForRecord.level || undefined,
        workoutsPerWeek: userProfileForRecord.workoutsPerWeek || undefined,
      },
      // Issue #108: pass analysis result
      analysisResult,
    )
  } catch (err) {
    console.error('saveTrainingRecord (non-fatal):', (err as Error).message)
  }

  // Issue #94: invalidate cached progress_analysis and program_review for
  // this user. Both are cached in the recommendations table (24h and weekly
  // respectively) but were never cleared on workout save — the user could
  // finish a workout and then see an analysis that doesn't include it for
  // up to 24 hours. Non-fatal: if the delete fails the cache will still
  // expire by time, just stale in the interim.
  try {
    await client.query(
      `delete from public.recommendations
       where user_id = $1
         and recommendation_type in ('progress_analysis', 'program_review')`,
      [sanitizedEntry.userId],
    )
  } catch (err) {
    console.error('cache invalidation after save (non-fatal):', (err as Error).message)
  }

  // Фаза 1 (план развития): the per-set live coach caches profile/history per
  // user for the duration of a workout — a saved workout changes both.
  invalidateLiveCoachCache(sanitizedEntry.userId)

  return coachPlan
}

export function sanitizeWorkoutHistoryEntry(entry: WorkoutHistoryEntryInput): WorkoutHistoryEntryInput {
  let droppedSets = 0
  const beforeExerciseCount = (entry?.exercises ?? []).length
  const exercises = (entry?.exercises ?? [])
    .map((exercise) => {
      const beforeSetCount = (exercise.sets ?? []).length
      const sets: SanitizedSet[] = (exercise.sets ?? [])
        .filter(isValidCompletedSet)
        .map((set) => ({
          weight: roundGuardrailNumber(set.weight),
          prefilledWeight: typeof set.prefilledWeight === 'number' && set.prefilledWeight >= 0 && set.prefilledWeight <= 1000
            ? roundGuardrailNumber(set.prefilledWeight) : undefined,
          reps: roundGuardrailNumber(set.reps),
          // Issue #93: schema column is `integer`, so a fractional RPE (e.g.
          // 7.5 from a future slider) would fail the INSERT and roll back the
          // entire workout save. Round to integer; the validator already
          // guarantees 1 <= rpe <= 10.
          rpe: Math.round(roundGuardrailNumber(set.rpe)),
          completed: true as const,
          // Issue #165: validate client-side timestamp — invalid ISO → undefined
          performedAt: typeof set.performedAt === 'string' && !Number.isNaN(Date.parse(set.performedAt)) ? set.performedAt : undefined,
          // Issue #268: validate the same way — invalid ISO → undefined
          startedAt: typeof set.startedAt === 'string' && !Number.isNaN(Date.parse(set.startedAt)) ? set.startedAt : undefined,
        }))
      droppedSets += Math.max(0, beforeSetCount - sets.length)
      const volume = roundGuardrailNumber(sets.reduce((sum, set) => sum + set.weight * set.reps, 0))
      return {
        ...exercise,
        planned: null, // Назначение берём только из плана в БД.
        pain: Boolean(exercise.pain),
        sets,
        volume,
        nextRecommendedWeight: Math.max(0, roundGuardrailNumber(exercise.nextRecommendedWeight ?? sets[0]?.weight ?? 0)),
      }
    })
    .filter((exercise) => exercise.sets.length > 0)
  const droppedExercises = Math.max(0, beforeExerciseCount - exercises.length)

  if (droppedSets > 0 || droppedExercises > 0) {
    console.warn('WORKOUT_GUARDRAIL sanitized workout history entry', {
      sessionId: entry?.id ?? null,
      userId: entry?.userId ?? null,
      droppedExercises,
      droppedSets,
    })
  }

  // Issue #161: schema column is `integer check (1..5)`, so an out-of-range or
  // non-numeric rating would fail the INSERT and roll back the entire workout
  // save (same failure mode as the RPE guard above, issue #93). Unlike RPE we
  // don't clamp — rating is optional, and dropping a bad one is honest whereas
  // rounding 7 to 5 would invent an opinion the user never gave.
  const rating = Number(entry.userRating)
  const userRating = Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : null

  return {
    ...entry,
    exercises,
    userRating,
    totalVolume: roundGuardrailNumber(exercises.reduce((sum, exercise) => sum + Number(exercise.volume ?? 0), 0)),
  }
}

function isValidCompletedSet(set: WorkoutSetInput): boolean {
  if (set?.completed === false) return false
  const weight = Number(set?.weight)
  const reps = Number(set?.reps)
  const rpe = Number(set?.rpe)
  if (!Number.isFinite(weight) || weight < 0 || weight > 1000) return false
  if (!Number.isFinite(reps) || reps <= 0 || reps > 1000) return false
  if (!Number.isFinite(rpe) || rpe < 1 || rpe > 10) return false
  return true
}

function roundGuardrailNumber(value: unknown): number {
  return Number(Number(value).toFixed(1))
}

// Issue #163: build pain_log object from exercise entries with pain details.
// Returns a record keyed by exerciseId, or null if no exercise has pain data.
// Локация и флаги приходят из браузера, поэтому в jsonb уезжает только то,
// что есть в общем словаре (shared/painChannel) — как с RPE (#93) и оценкой
// (#161), мусор отбрасываем, а не сохраняем «на всякий случай».
function buildPainLog(exercises: ExerciseEntryInput[]): PainLog | null {
  const log: PainLog = {}
  for (const exercise of exercises) {
    if (!exercise.pain && !exercise.painLocation && exercise.painIntensity === undefined && !exercise.redFlags?.length) continue
    const entry: PainLogEntry = { pain: Boolean(exercise.pain) }
    if (exercise.painLocation && PAIN_ZONE_IDS.includes(exercise.painLocation)) {
      entry.painLocation = exercise.painLocation
    }
    const intensity = Number(exercise.painIntensity)
    if (Number.isFinite(intensity) && intensity >= 0 && intensity <= 10) {
      entry.painIntensity = Math.round(intensity)
    }
    const redFlags = (exercise.redFlags ?? []).filter((flag) => RED_FLAG_IDS.includes(flag))
    if (redFlags.length > 0) entry.redFlags = redFlags
    log[exercise.exerciseId ?? exercise.exerciseName ?? 'unknown'] = entry
  }
  return Object.keys(log).length > 0 ? log : null
}

// Фаза 2Б.1 (план развития): отметка «выполнено» — фундамент детекции
// пропусков. Тренировки, стартованные из плана, несут workoutDayId =
// planned_workouts.id (см. plannedWorkoutService: workoutDay.id = r.id) —
// прямой матч. Но при старте программного дня (таб «Зал») или «Вне плана»
// id не совпадает — тогда фолбэк: закрываем запланированную тренировку на
// дату фактической (пользователь потренировался — план на этот день выполнен,
// даже если содержимое отличалось).
// Issue #162: предписания запланированной тренировки (подходы и диапазон
// повторов) для оценки качества. Тренировка ищется тем же способом, что и в
// markPlannedWorkoutCompleted: сначала прямой матч по id планируемой
// тренировки, иначе — план на дату фактической. Ошибка или отсутствие плана
// не фатальны: тогда качество считается по усилию, без вклада выполнения.
async function attachPlannedPrescriptions(client: DbClient, entry: SanitizedEntry): Promise<void> {
  const exercises = entry.exercises ?? []
  if (!entry.userId || exercises.length === 0) return
  const completedDate = String(entry.completedAt ?? '').slice(0, 10)
  const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(completedDate)
  if (!entry.workoutDayId && !hasDate) return

  try {
    const result = await client.query(
      `select pwe.exercise_id, pwe.sets_count, pwe.rep_min, pwe.rep_max, pwe.target_weight, pwe.easing_reasons
       from public.planned_workout_exercises pwe
       join public.planned_workouts pw on pw.id = pwe.planned_workout_id
       where pw.user_id = $1
         and ($2::text is not null and pw.id = $2 or $3::boolean and pw.scheduled_date = $4::date)`,
      [entry.userId, entry.workoutDayId ?? null, hasDate, hasDate ? completedDate : null],
    )
    const rows = (result as { rows?: Array<Record<string, unknown>> }).rows ?? []
    if (rows.length === 0) return
    // Issue #267: targetWeight хранится здесь же (не в QualityPrescription —
    // тип shared/workoutQuality.ts не расширяем), чтобы расхождение весов
    // считалось из того же плана, что и предписания качества.
    // Issue #413: easing_reasons едут рядом с предписанием, чтобы попасть в
    // training_record для самоаудита (QualityPrescription не расширяем).
    const byCanonicalId = new Map<string, QualityPrescription & { targetWeight: number | null; easingReasons: string[] }>()
    for (const row of rows) {
      const key = canonicalExerciseId(String(row.exercise_id ?? ''))
      if (!key || byCanonicalId.has(key)) continue
      byCanonicalId.set(key, {
        setsCount: Number(row.sets_count),
        repMin: Number(row.rep_min),
        repMax: Number(row.rep_max),
        targetWeight: Number(row.target_weight) > 0 ? Number(row.target_weight) : null,
        easingReasons: Array.isArray(row.easing_reasons) ? row.easing_reasons.map(String) : [],
      })
    }
    for (const exercise of exercises) {
      const planned = byCanonicalId.get(canonicalExerciseId(String(exercise.exerciseId ?? '')))
      if (planned) {
        exercise.planned = planned
        exercise.assignedWeight = planned.targetWeight
        exercise.assignedEasingReasons = planned.easingReasons
      }
    }
  } catch (err) {
    // Не фатально — счёт качества деградирует до оценки по усилию.
    console.warn('attachPlannedPrescriptions (non-fatal):', err instanceof Error ? err.message : err)
  }
}

export async function markPlannedWorkoutCompleted(client: DbClient, entry: Pick<SanitizedEntry, 'userId' | 'workoutDayId' | 'completedAt'>): Promise<void> {
  if (!entry?.userId) return
  if (entry.workoutDayId) {
    const byId = await client.query(
      `update public.planned_workouts
       set status = 'completed',
           updated_at = now()
       where id = $1
         and user_id = $2
         and status in ('planned', 'generated', 'moved')
       returning id`,
      [entry.workoutDayId, entry.userId],
    )
    if ((byId.rows ?? []).length > 0) return
  }
  const completedDate = String(entry.completedAt ?? new Date().toISOString()).slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(completedDate)) return
  await client.query(
    `update public.planned_workouts
     set status = 'completed',
         updated_at = now()
     where user_id = $1
       and scheduled_date = $2::date
       and status in ('planned', 'generated', 'moved')`,
    [entry.userId, completedDate],
  )
}

// После закрытия храним только маркер без подходов. Общий ключ и условие
// ON CONFLICT сериализуют также POST и закрытие, пришедшие в обратном порядке.
async function closeDraft(client: DbClient, userId: string, day: string, closedAt?: string) {
  await client.query(
    `insert into public.workout_drafts as d (id, user_id, workout_day_id, active_exercise_index, payload, saved_at)
     values ($1,$2,$3,0,'{"closed":true}',coalesce($4::timestamptz, now()))
     on conflict (id) do update set active_exercise_index = 0, payload = excluded.payload, saved_at = excluded.saved_at
     where d.user_id = excluded.user_id and d.workout_day_id = excluded.workout_day_id
       and d.saved_at <= excluded.saved_at`,
    [`${userId}:${day}`, userId, day, closedAt ?? null],
  )
}

export async function saveWorkoutDraft(client: DbClient, draft: WorkoutDraft): Promise<string | null> {
  const userId = String(draft.userId ?? '')
  const workoutDayId = String(draft.workoutDayId ?? '')
  const id = `${userId}:${workoutDayId}`
  const savedAt = new Date(draft.savedAt ?? Date.now())
  if (!userId || !workoutDayId || !draft.logs || !Number.isFinite(savedAt.getTime())) {
    throw Object.assign(new Error('Invalid workout draft'), { statusCode: 400 })
  }
  const result = await client.query(
    `insert into public.workout_drafts as d (id, user_id, workout_day_id, active_exercise_index, payload, saved_at)
     values ($1,$2,$3,$4,$5,$6)
     on conflict (id) do update set
       active_exercise_index = excluded.active_exercise_index, payload = excluded.payload, saved_at = excluded.saved_at
     where d.user_id = excluded.user_id and d.workout_day_id = excluded.workout_day_id
       and (d.saved_at < excluded.saved_at or (d.saved_at = excluded.saved_at and d.payload = excluded.payload))`,
    [id, userId, workoutDayId, Number(draft.activeExerciseIndex) || 0, { ...draft, closed: false }, savedAt.toISOString()],
  )
  return result.rowCount ? id : null
}

export async function loadActiveWorkoutDraft(client: DbClient, userId: string, day?: string): Promise<WorkoutDraft | null> {
  if (!userId) return null
  const result = await client.query(
    `select id, user_id, workout_day_id, active_exercise_index, payload, saved_at
     from public.workout_drafts
     where user_id = $1 and case when $2::text is null then payload->>'closed' is distinct from 'true'
                               else workout_day_id = $2 end
     order by saved_at desc limit 1`,
    [userId, day ?? null],
  )
  const row = result.rows[0] as unknown as WorkoutDraftRow | undefined
  if (!row) return null
  return {
    ...(row.payload ?? {}),
    id: row.id,
    userId: row.user_id,
    workoutDayId: row.workout_day_id,
    activeExerciseIndex: Number(row.active_exercise_index) || 0,
    savedAt: (row.saved_at as Date)?.toISOString?.() ?? row.saved_at,
  }
}

export async function deleteWorkoutDraft(client: DbClient, id: string, closedAt?: string): Promise<boolean> {
  // При отмене до первого POST канонический id уже известен клиенту.
  const separator = id.indexOf(':')
  if (closedAt && separator > 0 && separator < id.length - 1) {
    const userId = assertAllowedRowOwner({ user_id: id.slice(0, separator) })
    if (!Number.isFinite(Date.parse(closedAt))) throw Object.assign(new Error('Invalid closedAt'), { statusCode: 400 })
    await closeDraft(client, userId, id.slice(separator + 1), closedAt)
    return true
  }
  const current = await client.query('select user_id from public.workout_drafts where id = $1', [id])
  if (current.rowCount === 0) return false
  assertAllowedRowOwner(current.rows[0])
  await client.query(
    `update public.workout_drafts set payload = '{"closed":true}', active_exercise_index = 0,
       saved_at = greatest(saved_at, now()) where id = $1`, [id],
  )
  return true
}

// Type re-export for consumers
import type { SafeCoachPlan } from '../coachPlanner.js'
