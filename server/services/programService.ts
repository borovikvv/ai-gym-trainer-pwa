// Issue #67 (#36 decomposition): all `any` replaced with concrete types.
// Removed `// @ts-nocheck` pragma — the file now compiles under tsc.
import type { CoachState, WorkoutHistoryEntry } from '../../shared/types.js'
import { canonicalExerciseId } from '../../shared/exerciseIdentity.js'
import { ASSISTED_PULL_UP_ID, PULL_UP_ID, type PullUpEligibility } from '../../shared/pullUpProgression.js'
import { nonFatal, type DbClient } from '../dbClient.js'
import type { NormalizedProfile } from '../utils.js'
import { computeCoachState } from '../coachState.js'
import { computeCoachMemory } from '../coachMemory.js'
import { dayTemplate } from '../programTemplates.js'
import { groupBy, normalizeLibraryExercise, normalizeProfile, normalizeProgramExercise, normalizeSet } from '../utils.js'
import { assertAllowedRowOwner } from '../privateUsers.js'
import { loadVolumeLandmarkOverrides, saveVolumeLandmarkAdjustments } from '../volumeLandmarkOverrides.js'
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile } from '../../src/domain/estimatedOneRepMax.js'
import { syncBlockGoal } from '../mesocycleBlockGoal.js'
import { syncWeeklyVolumeTargets, type SyncWeeklyVolumeResult } from '../weeklyVolumeTargets.js'
import { applyMemoryUpdates, loadGoals } from '../coachLongTermMemory.js'
import { loadBodyWeightLog } from '../bodyWeightLog.js'

export async function loadProgramData(client: DbClient, allowedUserIds: string[]) {
  const [users, profileRows, dayRows, exerciseRows, libraryRows] = await Promise.all([
    client.query(`
      select id, name, initials, goal, streak
      from public.app_users
      where id = any($1)
      order by case id when 'vyacheslav' then 1 when 'oleg' then 2 else 99 end, created_at, id
    `, [allowedUserIds]),
    client.query(`
      select user_id, age, sex, height_cm, weight_kg, goal, level, workouts_per_week,
             target_workout_minutes, injuries, limitations, banned_exercises,
             preferred_exercises, equipment, training_days, preferences, notes
      from public.user_profiles
      where user_id = any($1)
    `, [allowedUserIds]),
    client.query(`
      select d.id, d.day_key, d.name, d.label, d.description, d.sort_order, p.user_id
      from public.program_days d
      join public.programs p on p.id = d.program_id
      left join public.user_profiles up on up.user_id = p.user_id
      where p.status = 'active'
        and p.user_id = any($1)
        and d.sort_order <= greatest(1, least(coalesce(up.workouts_per_week, 3), 7))
      order by p.user_id, d.sort_order
    `, [allowedUserIds]),
    client.query(`
      select
        d.id as program_day_id,
        pe.id as program_exercise_id,
        pe.exercise_id as id,
        el.name,
        el.muscle_group,
        el.instruction,
        el.common_mistakes,
        el.alternatives,
        el.weight_direction,
        el.equipment,
        el.target_muscles,
        pe.sort_order,
        pe.sets_count,
        pe.rep_min,
        pe.rep_max,
        pe.target_weight,
        pe.weight_step,
        pe.rest_seconds,
        pe.previous_text,
        pe.today_goal,
        pe.coach_focus
      from public.program_exercises pe
      join public.program_days d on d.id = pe.program_day_id
      join public.programs p on p.id = d.program_id
      left join public.user_profiles up on up.user_id = p.user_id
      join public.exercise_library el on el.id = pe.exercise_id
      where p.status = 'active'
        and p.user_id = any($1)
        and d.sort_order <= greatest(1, least(coalesce(up.workouts_per_week, 3), 7))
      order by d.id, pe.sort_order
    `, [allowedUserIds]),
    client.query(librarySql()),
  ])

  const exercisesByDay = groupBy(exerciseRows.rows.map(normalizeProgramExercise), 'program_day_id')
  return {
    users: users.rows,
    profiles: profileRows.rows.map(normalizeProfile),
    workoutDays: dayRows.rows.map((day) => ({
      id: String(day.id ?? ""),
      dayKey: String(day.day_key ?? ""),
      name: String(day.name ?? ""),
      label: String(day.label ?? ""),
      description: String(day.description ?? ""),
      userId: day.user_id,
      exercises: (exercisesByDay.get(String(day.id)) ?? []).map(({ program_day_id: _pdid, sort_order: _so, ...exercise }) => exercise),
    })),
    exerciseLibrary: libraryRows.rows.map(normalizeLibraryExercise),
  }
}

