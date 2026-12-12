// Issue #67 (#36 decomposition): all `any` replaced with concrete types.
import pg from 'pg'
import { nonFatal, type DbClient } from '../dbClient.js'
import { computeCoachState } from '../coachState.js'
import { computeCoachMemory } from '../coachMemory.js'
import { buildGeneratedPlannedWorkout } from '../plannedWorkoutGenerator.js'
import { dateToDateOnly, groupBy, nextPlannedDatesFromProfile, normalizeProgramExercise, resolveSessionAnchor, type NormalizedProgramExercise } from '../utils.js'
import {
  loadExerciseLibrary,
  loadLatestAppliedAddDeload,
  loadPullUpEligibility,
  loadRecentHistory,
  loadUserProfile,
  loadUserWorkoutDays,
} from './programService.js'
import { formatWeight } from '../../shared/format.js'
import { isTimedExerciseName } from '../../shared/muscleGroups.js'
import { loadLongTermMemoryBlock } from '../coachLongTermMemory.js'
import { formatWeeklyVolumeForPrompt, loadWeeklyVolumeStatus, type WeeklyVolumeStatus } from '../weeklyVolumeTargets.js'

interface PlannedExerciseRow {
  planned_workout_id: string
  planned_exercise_id: string
  id: string
  name: string
  muscle_group: string
  instruction: string
  common_mistakes: string[] | null
  alternatives: string[] | null
  /** Issue #173: 'load' | 'assistance' из справочника. */
  weight_direction: string | null
  equipment: string | null
  sort_order: string | number
  sets_count: string | number
  rep_min: string | number
  rep_max: string | number
  target_weight: string | number
  weight_step: string | number
  rest_seconds: string | number
  coach_focus: string
  reason: string
}

interface PlannedWorkoutRow {
  id: string
  user_id: string
  scheduled_date: Date | string
  status: string
  source: string
  workout_day_id: string
  workout_day_name: string
  goal: string
  coach_reason: string
  readiness_snapshot: Record<string, unknown> | null
}

interface PlannedWorkout {
  id: string
  userId: string
  scheduledDate: string
  status: string
  source: string
  workoutDayId: string
  workoutDayName: string
  goal: string
  coachReason: string
  readinessSnapshot: Record<string, unknown>
  workoutDay: {
    id: string
    dayKey: string
    name: string
    label: string
    description: string
    exercises: Array<NormalizedProgramExercise & { plannedExerciseId: string }>
  }
}

interface CreateGeneratedPlannedWorkoutParams {
  userId: string
  scheduledDate: string
  source?: string
  previousGeneratedWorkouts?: Array<{ scheduledDate: string; exercises: unknown[] }>
}

interface RegeneratePlannedWorkoutParams {
  plannedWorkoutId: string
  userId: string
  scheduledDate: string
  // Issue #139: включить LLM-уточнение предписаний для этой тренировки.
  refineWithLlm?: boolean
  expected?: { version: string; draft_versions: string[] }
}

interface ReplacePlannedTrainingRangeParams {
  userId: string
  dates: string[]
  rangeStart: string
  rangeEnd: string
}

interface GeneratedWorkoutShape {
  scheduledDate: string
  workoutDayId: null
  workoutDayName: string
  goal: string
  coachReason: string
  readinessSnapshot: Record<string, unknown>
  exercises: Array<{
    exerciseId: string
    exerciseName: string
    setsCount: number
    repMin: number
    repMax: number
    targetWeight: number
    weightStep: number
    restSeconds: number
    intensityTarget: string
    coachFocus: string
    reason: string
    /** Issue #413: причины облегчения; накатывается в planned_workout_exercises.easing_reasons. */
    easingReasons?: string[]
  }>
}

interface LoadPlannedWorkoutsOptions {
  includePast?: boolean
  /**
   * Issue #219: окно дат для точечных выборок. Без него `limit` отрезает
   * выборку по возрастанию даты, то есть при длинной истории отдаёт САМЫЕ
   * СТАРЫЕ строки — свежие в результат не попадают вовсе.
   */
  from?: string
  to?: string
  limit?: number
}

/** Issue #219: окно ротации вокруг даты сессии (дни в обе стороны). */
const ROTATION_CONTEXT_DAYS = 7

