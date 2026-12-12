import { expect, it } from 'vitest'
import { loadPlannedWorkouts } from './services/plannedWorkoutService.js'
import { loadUserWorkoutDays } from './services/programService.js'
import { createWorkoutHistoryEntry } from '../src/domain/workoutHistory.ts'

it.each([
  ['bodyweight', 'load', 0, 0],
  ['barbell', 'load', 0, 2.5],
  ['machine', 'assistance', 40, 37.5],
])('от справочника до прогрессии в календаре: %s (%s)', async (equipment, direction, weight, expected) => {
  const client = {
    async query(sql) {
      if (/from public\.(planned_workout_exercises|program_exercises) /.test(sql)) {
        // Возвращаем только выбранные из каталога поля, как в реальном запросе.
        return { rows: [{
          id: 'ex', name: 'Упражнение', program_day_id: 'day', planned_workout_id: 'plan',
          sets_count: 2, rep_min: 8, rep_max: 12, target_weight: weight, weight_step: 2.5,
          equipment: sql.includes('el.equipment') ? equipment : undefined,
          weight_direction: sql.includes('el.weight_direction') ? direction : undefined,
        }] }
      }
      if (sql.includes('from public.program_days')) return { rows: [{ id: 'day' }] }
      if (sql.includes('from public.planned_workouts')) return { rows: [{ id: 'plan', scheduled_date: new Date() }] }
      throw new Error(sql)
    },
  }
  const [day] = await loadUserWorkoutDays(client, 'user')
  const [{ workoutDay }] = await loadPlannedWorkouts(client, 'user')
  const [exercise] = workoutDay.exercises
  expect(exercise.equipment).toBe(equipment)
  expect(exercise.equipment).toBe(day.exercises[0].equipment)
  expect(exercise.weightDirection).toBe(direction)
  const entry = createWorkoutHistoryEntry({
    userId: 'user', workoutDayId: workoutDay.id, workoutDayName: workoutDay.name,
    exercises: workoutDay.exercises,
    logs: { ex: { exerciseId: 'ex', pain: false,
      sets: Array.from({ length: 2 }, () => ({ weight, reps: 12, rpe: 8, completed: true })),
    } },
  })
  expect(entry.exercises[0].nextRecommendedWeight).toBe(expected)
  if (equipment === 'bodyweight') expect(entry.exercises[0].progressionReason).toContain('9–13')
})