export async function updateUserProfile(client: DbClient, { userId, age, heightCm, weightKg, goal, level, workoutsPerWeek, targetWorkoutMinutes, injuries, equipment, trainingDays, preferredExercises, bannedExercises, preferences, notes }: {
  userId: string
  age?: number | null
  heightCm?: number | null
  weightKg?: number | null
  goal?: string
  level?: string
  workoutsPerWeek?: number
  targetWorkoutMinutes?: number
  injuries?: string[]
  equipment?: string[]
  trainingDays?: string[]
  preferredExercises?: string[]
  bannedExercises?: string[]
  preferences?: Record<string, unknown>
  notes?: string
}) {
  const result = await client.query(
    `insert into public.user_profiles
     (user_id, age, height_cm, weight_kg, goal, level, workouts_per_week,
      target_workout_minutes, injuries, equipment, training_days,
      preferred_exercises, banned_exercises, preferences, notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     on conflict (user_id) do update set
       age = excluded.age,
       height_cm = excluded.height_cm,
       weight_kg = excluded.weight_kg,
       goal = excluded.goal,
       level = excluded.level,
       workouts_per_week = excluded.workouts_per_week,
       target_workout_minutes = excluded.target_workout_minutes,
       injuries = excluded.injuries,
       equipment = excluded.equipment,
       training_days = excluded.training_days,
       preferred_exercises = excluded.preferred_exercises,
       banned_exercises = excluded.banned_exercises,
       preferences = excluded.preferences,
       notes = excluded.notes,
       updated_at = now()
     returning user_id`,
    [
      userId, age, heightCm, weightKg, goal, level, workoutsPerWeek,
      targetWorkoutMinutes, injuries, equipment, trainingDays,
      preferredExercises, bannedExercises, JSON.stringify(preferences), notes,
    ],
  )
  return result.rows[0]
}

export async function updateProgramExercise(client: DbClient, { id, exerciseId, setsCount, repMin, repMax, targetWeight, weightStep, restSeconds, coachFocus, todayGoal }: {
  id: string
  // Issue #442: swap_exercise меняет само упражнение слота и цель дня.
  exerciseId?: string
  setsCount?: number
  repMin?: number
  repMax?: number
  targetWeight?: number
  weightStep?: number
  restSeconds?: number
  coachFocus?: string
  todayGoal?: string
}) {
  const owner = await client.query(
    `select p.user_id
     from public.program_exercises pe
     join public.program_days d on d.id = pe.program_day_id
     join public.programs p on p.id = d.program_id
     where pe.id = $1`,
    [id],
  )
  if (owner.rowCount === 0) return null
  assertAllowedRowOwner(owner.rows[0])

  // Issue #420: apply/revert adjust_volume меняют только число подходов. Раньше
  // UPDATE писал все колонки напрямую: непереданные поля приезжали как NULL и
  // роняли NOT NULL rep_min/rep_max на реальной схеме. coalesce делает
  // обновление частичным — PATCH из programRoutes по-прежнему присылает все
  // восемь полей и перезаписывает их полностью.
  const result = await client.query(
    `update public.program_exercises
     set sets_count = coalesce($2, sets_count),
         rep_min = coalesce($3, rep_min),
         rep_max = coalesce($4, rep_max),
         target_weight = coalesce($5, target_weight),
         weight_step = coalesce($6, weight_step),
         rest_seconds = coalesce($7, rest_seconds),
         coach_focus = coalesce($8, coach_focus),
         exercise_id = coalesce($9, exercise_id),
         today_goal = coalesce($10, today_goal)
     where id = $1
     returning id`,
    [id, setsCount, repMin, repMax, targetWeight, weightStep, restSeconds, coachFocus, exerciseId, todayGoal],
  )
  return result.rows[0] ?? null
}