export async function ensureDefaultPlannedWorkouts(client: DbClient, userId: string): Promise<void> {
  const existing = await client.query(
    `select
       count(*) filter (where status in ('planned','generated') and scheduled_date >= current_date)::int as future_count,
       count(*) filter (where scheduled_date = current_date)::int as today_count
     from public.planned_workouts
     where user_id = $1`,
    [userId],
  )
  const futureCount = Number(existing.rows[0]?.future_count ?? 0)
  if (futureCount > 0) return
  const todayCount = Number(existing.rows[0]?.today_count ?? 0)

  const [profile, workoutDays] = await Promise.all([
    loadUserProfile(client, userId),
    loadUserWorkoutDays(client, userId),
  ]) as unknown as [Record<string, unknown>, unknown[]]
  if (workoutDays.length === 0) return
  const dates = nextPlannedDatesFromProfile(profile, Math.max(1, Math.min(Number((profile as Record<string, unknown>).workoutsPerWeek) || 2, workoutDays.length)), { includeToday: todayCount === 0 })
  for (const scheduledDate of dates) {
    await createGeneratedPlannedWorkoutForDate(client, { userId, scheduledDate, source: 'auto' })
  }
}

export async function loadPlannedWorkouts(client: DbClient, userId: string, options: LoadPlannedWorkoutsOptions = {}): Promise<PlannedWorkout[]> {
  const includePast = Boolean(options.includePast)
  const workouts = await client.query(
    `select id, user_id, scheduled_date, status, source, workout_day_id, workout_day_name,
            goal, coach_reason, readiness_snapshot, created_at, updated_at
     from public.planned_workouts
     where user_id = $1
       and status <> 'cancelled'
       and ($2::boolean or scheduled_date >= current_date - interval '7 days')
       and ($3::date is null or scheduled_date >= $3::date)
       and ($4::date is null or scheduled_date <= $4::date)
     order by scheduled_date asc, created_at asc
     limit $5::int`,
    [userId, includePast, options.from ?? null, options.to ?? null, Math.max(1, Math.floor(options.limit ?? 20))],
  )
  const ids = workouts.rows.map((row) => String(row.id))
  if (ids.length === 0) return []
  const exercises = await client.query(
    `select pwe.planned_workout_id,
            pwe.id as planned_exercise_id,
            pwe.exercise_id as id,
            el.name,
            el.muscle_group,
            el.instruction,
            el.common_mistakes,
            el.alternatives,
            el.weight_direction,
            el.equipment,
            el.target_muscles,
            pwe.sort_order,
            pwe.sets_count,
            pwe.rep_min,
            pwe.rep_max,
            pwe.target_weight,
            pwe.weight_step,
            pwe.rest_seconds,
            pwe.coach_focus,
            pwe.reason
     from public.planned_workout_exercises pwe
     join public.exercise_library el on el.id = pwe.exercise_id
     where pwe.planned_workout_id = any($1)
     order by pwe.planned_workout_id, pwe.sort_order`,
    [ids],
  )
  const exercisesByWorkout = groupBy(exercises.rows as unknown as PlannedExerciseRow[], 'planned_workout_id')
  return workouts.rows.map((row) => {
    const r = row as unknown as PlannedWorkoutRow
    const scheduledDate = dateToDateOnly(r.scheduled_date as Date)
    return {
      id: r.id,
      userId: r.user_id,
      scheduledDate,
      status: r.status,
      source: r.source,
      workoutDayId: r.workout_day_id,
      workoutDayName: r.workout_day_name,
      goal: r.goal,
      coachReason: r.coach_reason,
      readinessSnapshot: r.readiness_snapshot ?? {},
      workoutDay: {
        id: r.id,
        dayKey: r.id,
        name: r.workout_day_name || 'Тренировка',
        label: scheduledDate,
        description: r.coach_reason || r.goal || '',
        exercises: (exercisesByWorkout.get(r.id) ?? []).map((exercise) => ({
          ...normalizeProgramExercise({
            ...exercise,
            program_day_id: r.id,
            program_exercise_id: exercise.planned_exercise_id,
            previous_text: '',
            today_goal: formatPlannedExerciseGoal(exercise),
          }),
          plannedExerciseId: exercise.planned_exercise_id,
        })),
      },
    }
  })
}

