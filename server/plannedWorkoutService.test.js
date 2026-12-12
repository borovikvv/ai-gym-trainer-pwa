import { describe, expect, it, vi } from 'vitest'
import {
  cascadeRegenerateFutureWorkouts,
  createGeneratedPlannedWorkoutForDate,
  formatPlannedExerciseGoal,
  regeneratePlannedWorkout,
} from './services/plannedWorkoutService.js'
import { nextPlannedDatesFromProfile } from './utils.js'

describe('planned workout service formatting', () => {
  it('keeps planned exercise goal compact instead of showing internal reason text', () => {
    expect(formatPlannedExerciseGoal({
      name: 'Жим лёжа',
      muscle_group: 'Грудь',
      sets_count: 2,
      rep_min: 8,
      rep_max: 12,
      target_weight: 40,
      reason: 'нагрузка снижена из-за восстановления; Грудь: усталость medium; учтён последний рабочий вес',
    })).toBe('40×8 / 40×8')
  })

  it('formats plank goals as seconds', () => {
    expect(formatPlannedExerciseGoal({
      exercise_id: 'plank',
      name: 'Планка',
      muscle_group: 'Кор',
      sets_count: 3,
      rep_min: 40,
      rep_max: 60,
      target_weight: 0,
    })).toBe('40–60 сек / 40–60 сек / 40–60 сек')
  })
})

// Issue #169: после сохранения тренировки перестраивается только ближайшая
// запланированная. Каскад «все на две недели вперёд» менял между двумя
// тренировками десяток переменных сразу, и отклик было не к чему привязать.
describe('nextPlannedDatesFromProfile — не возвращает сегодня (#204)', () => {
  it('не включает сегодняшнюю дату когда сегодня тренировочный день', () => {
    const today = new Date()
    const weekday = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'][today.getDay()]
    const todayIso = today.toISOString().slice(0, 10)
    const profile = {
      trainingDays: [weekday],
      workoutsPerWeek: 3,
    }
    const dates = nextPlannedDatesFromProfile(profile, 3)

    expect(dates).not.toContain(todayIso)
    expect(dates).toHaveLength(3)
  })
})

// Issue #262: после паузы/пересборки, когда на сегодня строки нет вовсе, автоплан
// должен стартовать с сегодняшнего дня, а не пропускать его (dayOffset=1 из #204
// относится только к случаю, когда сегодняшняя тренировка уже существует).
describe('nextPlannedDatesFromProfile — включает сегодня при includeToday (#262)', () => {
  it('включает сегодняшнюю дату когда includeToday=true и сегодня тренировочный день', () => {
    const today = new Date()
    const weekday = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'][today.getDay()]
    const todayIso = today.toISOString().slice(0, 10)
    const profile = {
      trainingDays: [weekday],
      workoutsPerWeek: 3,
    }
    const dates = nextPlannedDatesFromProfile(profile, 3, { includeToday: true })

    expect(dates).toContain(todayIso)
    expect(dates).toHaveLength(3)
  })
})

// Клиент возвращает минимальный справочник и снимок будущих
// тренировок: перегенерация проходит целиком, а по DELETE предписаний
// видно, какие именно тренировки пересобирались.
const fakeClient = (rows) => {
  const regeneratedIds = []
  const draftDeletes = []
  const client = {
    regeneratedIds,
    draftDeletes,
    query: vi.fn().mockImplementation(async (text, params) => {
      if (text.includes('select id, scheduled_date, source')) {
        return { rows: rows.map(row => ({ ...row, version: '1', draft_versions: ['2'] })), rowCount: rows.length }
      }
      if (text.includes('from public.exercise_library')) {
        return { rows: [{ id: 'squat', name: 'Приседания', muscle_group: 'Ноги', sets_count: 3, rep_min: 8, rep_max: 10 }] }
      }
      if (text.includes('from public.planned_workouts') && text.includes('for update')) return { rows: [{ id: params[0] }], rowCount: 1 }
      if (text.includes('from public.workout_drafts') && text.includes('for update')) return { rows: [{ id: 'draft', version: '2', payload: { logs: {} } }] }
      if (text.includes('delete from public.planned_workout_exercises')) regeneratedIds.push(params[0])
      if (text.includes('delete from public.workout_drafts')) draftDeletes.push(params)
      return { rows: [], rowCount: 0 }
    }),
  }
  return client
}