export async function ensureProgramMatchesWorkoutFrequency(client: DbClient, userId: string, workoutsPerWeek: number) {
  const targetDays = Math.max(1, Math.min(Number(workoutsPerWeek) || 3, 4))
  const programResult = await client.query(
    `select id from public.programs where user_id = $1 and status = 'active' order by updated_at desc limit 1`,
    [userId],
  )
  const programId = String(programResult.rows[0]?.id ?? '')
  if (!programId) return

  for (let sortOrder = 1; sortOrder <= targetDays; sortOrder += 1) {
    const template = dayTemplate(sortOrder, targetDays)
    if (!template) continue
    const dayKey = String(template.dayKey)
    const dayId = `${programId}-${dayKey}`
    const existingDay = await client.query('select id from public.program_days where id = $1', [dayId])
    await client.query(
      `insert into public.program_days (id, program_id, day_key, name, label, description, sort_order)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (id) do nothing`,
      [dayId, programId, template.dayKey, template.name, template.label, template.description, sortOrder],
    )

    const exerciseCount = (existingDay.rowCount ?? 0) > 0
      ? await client.query('select count(*)::int as count from public.program_exercises where program_day_id = $1', [dayId])
      : { rows: [{ count: 0 }] }
    if (Number(exerciseCount.rows[0]?.count ?? 0) > 0) continue

    for (const [exerciseId, exerciseSortOrder, setsCount, repMin, repMax, targetWeight, weightStep, restSeconds, previousText, todayGoal, coachFocus] of template.exercises) {
      const exerciseExists = await client.query('select 1 from public.exercise_library where id = $1', [exerciseId])
      if (exerciseExists.rowCount === 0) continue
      await client.query(
        `insert into public.program_exercises
         (id, program_day_id, exercise_id, sort_order, sets_count, rep_min, rep_max, target_weight, weight_step, rest_seconds, previous_text, today_goal, coach_focus)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         on conflict (id) do nothing`,
        [`${dayId}-${exerciseId}`, dayId, exerciseId, exerciseSortOrder, setsCount, repMin, repMax, targetWeight, weightStep, restSeconds, previousText, todayGoal, coachFocus],
      )
    }
  }
}

export async function loadUserProfile(client: DbClient, userId: string): Promise<NormalizedProfile> {
  const result = await client.query(
    `select user_id, age, sex, height_cm, weight_kg, goal, level, workouts_per_week,
            target_workout_minutes, injuries, limitations, banned_exercises, preferred_exercises,
            equipment, training_days, preferences, notes
     from public.user_profiles where user_id = $1`,
    [userId],
  )
  return result.rows[0] ? normalizeProfile(result.rows[0]) : ({ userId, workoutsPerWeek: 3, trainingDays: [] } as unknown as NormalizedProfile)
}

export async function loadUserWorkoutDays(client: DbClient, userId: string): Promise<unknown[]> {
  const days = await client.query(
    `select d.id, d.day_key, d.name, d.label, d.description, d.sort_order
     from public.program_days d
     join public.programs p on p.id = d.program_id
     left join public.user_profiles up on up.user_id = p.user_id
     where p.user_id = $1 and p.status = 'active'
       and d.sort_order <= greatest(1, least(coalesce(up.workouts_per_week, 3), 7))
     order by d.sort_order`,
    [userId],
  )
  const exercises = await client.query(
    `select d.id as program_day_id,
            pe.id as program_exercise_id,
            pe.exercise_id as id,
            el.name,
            el.muscle_group,
            el.instruction,
            el.common_mistakes,
            el.alternatives,
            el.weight_direction,
            el.equipment,
            pe.sort_order,
            pe.sets_count,
            pe.rep_min,
            pe.rep_max,
            pe.target_weight,
            pe.weight_step,
            pe.rest_seconds,
            pe.previous_text,
            pe.today_goal,
            pe.coach_focus
     from public.program_exercises pe
     join public.program_days d on d.id = pe.program_day_id
     join public.programs p on p.id = d.program_id
     left join public.user_profiles up on up.user_id = p.user_id
     join public.exercise_library el on el.id = pe.exercise_id
     where p.user_id = $1 and p.status = 'active'
       and d.sort_order <= greatest(1, least(coalesce(up.workouts_per_week, 3), 7))
     order by d.sort_order, pe.sort_order`,
    [userId],
  )
  const exercisesByDay = groupBy(exercises.rows.map(normalizeProgramExercise), 'program_day_id')
  return days.rows.map((day: Record<string, unknown>) => ({
    id: String(day.id ?? ""),
    dayKey: String(day.day_key ?? ""),
    name: String(day.name ?? ""),
    label: String(day.label ?? ""),
    description: String(day.description ?? ""),
    sortOrder: Number(day.sort_order),
    exercises: (exercisesByDay.get(String(day.id)) ?? []).map(({ program_day_id: _pdid, sort_order, ...exercise }) => ({
      ...exercise,
      exerciseId: exercise.id,
      sortOrder: sort_order,
    })),
  }))
}