export function formatPlannedExerciseGoal(exercise: PlannedExerciseRow): string {
  const setsCount = Number(exercise.sets_count ?? 1)
  const repMin = Number(exercise.rep_min ?? 0)
  const repMax = Number(exercise.rep_max ?? repMin)
  const targetWeight = Number(exercise.target_weight ?? 0)
  const timed = isTimedExercise(exercise)
  const target = repMin === repMax ? String(repMin) : `${repMin}–${repMax}`
  if (timed) return Array.from({ length: setsCount }, () => `${target} сек`).join(' / ')
  if (targetWeight > 0) return Array.from({ length: setsCount }, () => `${formatWeight(targetWeight)}×${repMin}`).join(' / ')
  return Array.from({ length: setsCount }, () => target).join(' / ')
}

function isTimedExercise(exercise: { exercise_id?: string; id?: string; name?: string; muscle_group?: string; muscleGroup?: string }): boolean {
  // Issue #192: правило одно на сервер и клиент — shared/muscleGroups.
  return isTimedExerciseName(`${exercise.exercise_id ?? exercise.id ?? ''} ${exercise.name ?? ''} ${exercise.muscle_group ?? exercise.muscleGroup ?? ''}`)
}

export async function replacePlannedTrainingRange(client: DbClient, { userId, dates, rangeStart, rangeEnd }: ReplacePlannedTrainingRangeParams): Promise<void> {
  await client.query(
    `delete from public.planned_workouts
     where user_id = $1
       and scheduled_date between $2::date and $3::date
       and status in ('planned', 'generated', 'moved')`,
    [userId, rangeStart, rangeEnd],
  )
  const generatedInRange: Array<{ scheduledDate: string; exercises: unknown[] }> = []
  for (const scheduledDate of dates) {
    const plannedWorkout = await createGeneratedPlannedWorkoutForDate(client, { userId, scheduledDate, source: 'user', previousGeneratedWorkouts: generatedInRange })
    if (plannedWorkout?.workoutDay) generatedInRange.push({ scheduledDate, exercises: plannedWorkout.workoutDay.exercises ?? [] })
  }
}

export async function createGeneratedPlannedWorkoutForDate(client: DbClient, { userId, scheduledDate, source = 'coach', previousGeneratedWorkouts = [] }: CreateGeneratedPlannedWorkoutParams): Promise<PlannedWorkout | undefined> {
  const [profile, workoutDays, exerciseLibrary, history, latestAppliedAddDeloadAt, pullUpEligibility] = await Promise.all([
    loadUserProfile(client, userId),
    loadUserWorkoutDays(client, userId),
    loadExerciseLibrary(client),
    loadRecentHistory(client, userId),
    loadLatestAppliedAddDeload(client, userId),
    loadPullUpEligibility(client, userId),
  ])
  // Issue #223: момент сессии — не полдень, а привычное время тренировки
  // (иначе для вечернего графика разрыв «пятница → воскресенье» считается как
  // один день вместо двух и обычный день расписания уезжает в «Разгрузку»).
  const sessionAnchor = resolveSessionAnchor(scheduledDate, history)
  // Issue #444: назначенная агентом разгрузка делает пересобранные тренировки
  // недели разгрузочными — без этого новая неделя осталась бы обычной.
  const coachState = computeCoachState({ profile, workoutDays: workoutDays as unknown as NonNullable<Parameters<typeof computeCoachState>[0]>["workoutDays"], history, now: sessionAnchor, exerciseLibrary: exerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachState>[0]>["exerciseLibrary"], earlyDeloadAssignedAt: latestAppliedAddDeloadAt })
  const enrichedExerciseLibrary = enrichExerciseLibraryWithWorkoutDays(exerciseLibrary, workoutDays)
  const coachMemory = computeCoachMemory({ profile, exerciseLibrary: enrichedExerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachMemory>[0]>["exerciseLibrary"], history, coachState, now: sessionAnchor })
  // Issue #166: сессия планируется под остаток недельной цели по группам.
  // Оба чтения необязательные и идут внутри транзакции создания — только через
  // nonFatal, иначе их сбой роняет сам insert (см. комментарий в dbClient).
  const weeklyVolume = await nonFatal(client, 'weeklyVolume', () => loadWeeklyVolumeStatus(client, userId, { history, now: sessionAnchor }), {} as Record<string, WeeklyVolumeStatus>)
  const longTermMemory = await nonFatal(client, 'longTermMemory', () => loadLongTermMemoryBlock(client, userId), '')
  // Issue #219: генерация отдельного дня (тап по календарю) шла с пустым
  // контекстом ротации — детерминированный генератор с одинаковыми входами
  // выдавал двум соседним дням один и тот же состав. Контекст читаем из БД и
  // дополняем уже сгенерированными в этом же прогоне (недельный план): они
  // свежее строк в БД, поэтому идут первыми.
  const storedContext = await nonFatal(client, 'rotationContext', () => loadPreviousGeneratedWorkoutContext(client, { userId, scheduledDate }), [] as Array<{ scheduledDate: string; exercises: unknown[] }>)
  const rotationContext = [...previousGeneratedWorkouts, ...storedContext]
  const generated = await buildGeneratedPlannedWorkout({
    profile,
    scheduledDate,
    coachState,
    coachMemory,
    exerciseLibrary: enrichedExerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachMemory>[0]>['exerciseLibrary'],
    history,
    pullUpEligibility,
    previousGeneratedWorkouts: rotationContext as unknown as NonNullable<Parameters<typeof buildGeneratedPlannedWorkout>[0]>['previousGeneratedWorkouts'],
    longTermMemory: [longTermMemory, formatWeeklyVolumeForPrompt(weeklyVolume)].filter(Boolean).join('\n'),
    weeklyVolume,
  })
  const id = `planned-${userId}-${scheduledDate}-${Date.now()}`
  await insertGeneratedPlannedWorkout(client, { id, userId, generated, source })
  // Issue #219: выборка сужена до самого дня — общий список обрезан по limit и
  // при длинной истории только что созданной тренировки в нём может не быть.
  return (await loadPlannedWorkouts(client, userId, { includePast: true, from: scheduledDate, to: scheduledDate })).find((workout) => workout.id === id)
}