describe('cascadeRegenerateFutureWorkouts — сужение до ближайшей (#169)', () => {
  const futureRows = [
    { id: 'planned-1', scheduled_date: new Date('2026-08-03T00:00:00Z'), source: 'coach' },
    { id: 'planned-2', scheduled_date: new Date('2026-08-05T00:00:00Z'), source: 'coach' },
    { id: 'planned-3', scheduled_date: new Date('2026-08-07T00:00:00Z'), source: 'coach' },
  ]

  it('с limit=1 пересобирает только ближайшую по дате', async () => {
    const client = fakeClient(futureRows)
    const regenerated = await cascadeRegenerateFutureWorkouts(client, { userId: 'vyacheslav', limit: 1 })

    expect(regenerated).toBe(1)
    expect(client.regeneratedIds).toEqual(['planned-1'])
  })

  it('без limit пересобирает весь горизонт (перенос даты, пропуск)', async () => {
    const client = fakeClient(futureRows)
    const regenerated = await cascadeRegenerateFutureWorkouts(client, { userId: 'vyacheslav' })

    expect(regenerated).toBe(3)
    expect(client.regeneratedIds).toEqual(['planned-1', 'planned-2', 'planned-3'])
  })

  // Issue #219: source='user' — это «сгенерирована по действию пользователя»
  // (тап по дню, недельный план), а не ручной состав: ручного составления в
  // приложении нет. Пока каскад её пропускал, день, добавленный тапом, не
  // пересобирался после переноса соседней тренировки и оставался с прежним
  // составом — из-за этого пятница и воскресенье совпадали по упражнениям.
  it('пересобирает и созданную по тапу (source=user)', async () => {
    const client = fakeClient([{ ...futureRows[0], source: 'user' }, futureRows[1], futureRows[2]])
    const regenerated = await cascadeRegenerateFutureWorkouts(client, { userId: 'vyacheslav', limit: 1 })

    expect(regenerated).toBe(1)
    expect(client.regeneratedIds).toEqual(['planned-1'])
  })
})

// Issue #302: черновик (workout_drafts) хранит состав сессии по workout_day_id,
// который переживает пересборку плана — без чистки черновик протухает и
// перекрывает свежий план на вкладке «План».
describe('regeneratePlannedWorkout — чистит протухший черновик (#302)', () => {
  const futureRows = [
    { id: 'planned-1', scheduled_date: new Date('2026-08-03T00:00:00Z'), source: 'coach' },
    { id: 'planned-2', scheduled_date: new Date('2026-08-05T00:00:00Z'), source: 'coach' },
    { id: 'planned-3', scheduled_date: new Date('2026-08-07T00:00:00Z'), source: 'coach' },
  ]

  it('удаляет черновик пересобранной тренировки', async () => {
    const client = fakeClient(futureRows)
    await cascadeRegenerateFutureWorkouts(client, { userId: 'vyacheslav', limit: 1 })

    expect(client.draftDeletes).toContainEqual(['planned-1', 'vyacheslav', ['draft']])
  })

  it('не трогает черновики тренировок, которые не пересобирались', async () => {
    const client = fakeClient(futureRows)
    await cascadeRegenerateFutureWorkouts(client, { userId: 'vyacheslav', limit: 1 })

    expect(client.draftDeletes).toEqual([['planned-1', 'vyacheslav', ['draft']]])
  })
})

describe.each([
  ['создание', createGeneratedPlannedWorkoutForDate],
  ['пересборка', regeneratePlannedWorkout],
])('переход с гравитрона за окном истории (#486), %s', (_, generate) => {
  it.each([true, false])('план сохраняет допуск (pull-up в окне: %s)', async (recentPullUps) => {
    const userId = 'athlete'
    const scheduledDate = new Date().toISOString().slice(0, 10)
    const sessions = Array.from({ length: 23 }, (_, index) => ({
      id: `session-${index}`,
      user_id: userId,
      workout_day_id: 'day-a',
      completed_at: new Date(Date.parse(scheduledDate) - (9 + index * 2) * 86_400_000).toISOString(),
      total_volume: 0,
    }))
    const sets = sessions.map((session, index) => {
      const exerciseId = index === 22 ? 'assisted-pull-up' : recentPullUps && index === 0 ? 'pull-up' : 'plank'
      return { session_id: session.id, exercise_id: exerciseId, weight: 0, reps: 7, rpe: 8, completed: true }
    })
    const backExercise = { muscle_group: 'Спина', sets_count: 3, rep_min: 6, rep_max: 10, rest_seconds: 120 }
    const library = [
      { ...backExercise, id: 'assisted-pull-up', name: 'Подтягивания в гравитроне', target_weight: 35, weight_step: 5, equipment: 'machine', weight_direction: 'assistance' },
      { ...backExercise, id: 'pull-up', name: 'Подтягивания', target_weight: 0, weight_step: 0, equipment: 'bodyweight', weight_direction: 'load' },
    ]
    const result = (rows) => ({ rows, rowCount: rows.length })
    const client = {
      query: vi.fn(async (sql, params) => {
        if (sql.includes('from public.exercise_library')) return result(library)
        if (sql.includes('join public.workout_sets')) {
          return result(sets
            .filter((row) => ['assisted-pull-up', 'pull-up'].includes(row.exercise_id))
            .map((row) => ({ ...row, has_zero: row.weight === 0 })))
        }
        if (sql.includes('from public.workout_sessions')) {
          const limit = Number(sql.match(/\blimit (\d+)/i)?.[1] ?? sessions.length)
          return result(sessions.slice(0, limit))
        }
        if (sql.includes('from public.workout_sets')) {
          return result(sets.filter((row) => params[0].includes(row.session_id)))
        }
        return result([])
      }),
    }

    await generate(client, { userId, scheduledDate, plannedWorkoutId: 'planned-1' })

    const prescriptions = client.query.mock.calls
      .filter(([sql]) => sql.includes('insert into public.planned_workout_exercises'))
      .map(([, params]) => ({ id: params[2], weight: params[7] }))
    expect(prescriptions).toEqual([{ id: 'pull-up', weight: 0 }])
  })
})
