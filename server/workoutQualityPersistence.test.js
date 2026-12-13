import { expect, it } from 'vitest'
import { createWorkoutHistoryEntry } from '../src/domain/workoutHistory.ts'
import { workoutHistoryEntrySchema } from '../shared/schemas/workoutHistory.js'
import { saveWorkoutHistoryEntry } from './services/workoutService.js'

it.each([
  [1, true, true, 75],
  [1, true, false, 75],
  [3, true, true, 90],
  [1, false, true, 90],
  [1, false, false, 90],
])('от клиента до записи в БД: подходов %i, план %s, клиентский итог %s', async (count, planned, withDebrief, score) => {
  const exercise = { id: 'bench', name: 'Жим', setsCount: 3, repMin: 8, repMax: 12, targetWeight: 50, weightStep: 2.5 }
  const entry = createWorkoutHistoryEntry({
    userId: 'user', workoutDayId: 'day', workoutDayName: 'День', exercises: [exercise],
    logs: { bench: { exerciseId: 'bench', pain: false,
      sets: Array.from({ length: 3 }, (_, i) => ({ completed: i < count, weight: 50, reps: i < count ? 8 : 0, rpe: 8 })),
    } },
  })
  expect(entry.debrief.qualityScore).toBe(90)
  if (!withDebrief) delete entry.debrief
  if (!planned) entry.exercises[0].planned = { setsCount: 6, repMin: 12, repMax: 15 }
  const body = workoutHistoryEntrySchema.parse({ ...entry, qualityScore: 1 })
  let persisted
  const client = {
    async query(sql, params) {
      if (planned && sql.includes('from public.planned_workout_exercises')) {
        return { rows: [{ exercise_id: 'bench', sets_count: 3, rep_min: 8, rep_max: 12, target_weight: 50 }] }
      }
      if (sql.includes('insert into public.workout_sessions')) persisted = params[7]
      if (sql.includes('set quality_score =')) persisted = params[1]
      return { rows: [] }
    },
  }
  const { debrief, sanitizedEntry } = await saveWorkoutHistoryEntry(client, body)
  expect(debrief.qualityScore).toBe(score)
  expect(persisted).toBe(score)
  expect(sanitizedEntry.qualityScore).toBe(score)
  expect(sanitizedEntry.debrief).toEqual(debrief)
  expect(sanitizedEntry.exercises[0].sets).toHaveLength(count)
})