// Фаза 2Б.3 (план развития): каскадная перегенерация будущих тренировок.
// После сохранения тренировки, обнаружения пропуска или переноса даты все
// будущие сгенерированные тренировки пересобираются по порядку дат — каждая
// видит фактическую историю и уже перегенерированные предыдущие (тот же
// принцип цепочки, что в replaceCalendarWeek).
//
// Issue #219: раньше каскад пропускал строки с source='user'. Ручного
// составления тренировки в приложении нет: 'user' означает лишь «сгенерирована
// по действию пользователя» (тап по дню, недельный план), состав всё равно
// собран генератором. Из-за фильтра такой день не пересобирался после переноса
// соседней тренировки и оставался с прежним составом.
//
// Issue #169: `limit` сужает каскад до N ближайших. После сохранения
// тренировки вызывающий передаёт limit=1: если между двумя тренировками
// меняются веса, состав и группы во всех будущих сессиях сразу, отклик не
// атрибутируется — меняется не одна переменная, а десяток. Дальние сессии
// пересобираются при недельном планировании (replacePlannedTrainingRange).
export async function cascadeRegenerateFutureWorkouts(
  client: DbClient,
  { userId, horizonDays = 14, limit = Number.POSITIVE_INFINITY }: { userId: string; horizonDays?: number; limit?: number },
): Promise<number> {
  const future = await client.query(
    `select id, scheduled_date, source, xmin::text as version,
            array(select d.xmin::text from public.workout_drafts d
                  where d.user_id = $1 and d.workout_day_id = pw.id order by d.id) as draft_versions
     from public.planned_workouts pw
     where user_id = $1
       and status in ('planned', 'generated', 'moved')
       and scheduled_date >= current_date
       and scheduled_date <= current_date + ($2 || ' days')::interval
     order by scheduled_date asc`,
    [userId, String(Math.max(1, Math.floor(horizonDays)))],
  )
  let regenerated = 0
  // Issue #139: LLM-уточнение включаем только для ближайшей (первой по дате)
  // тренировки — она следующая для пользователя. Остальные остаются
  // детерминированными, чтобы не делать N синхронных LLM-вызовов после save.
  let llmSlotUsed = false
  const targets = (future.rows as Array<{ id: unknown; scheduled_date: unknown; version: string; draft_versions: string[] }>)
    .slice(0, Math.max(0, limit))
  for (const row of targets) {
    const scheduledDate = dateToDateOnly(row.scheduled_date as Date)
    const refineWithLlm = !llmSlotUsed
    llmSlotUsed = true
    // Внешняя транзакция должна пережить ошибку даже на этапе чтения данных.
    const nested = !(client instanceof pg.Pool)
    if (nested) await client.query('savepoint regenerate_day')
    try {
      const changed = await regeneratePlannedWorkout(client, {
        plannedWorkoutId: String(row.id), userId, scheduledDate, refineWithLlm, expected: row,
      })
      if (nested) await client.query('release savepoint regenerate_day')
      if (changed) regenerated += 1
    } catch (err) {
      if (nested) {
        await client.query('rollback to savepoint regenerate_day')
        await client.query('release savepoint regenerate_day')
      }
      // Неудача одной тренировки не должна валить каскад целиком.
      console.error(`cascadeRegenerate ${String(row.id)} (non-fatal):`, err instanceof Error ? err.message : err)
    }
  }
  return regenerated
}