export async function loadExerciseLibrary(client: DbClient): Promise<unknown[]> {
  const result = await client.query(librarySql())
  return result.rows.map(normalizeLibraryExercise)
}

/**
 * Issue #171: метаданные движения для одного упражнения. Клиент присылает в
 * /coach/next-set только id, имя и диапазоны — по ним нельзя понять, осевое ли
 * это свободновесное движение. Справочник читается на сервере: признак, от
 * которого зависят ограничения, не должен приходить из клиентского payload.
 * Отдельный запрос вместо loadExerciseLibrary — на каждый подход читать весь
 * справочник незачем.
 */
export async function loadExerciseMovementMeta(
  client: DbClient,
  exerciseId: string,
): Promise<{ equipment: string | null; exerciseType: string | null; movementPattern: string | null } | null> {
  const result = await client.query(
    `select equipment, exercise_type, movement_pattern
     from public.exercise_library where id = $1`,
    [exerciseId],
  )
  const row = result.rows[0]
  if (!row) return null
  return {
    equipment: (row.equipment as string | null) ?? null,
    exerciseType: (row.exercise_type as string | null) ?? null,
    movementPattern: (row.movement_pattern as string | null) ?? null,
  }
}

export async function loadRecentHistory(client: DbClient, userId: string, before?: string) {
  // Issue #74: limit was 8, which dropped the oldest workout in a 4-week
  // mesocycle cycle when the user trained 3x/week (3*4=12 workouts per cycle).
  // This caused computeMesocycleState to see fewer week buckets than actually
  // exist, shifting weekInCycle back by 1 (e.g. 3/4 instead of 4/4).
  // Increased to 16 to cover a full cycle + buffer.
  // Issue #175: readiness_check_in нужен как сигнал самочувствия при
  // диагностике перегрузки. Он же оживляет признак «крепатура не уходит» в
  // недельных целях объёма (#166), который до этого читал всегда пустое поле.
  const sessions = await client.query(
    `select id, user_id, workout_day_id, workout_day_name, completed_at, total_volume, readiness_check_in
     from public.workout_sessions
     where user_id = $1${before ? ' and completed_at < $2::timestamptz' : ''}
     order by completed_at desc
     limit 16`,
    before ? [userId, before] : [userId],
  )
  const sessionIds = sessions.rows.map((row) => String(row.id))
  if (sessionIds.length === 0) return []
  const [sets, progressions] = await Promise.all([
    client.query(
      `select session_id, exercise_id, exercise_name, set_index, weight, reps, rpe, completed, pain
       from public.workout_sets where session_id = any($1) order by session_id, exercise_id, set_index`,
      [sessionIds],
    ),
    client.query(
      `select session_id, exercise_id, exercise_name, recommended_weight, progression_type, reason
       from public.progression_events where session_id = any($1)`,
      [sessionIds],
    ),
  ])
  // Issue #484: объём групп берёт классификацию из справочника, включая
  // упражнения, записанные под суффиксами замен.
  const canonicalIds = [...new Set(sets.rows.map((row) => canonicalExerciseId(String(row.exercise_id ?? ''))))].filter(Boolean)
  const library = canonicalIds.length > 0
    ? await client.query('select id, muscle_group from public.exercise_library where id = any($1)', [canonicalIds])
    : { rows: [] }
  const muscleGroups = new Map(library.rows.map((row) => [String(row.id), String(row.muscle_group ?? '')]))
  const setsBySession = groupBy(sets.rows, 'session_id')
  const progressionsBySession = groupBy(progressions.rows, 'session_id')
  return sessions.rows.map((row) => {
    const progressionsByExercise = new Map((progressionsBySession.get(String(row.id)) ?? []).map((item) => [item.exercise_id, item]))
    const setsByExercise = groupBy(setsBySession.get(String(row.id)) ?? [], 'exercise_id')
    return {
      id: String(row.id ?? ""),
      userId: String(row.user_id ?? ""),
      workoutDayId: String(row.workout_day_id ?? ""),
      workoutDayName: String(row.workout_day_name ?? ""),
      completedAt: String((row.completed_at as Date)?.toISOString?.() ?? row.completed_at ?? ""),
      totalVolume: Number(row.total_volume),
      readinessCheckIn: (row.readiness_check_in ?? null) as WorkoutHistoryEntry['readinessCheckIn'],
      exercises: [...setsByExercise.entries()].map(([exerciseId, exerciseSets]) => {
        const progression = progressionsByExercise.get(exerciseId) ?? {}
        const muscleGroup = muscleGroups.get(canonicalExerciseId(exerciseId))
        return {
          exerciseId,
          exerciseName: String(progression.exercise_name ?? exerciseSets[0]?.exercise_name ?? exerciseId),
          ...(muscleGroup ? { muscleGroup } : {}),
          pain: exerciseSets.some((set) => Boolean(set.pain)),
          sets: exerciseSets.map(normalizeSet),
          nextRecommendedWeight: Number(progression.recommended_weight ?? exerciseSets[0]?.weight ?? 0),
          progressionType: String(progression.progression_type ?? 'hold'),
          progressionReason: String(progression.reason ?? ''),
        }
      }),
    }
  }) as unknown as WorkoutHistoryEntry[]
}

