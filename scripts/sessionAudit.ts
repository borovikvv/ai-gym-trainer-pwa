import { sessionRef, setRef } from '../server/lib/llmAuditScope.js'
import { getCanonicalExerciseId } from '../shared/exerciseIdentity.js'
import { buildAllExerciseE1RMHistories, e1rmOptionsForProfile } from '../src/domain/estimatedOneRepMax.js'

export interface AuditSession {
  userId: string
  id: string
  completedAt: string
  age: number | null
  weightKg: number | null
  plan: Array<{ exerciseId: string; setsCount: number }> | null
  sets: Array<{ exerciseId: string; exerciseName: string; weight: number; reps: number; performedAt?: string }>
  body: string | null
}

// Окно по времени выполнения. Независимые подзапросы не перемножают подходы,
// назначения и версии записи. Привязка по одной лишь дате неоднозначна.
export async function loadAuditSessions(pool: {
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>
}, weeks: number): Promise<AuditSession[]> {
  const { rows } = await pool.query(`
    with sessions as (
      select id, user_id, workout_day_id, completed_at from public.workout_sessions
       where completed_at between now() - ($1 || ' weeks')::interval and now()
    ), records as (
      select distinct on (r.session_id) r.session_id, r.body
        from public.recommendations r
        join sessions s on s.id = r.session_id and s.user_id = r.user_id
       where r.recommendation_type = 'training_record'
       order by r.session_id, r.created_at desc, r.id desc
    )
    select s.id, s.user_id as "userId", s.completed_at as "completedAt",
           p.age, p.weight_kg::float8 as "weightKg", r.body,
           (select jsonb_agg(jsonb_build_object('exerciseId', e.exercise_id, 'setsCount', e.sets_count))
              from public.planned_workouts w
              join public.planned_workout_exercises e on e.planned_workout_id = w.id
             where w.id = s.workout_day_id and w.user_id = s.user_id) as plan,
           coalesce((select jsonb_agg(jsonb_build_object(
               'exerciseId', a.exercise_id, 'exerciseName', a.exercise_name, 'weight', a.weight,
               'reps', a.reps, 'performedAt', a.performed_at))
              from public.workout_sets a
             where a.session_id = s.id and a.user_id = s.user_id
               and a.completed and not a.skipped and a.reps > 0), '[]'::jsonb) as sets
      from sessions s
      left join records r on r.session_id = s.id
      left join public.user_profiles p on p.user_id = s.user_id`, [weeks])
  return (rows as AuditSession[]).map(row => ({ ...row, completedAt: new Date(row.completedAt).toISOString() }))
}

function weightEdits(body: string | null) {
  try {
    const edits = JSON.parse(body ?? '')?.outcome?.weightEdits
    if (Number.isSafeInteger(edits?.observed) && edits.observed > 0 &&
        Number.isSafeInteger(edits.changed) && edits.changed >= 0 && edits.changed <= edits.observed) {
      return edits as { observed: number; changed: number }
    }
  } catch { /* старые и повреждённые записи не дают наблюдения */ }
}

export function summarizeSessions(rows: AuditSession[]) {
  const refs = new Map<string, string | null>()
  const sessions = [...new Map(rows.map(row => [row.id, row])).values()]
  const completion = { sessions: 0, planned: 0, done: 0 }
  const manual = { sessions: 0, editedSessions: 0, changed: 0, observed: 0 }
  const trends = { up: 0, flat: 0, down: 0, insufficient_data: 0 }
  type History = Parameters<typeof buildAllExerciseE1RMHistories>[0]
  const users = new Map<string, { profile: AuditSession; history: History }>()
  let totalSets = 0

  for (const session of sessions) {
    const { userId, id, plan, sets } = session
    const ref = sessionRef(userId, id)
    if (ref) refs.set(ref, id)
    const exercises = new Map<string, History[number]['exercises'][number]>()
    for (const set of sets) {
      const key = setRef(userId, set.exerciseId, set.performedAt)
      if (key) refs.set(key, refs.has(key) && refs.get(key) !== id ? null : id)
      const exerciseId = getCanonicalExerciseId(set.exerciseId)
      if (!exercises.has(exerciseId)) exercises.set(exerciseId, { exerciseId, exerciseName: set.exerciseName, sets: [] })
      exercises.get(exerciseId)!.sets.push(set)
    }
    totalSets += sets.length
    if (!users.has(userId)) users.set(userId, { profile: session, history: [] })
    users.get(userId)!.history.push({ completedAt: session.completedAt, exercises: [...exercises.values()] })

    // decision.exercises в training_record описывает выполненные упражнения.
    // Только полный календарный план даёт знаменатель, включая пропущенные.
    if (plan?.length && plan.every(e => getCanonicalExerciseId(e.exerciseId) && Number.isSafeInteger(e.setsCount) && e.setsCount > 0)) {
      completion.sessions++
      const targets = new Map<string, number>()
      for (const item of plan) {
        const key = getCanonicalExerciseId(item.exerciseId)
        targets.set(key, (targets.get(key) ?? 0) + item.setsCount)
      }
      for (const [key, count] of targets) {
        completion.planned += count
        completion.done += Math.min(count, exercises.get(key)?.sets.length ?? 0)
      }
    }
    const edits = weightEdits(session.body)
    if (edits && edits.observed <= sets.length) {
      manual.sessions++
      if (edits.changed) manual.editedSessions++
      manual.changed += edits.changed
      manual.observed += edits.observed
    }
  }
  for (const { profile, history } of users.values()) {
    for (const exercise of buildAllExerciseE1RMHistories(history, e1rmOptionsForProfile(profile))) {
      trends[exercise.trend.direction]++
    }
  }
  return { sessions, refs, completion, manual, trends, totalSets }
}