export async function regeneratePlannedWorkout(client: DbClient, { plannedWorkoutId, userId, scheduledDate, refineWithLlm = false, expected }: RegeneratePlannedWorkoutParams): Promise<boolean> {
  const [profile, workoutDays, exerciseLibrary, history, latestAppliedAddDeloadAt, pullUpEligibility] = await Promise.all([
    loadUserProfile(client, userId),
    loadUserWorkoutDays(client, userId),
    loadExerciseLibrary(client),
    loadRecentHistory(client, userId),
    loadLatestAppliedAddDeload(client, userId),
    loadPullUpEligibility(client, userId),
  ])
  // Issue #223: тот же якорь, что и при первой генерации — иначе перегенерация
  // считала бы готовность по другому моменту суток.
  const sessionAnchor = resolveSessionAnchor(scheduledDate, history)
  const coachState = computeCoachState({ profile, workoutDays: workoutDays as unknown as NonNullable<Parameters<typeof computeCoachState>[0]>["workoutDays"], history, now: sessionAnchor, exerciseLibrary: exerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachState>[0]>["exerciseLibrary"], earlyDeloadAssignedAt: latestAppliedAddDeloadAt })
  const previousGeneratedWorkouts = await loadPreviousGeneratedWorkoutContext(client, { userId, scheduledDate, excludeId: plannedWorkoutId })
  const enrichedExerciseLibrary = enrichExerciseLibraryWithWorkoutDays(exerciseLibrary, workoutDays)
  const coachMemory = computeCoachMemory({ profile, exerciseLibrary: enrichedExerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachMemory>[0]>["exerciseLibrary"], history, coachState, now: sessionAnchor })
  // Issue #166: сессия планируется под остаток недельной цели по группам.
  const weeklyVolume = await nonFatal(client, 'weeklyVolume', () => loadWeeklyVolumeStatus(client, userId, { history, now: sessionAnchor }), {} as Record<string, WeeklyVolumeStatus>)
  const longTermMemory = await nonFatal(client, 'longTermMemory', () => loadLongTermMemoryBlock(client, userId), '')
  const generated = await buildGeneratedPlannedWorkout({
    profile,
    scheduledDate,
    coachState,
    coachMemory,
    exerciseLibrary: enrichedExerciseLibrary as unknown as NonNullable<Parameters<typeof computeCoachMemory>[0]>['exerciseLibrary'],
    history,
    pullUpEligibility,
    previousGeneratedWorkouts: previousGeneratedWorkouts as unknown as NonNullable<Parameters<typeof buildGeneratedPlannedWorkout>[0]>['previousGeneratedWorkouts'],
    longTermMemory: [longTermMemory, formatWeeklyVolumeForPrompt(weeklyVolume)].filter(Boolean).join('\n'),
    refineWithLlm,
    weeklyVolume,
  })
  if (!generated.exercises?.length) throw new Error('Empty generated workout')

  // Фоновый вызов получает pool. Занимаем соединение только после генерации.
  const replace = async (tx: DbClient) => {
    const key = [plannedWorkoutId, userId]
    if (expected) {
      // Повторная проверка после ожидания блокировки. Другая пересборка,
      // завершение, перенос или новый ввод пользователя отменяют старый расчёт.
      const day = await tx.query(
        `select id from public.planned_workouts
         where id = $1 and user_id = $2 and scheduled_date = $3::date
           and status in ('planned','generated','moved') and xmin::text = $4 for update`,
        [...key, scheduledDate, expected.version],
      )
      if (!day.rowCount) return false
      const drafts = await tx.query(
        `select id, xmin::text as version, payload from public.workout_drafts
         where workout_day_id = $1 and user_id = $2 order by id for update`, key,
      )
      if (drafts.rows.length !== expected.draft_versions.length || drafts.rows.some((draft, index) =>
        draft.version !== expected.draft_versions[index] || hasDraftProgress(draft.payload),
      )) return false
      // Только проверенные строки: новый черновик между SELECT и DELETE не затрагиваем.
      if (drafts.rows.length) await tx.query(
        `delete from public.workout_drafts where workout_day_id = $1 and user_id = $2 and id = any($3)
           and payload->>'closed' is distinct from 'true'`,
        [...key, drafts.rows.map(d => d.id)],
      )
    } else {
      // Явная пересборка в транзакции вызывающего (#302).
      await tx.query(
        `delete from public.workout_drafts where workout_day_id = $1 and user_id = $2
           and payload->>'closed' is distinct from 'true'`, key,
      )
    }
    await tx.query('delete from public.planned_workout_exercises where planned_workout_id = $1', [plannedWorkoutId])
    await updateGeneratedPlannedWorkout(tx, { id: plannedWorkoutId, generated })
    return true
  }
  if (!(client instanceof pg.Pool)) return replace(client)
  const tx = await client.connect()
  try {
    await tx.query('begin')
    const changed = await replace(tx)
    await tx.query('commit')
    return changed
  } catch (error) {
    await tx.query('rollback')
    throw error
  } finally {
    tx.release()
  }
}