/** Issue #486: допуск к подтягиваниям вычисляется по всей истории этой пары. */
export async function loadPullUpEligibility(client: DbClient, userId: string): Promise<PullUpEligibility> {
  const exerciseIds = [ASSISTED_PULL_UP_ID, PULL_UP_ID]
  const { rows } = await client.query(
    `select w.exercise_id,
            bool_or(w.completed is true and w.weight = 0 and w.reps > 0) as has_zero
     from public.workout_sessions s
     join public.workout_sets w on w.session_id = s.id and w.user_id = s.user_id
     where s.user_id = $1
       and (w.exercise_id = any($2::text[]) or w.exercise_id like any($3::text[]))
     group by s.id, s.completed_at, w.exercise_id
     order by s.completed_at desc, s.id, w.exercise_id`,
    [userId, exerciseIds, exerciseIds.map((id) => `${id}-%`)],
  )
  const entries = rows.map((row) => ({
    exerciseId: canonicalExerciseId(String(row.exercise_id ?? '')),
    hasZero: row.has_zero === true,
  }))
  const latestAssisted = entries.find(({ exerciseId }) => exerciseId === ASSISTED_PULL_UP_ID)
  return {
    hasPullUpBaseline: entries.some(({ exerciseId, hasZero }) => (
      exerciseId === PULL_UP_ID || (exerciseId === ASSISTED_PULL_UP_ID && hasZero)
    )),
    assistedGraduated: latestAssisted?.hasZero ?? false,
  }
}

/**
 * Issue #444: момент последнего применённого агентом назначения разгрузки
 * (program_change_actions: change_type=add_deload, status=applied) либо null.
 * Мезоцикл превращает факт «назначено на этой неделе» в разгрузочную неделю.
 */
