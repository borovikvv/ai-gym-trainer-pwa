import { expect, it, vi } from 'vitest'
import { loadCoachStateForUser } from './services/programService.js'
import { createGeneratedPlannedWorkoutForDate, regeneratePlannedWorkout } from './services/plannedWorkoutService.js'
import { resolveSessionAnchor, startOfWeek, dateToDateOnly } from './utils.js'

// Проверяем правила генератора без внешней модели и без синхронизации целей.
vi.mock('./mesocycleBlockGoal.js', async importOriginal => ({
  ...await importOriginal(), syncBlockGoal: async () => ({ goal: null, closedOutcomes: [] }),
}))
vi.mock('./weeklyVolumeTargets.js', async importOriginal => ({
  ...await importOriginal(), syncWeeklyVolumeTargets: async () => null,
}))

const library = [
  ['bench-press', 'Жим лёжа', 'Грудь'], ['lat-pulldown', 'Тяга верхнего блока', 'Спина'],
  ['squat', 'Приседания', 'Ноги'], ['shoulder-press', 'Жим вверх', 'Плечи'],
  ['curl', 'Сгибание рук', 'Руки'], ['crunch', 'Скручивание', 'Кор'],
].map(([id, name, muscle_group]) => ({
  id, name, muscle_group, sets_count: 3, rep_min: 8, rep_max: 12, target_weight: 50, weight_step: 2.5, rest_seconds: 90,
}))

const trainingDay = startOfWeek(new Date())
trainingDay.setDate(trainingDay.getDate() + 12)
trainingDay.setHours(14)
const shift = days => new Date(+trainingDay + days * 86_400_000)

async function compare({ backSets, assigned, date = trainingDay }) {
  const sessions = [1, 3, 5].map(days => ({ id: String(days), user_id: 'u', completed_at: shift(-days), total_volume: 4000 }))
  const sets = sessions.flatMap((session, i) => library.slice(0, 2).flatMap((ex, group) =>
    Array.from({ length: group ? backSets : (i === 2 ? 4 : 6) }, (_, index) => ({
      session_id: session.id, exercise_id: ex.id, exercise_name: ex.name, set_index: index,
      weight: 50, reps: 8, rpe: 8, completed: true,
    }))))
  const writes = []
  const client = {
    async query(sql, params) {
      if (/^\s*(insert|delete|update)/i.test(sql)) writes.push({ sql, params })
      if (sql.includes('from public.user_profiles where')) return { rows: [{ user_id: 'u', age: 30, workouts_per_week: 3 }] }
      if (sql.includes('from public.exercise_library')) return { rows: library }
      if (sql.includes('from public.workout_sessions') && !sql.includes('bool_or')) return { rows: sessions }
      if (sql.includes('from public.workout_sets where')) return { rows: sets }
      if (sql.includes('select applied_at') && assigned) return { rows: [{ applied_at: assigned }] }
      return { rows: [] }
    },
  }
  const scheduledDate = dateToDateOnly(date)
  const anchor = resolveSessionAnchor(scheduledDate, sessions.map(row => ({ completedAt: row.completed_at })))
  const state = await loadCoachStateForUser(client, 'u', anchor)
  for (const generate of [createGeneratedPlannedWorkoutForDate, regeneratePlannedWorkout]) {
    writes.length = 0
    await generate(client, { userId: 'u', scheduledDate, plannedWorkoutId: 'plan' })
    const snapshot = writes.find(w => /(?:insert into|update) public.planned_workouts/.test(w.sql)).params.at(-1)
    expect(snapshot.mesocycle).toEqual(state.mesocycle)
    expect(writes.every(w => /public\.(planned_workouts|planned_workout_exercises|workout_drafts)\b/.test(w.sql))).toBe(true)
    const squat = writes.find(w => w.sql.includes('insert into public.planned_workout_exercises') && w.params[2] === 'squat').params
    expect(squat[13].includes('deload')).toBe(state.mesocycle.isDeload)
    expect([squat[4], squat[7]]).toEqual(state.mesocycle.isDeload ? [2, 45] : [3, 47.5])
  }
  return state.mesocycle
}

it.each([[5, false], [6, true]])('16 подходов на грудь и 3 × %i на спину (#497)', async (backSets, deload) => {
  const cycle = await compare({ backSets })
  expect(cycle.isDeload).toBe(deload)
  if (deload) expect(cycle.triggerReason).toContain('MRV')
  else expect(cycle.triggerReason).toBeNull()
})

it('назначение тренера не переходит на следующую неделю (#444, #497)', async () => {
  const input = { backSets: 5, assigned: shift(-1) }
  expect((await compare(input)).isDeload).toBe(true)
  expect((await compare({ ...input, date: shift(2) })).isDeload).toBe(false)
})