function hasDraftProgress(payload: unknown) {
  type Log = { pain?: boolean; sets?: { completed?: boolean; startedAt?: string; reps?: number }[] }
  const logs = (payload as { logs?: Record<string, Log> } | null)?.logs
  return Object.values(logs ?? {}).some(log =>
    log.pain || log.sets?.some(set => set.completed || set.startedAt || Number(set.reps) > 0),
  )
}

async function insertGeneratedPlannedWorkout(client: DbClient, { id, userId, generated, source }: { id: string; userId: string; generated: GeneratedWorkoutShape; source: string }): Promise<void> {
  await client.query(
    `insert into public.planned_workouts
     (id, user_id, scheduled_date, status, source, workout_day_id, workout_day_name, goal, coach_reason, readiness_snapshot)
     values ($1,$2,$3,'generated',$4,$5,$6,$7,$8,$9)`,
    [id, userId, generated.scheduledDate, ['user', 'auto'].includes(source) ? source : 'coach', generated.workoutDayId, generated.workoutDayName, generated.goal, generated.coachReason, generated.readinessSnapshot ?? {}],
  )
  await insertGeneratedPlannedExercises(client, id, generated.exercises)
}

async function updateGeneratedPlannedWorkout(client: DbClient, { id, generated }: { id: string; generated: GeneratedWorkoutShape }): Promise<void> {
  await client.query(
    `update public.planned_workouts
     set status = 'generated',
         source = 'coach',
         workout_day_id = $2,
         workout_day_name = $3,
         goal = $4,
         coach_reason = $5,
         readiness_snapshot = $6
     where id = $1`,
    [id, generated.workoutDayId, generated.workoutDayName, generated.goal, generated.coachReason, generated.readinessSnapshot ?? {}],
  )
  await insertGeneratedPlannedExercises(client, id, generated.exercises)
}