export async function loadLatestAppliedAddDeload(client: DbClient, userId: string): Promise<Date | null> {
  const result = await client.query(
    `select applied_at from public.program_change_actions
     where user_id = $1 and change_type = 'add_deload' and status = 'applied'
     order by applied_at desc limit 1`,
    [userId],
  )
  const value = result.rows[0]?.applied_at
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

export async function loadCoachStateForUser(client: DbClient, userId: string, now: Date = new Date(), sessionHistory?: WorkoutHistoryEntry[]): Promise<CoachState> {
  // Two-pass path: compute coachMemory first (which itself needs a first-pass
  // coachState), then recompute coachState with coachMemory available so the
  // mesocycle engine can use weeklyBalance.muscleSetCounts for early MRV
  // triggers. Without this, /coach/state and /coach/memory would return
  // inconsistent mesocycle state.
  const { coachState } = await loadCoachMemoryForUser(client, userId, now, sessionHistory)
  return coachState
}

// Для будущего дня календаря нужны те же входные данные, но без записи
// текущих целей, адаптации объёма или закрытия недель.
export async function loadCoachInputs(client: DbClient, userId: string, sessionHistory?: WorkoutHistoryEntry[]) {
  const [profile, workoutDays, exerciseLibrary, history, coachDecisionLogs, volumeLandmarkOverrides, latestAppliedAddDeloadAt] = await Promise.all([
    loadUserProfile(client, userId),
    loadUserWorkoutDays(client, userId),
    loadExerciseLibrary(client),
    sessionHistory ?? loadRecentHistory(client, userId),
    loadRecentCoachDecisionLogs(client, userId),
    loadVolumeLandmarkOverrides(client, userId),
    loadLatestAppliedAddDeload(client, userId),
  ])
  return { profile, workoutDays, exerciseLibrary, history, coachDecisionLogs, volumeLandmarkOverrides, latestAppliedAddDeloadAt }
}

export function computeCoachSnapshot(input: Awaited<ReturnType<typeof loadCoachInputs>>, now: Date) {
  const { profile, history, workoutDays, exerciseLibrary, coachDecisionLogs, volumeLandmarkOverrides, latestAppliedAddDeloadAt } = input
  // Build e1RM histories once — used by the adaptive volume engine to
  // detect strength trends per muscle group.
  // Issue #173: bodyWeightKg нужен для e1RM упражнений с помощью (гравитрон).
  const e1rmHistories = buildAllExerciseE1RMHistories(history, e1rmOptionsForProfile(profile))
  type StateInput = NonNullable<Parameters<typeof computeCoachState>[0]>
  const common = {
    profile, history, now, volumeLandmarkOverrides, e1rmHistories,
    workoutDays: workoutDays as StateInput['workoutDays'],
    exerciseLibrary: exerciseLibrary as StateInput['exerciseLibrary'],
    earlyDeloadAssignedAt: latestAppliedAddDeloadAt,
  }
  // Недельный баланс доступен только после первого прохода. Оба расчёта
  // используют один момент времени и одно назначение разгрузки (#444, #497).
  const coachMemory = computeCoachMemory({
    profile, history, now, coachDecisionLogs,
    exerciseLibrary: enrichLibraryForMemory(exerciseLibrary, workoutDays),
    coachState: computeCoachState(common),
  })
  const coachState = computeCoachState({ ...common, coachMemory })
  return { coachMemory, coachState, e1rmHistories }
}

export async function loadCoachMemoryForUser(client: DbClient, userId: string, now: Date = new Date(), sessionHistory?: WorkoutHistoryEntry[]) {
  const inputs = await loadCoachInputs(client, userId, sessionHistory)
  const { profile, history } = inputs
  const { coachMemory, coachState, e1rmHistories } = computeCoachSnapshot(inputs, now)
  // Persist any non-hold adjustment decisions to volume_landmark_overrides.
  // This updates lastAdjustmentIso so the 2-week cooldown applies next time.
  // Errors here are non-fatal — coach state is still returned.
  //
  // Все три блока ниже некритичны, но состояние тренера считается и внутри
  // транзакции сохранения тренировки: там простого try/catch мало — сбой
  // запроса убивает транзакцию целиком (см. nonFatal в dbClient).
  await nonFatal(client, 'volumeLandmarkOverrides', async () => {
    if (coachState.volumeAdjustmentLog && coachState.volumeAdjustmentLog.length > 0) {
      await saveVolumeLandmarkAdjustments(client, userId, coachState.volumeAdjustmentLog, now)
    }
  }, undefined)
  // Issue #174: цель блока — поставить новому блоку, сверить факт с ожиданием,
  // закрыть оценкой блок, который только что закончился. Сбой не фатален:
  // состояние тренера возвращается и без цели.
  const blockGoal = await nonFatal(
    client,
    'syncBlockGoal',
    async () => (await syncBlockGoalForUser(client, userId, { profile, history, e1rmHistories, coachState, now })).goal,
    null,
  )
  // Issue #166: недельные цели по группам — способ достичь цели блока. Ставим
  // цели текущей неделе и закрываем сверкой прошедшие. Тоже не фатально.
  const weeklyVolume = await nonFatal<SyncWeeklyVolumeResult | null>(
    client,
    'syncWeeklyVolumeTargets',
    () => syncWeeklyVolumeTargets(client, userId, { history, coachState, blockGoalId: blockGoal?.id ?? null, now }),
    null,
  )
  // profile / history / e1rmHistories are already computed here — expose them
  // so per-set live coach calls (liveCoachContext) don't re-query everything.
  return { coachMemory, coachState, profile, history, e1rmHistories, blockGoal, weeklyVolume }
}

/**
 * Issue #174: цель блока работает на долгосрочную цель пользователя (если та
 * задана), а её оценка по завершении блока попадает в долгосрочную память —
 * это то, что блок меняет в модели человека.
 */
async function syncBlockGoalForUser(
  client: DbClient,
  userId: string,
  input: {
    profile: NormalizedProfile
    history: WorkoutHistoryEntry[]
    e1rmHistories: ReturnType<typeof buildAllExerciseE1RMHistories>
    coachState: CoachState
    now: Date
  },
) {
  // Issue #175: ряд веса — единственный вход диагностики, которого нет в
  // истории тренировок. Сбой чтения не должен ронять цель блока.
  const [macroGoals, bodyWeightLog] = await Promise.all([
    loadGoals(client, userId, 'active').catch(() => []),
    loadBodyWeightLog(client, userId).catch(() => []),
  ])
  const result = await syncBlockGoal(client, userId, {
    profile: {
      age: input.profile?.age,
      level: input.profile?.level,
      // Issue #175: цель и план тренировок — входы диагнозов «энергетический
      // дефицит» и «проблема не в программе».
      goal: input.profile?.goal,
      workoutsPerWeek: input.profile?.workoutsPerWeek,
    },
    mesocycle: input.coachState.mesocycle,
    e1rmHistories: input.e1rmHistories,
    history: input.history,
    preferredExerciseId: macroGoals.find((goal) => goal.exerciseId)?.exerciseId ?? null,
    bodyWeightLog,
    now: input.now,
  })
  for (const outcome of result.closedOutcomes) {
    await applyMemoryUpdates(client, userId, [{ op: 'add', kind: 'load_response', content: outcome }], 'rules')
  }
  return result
}

export async function loadRecentCoachDecisionLogs(client: DbClient, userId: string) {
  const result = await client.query(
    `select session_id, body, source, created_at
     from public.recommendations
     where user_id = $1 and recommendation_type = 'coach_decision_log'
     order by created_at desc
     limit 6`,
    [userId],
  )
  return result.rows.map((row) => {
    const payload = parseDecisionLogBody(row.body)
    const decision = (payload?.decision ?? payload) as Record<string, unknown> | undefined
    return {
      sessionId: row.session_id ?? null,
      source: String(row.source ?? decision?.source ?? 'rules'),
      decisionType: (decision?.decisionType as string) ?? null,
      decisionSummary: String(decision?.summary ?? payload?.decisionSummary ?? ''),
      createdAt: row.created_at,
    }
  }).filter((row) => row.decisionSummary)
}

function enrichLibraryForMemory(exerciseLibrary: unknown[], workoutDays: unknown[]) {
  const byId = new Map<string, Record<string, unknown>>()
  for (const day of workoutDays ?? []) {
    const d = day as { exercises?: Array<{ id?: string } & Record<string, unknown>> }
    for (const exercise of d.exercises ?? []) {
      if (exercise?.id) byId.set(exercise.id, exercise)
    }
  }
  return (exerciseLibrary ?? []).map((exercise) => {
    const e = exercise as { id?: string } & Record<string, unknown>
    return { ...e, ...(byId.get(e.id ?? '') ?? {}) }
  })
}

function parseDecisionLogBody(body: unknown) {
  if (!body) return null
  if (typeof body === 'object') return body as Record<string, unknown>
  try {
    return JSON.parse(String(body)) as Record<string, unknown>
  } catch {
    return null
  }
}

export function librarySql() {
  return `
    select
      id,
      name,
      muscle_group,
      instruction,
      common_mistakes,
      alternatives,
      coalesce(default_sets_count, 3) as sets_count,
      coalesce(default_rep_min, 8) as rep_min,
      coalesce(default_rep_max, 12) as rep_max,
      coalesce(default_target_weight, 0) as target_weight,
      coalesce(default_weight_step, 2.5) as weight_step,
      coalesce(default_rest_seconds, 90) as rest_seconds,
      target_muscles,
      movement_pattern,
      equipment,
      exercise_type,
      difficulty_level,
      weight_direction
    from public.exercise_library
    order by muscle_group, name
  `
}