async function insertGeneratedPlannedExercises(client: DbClient, plannedWorkoutId: string, exercises: GeneratedWorkoutShape['exercises']): Promise<void> {
  for (const [index, exercise] of (exercises ?? []).entries()) {
    await client.query(
      `insert into public.planned_workout_exercises
       (id, planned_workout_id, exercise_id, sort_order, sets_count, rep_min, rep_max, target_weight, weight_step, rest_seconds, intensity_target, coach_focus, reason, easing_reasons)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        `${plannedWorkoutId}-${index + 1}-${exercise.exerciseId}`,
        plannedWorkoutId,
        exercise.exerciseId,
        index + 1,
        exercise.setsCount,
        exercise.repMin,
        exercise.repMax,
        exercise.targetWeight,
        exercise.weightStep,
        exercise.restSeconds,
        exercise.intensityTarget,
        exercise.coachFocus,
        exercise.reason,
        exercise.easingReasons ?? [],
      ],
    )
  }
}

/**
 * Issue #219: контекст ротации для даты сессии. Раньше читался общим
 * `loadPlannedWorkouts({ includePast: true })`: сортировка по возрастанию даты
 * с `limit 20` при истории длиннее 20 строк отдавала самые старые тренировки,
 * а свежие обрезала — ротация «застревала» на тренировке месячной давности, и
 * все дни получали один и тот же состав. Окно ±7 дней вокруг даты само
 * ограничивает выборку, поэтому обрезать по лимиту больше нечего.
 */
async function loadPreviousGeneratedWorkoutContext(client: DbClient, { userId, scheduledDate, excludeId = null }: { userId: string; scheduledDate: string; excludeId?: string | null }): Promise<Array<{ scheduledDate: string; exercises: unknown[] }>> {
  const plannedWorkouts = await loadPlannedWorkouts(client, userId, {
    includePast: true,
    from: shiftDateOnly(scheduledDate, -ROTATION_CONTEXT_DAYS),
    to: shiftDateOnly(scheduledDate, ROTATION_CONTEXT_DAYS),
    limit: 40,
  })
  return plannedWorkouts
    .filter((workout) => workout.id !== excludeId)
    .filter((workout) => ['planned', 'generated', 'moved', 'completed'].includes(workout.status))
    .filter((workout) => Math.abs(daysBetweenDateOnly(workout.scheduledDate, scheduledDate)) <= ROTATION_CONTEXT_DAYS)
    .sort((a, b) => String(a.scheduledDate).localeCompare(String(b.scheduledDate)))
    .map((workout) => ({
      scheduledDate: workout.scheduledDate,
      exercises: workout.workoutDay?.exercises ?? [],
    }))
}

/** Issue #219: сдвиг даты YYYY-MM-DD на N дней — границы окна ротации. */
function shiftDateOnly(dateOnly: string, days: number): string {
  const base = new Date(`${String(dateOnly).slice(0, 10)}T00:00:00.000Z`)
  if (Number.isNaN(base.getTime())) return String(dateOnly).slice(0, 10)
  base.setUTCDate(base.getUTCDate() + days)
  return base.toISOString().slice(0, 10)
}

function daysBetweenDateOnly(fromDate: unknown, toDate: unknown): number {
  const from = new Date(`${String(fromDate).slice(0, 10)}T00:00:00.000Z`)
  const to = new Date(`${String(toDate).slice(0, 10)}T00:00:00.000Z`)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return Number.POSITIVE_INFINITY
  return Math.round((to.getTime() - from.getTime()) / 86_400_000)
}

function enrichExerciseLibraryWithWorkoutDays(exerciseLibrary: unknown[], workoutDays: unknown[]): unknown[] {
  const programById = new Map<string, Record<string, unknown>>()
  for (const day of workoutDays ?? []) {
    const d = day as { exercises?: Array<{ id?: string; targetWeight?: number }> }
    for (const exercise of d.exercises ?? []) {
      if (!exercise?.id) continue
      const current = programById.get(exercise.id)
      if (!current || Number(exercise.targetWeight ?? 0) > Number(current.targetWeight ?? 0)) programById.set(exercise.id, exercise as unknown as Record<string, unknown>)
    }
  }
  return (exerciseLibrary ?? []).map((exercise) => {
    const e = exercise as { id?: string }
    const programExercise = e.id ? programById.get(e.id) : undefined
    if (!programExercise) return exercise
    return {
      ...(exercise as Record<string, unknown>),
      setsCount: (programExercise.setsCount as number) ?? (exercise as { setsCount?: number }).setsCount,
      repMin: (programExercise.repMin as number) ?? (exercise as { repMin?: number }).repMin,
      repMax: (programExercise.repMax as number) ?? (exercise as { repMax?: number }).repMax,
      targetWeight: Number(programExercise.targetWeight ?? (exercise as { targetWeight?: number }).targetWeight ?? 0),
      weightStep: (programExercise.weightStep as number) ?? (exercise as { weightStep?: number }).weightStep,
      restSeconds: (programExercise.restSeconds as number) ?? (exercise as { restSeconds?: number }).restSeconds,
      coachFocus: (programExercise.coachFocus as string) ?? (exercise as { coachFocus?: string }).coachFocus,
    }
  })
}
