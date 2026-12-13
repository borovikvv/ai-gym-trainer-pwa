// TEST_DATABASE_URL должен указывать на тестовую PostgreSQL с правом CREATEDB.
// Создаём отдельную БД на прогон. Все записи проходят через настоящий pg.
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cascadeRegenerateFutureWorkouts, loadPlannedWorkouts } from './services/plannedWorkoutService.js'
import { buildGeneratedPlannedWorkout } from './plannedWorkoutGenerator.js'

vi.mock('./plannedWorkoutGenerator.js', () => ({ buildGeneratedPlannedWorkout: vi.fn() }))
vi.mock('./services/programService.js', async importOriginal => ({
  ...await importOriginal(),
  loadCoachInputs: vi.fn().mockResolvedValue({
    profile: { userId: 'u', workoutsPerWeek: 3 }, workoutDays: [], exerciseLibrary: [],
    history: [], coachDecisionLogs: [], volumeLandmarkOverrides: {}, latestAppliedAddDeloadAt: null,
  }),
  loadPullUpEligibility: async () => ({}),
}))
vi.mock('./weeklyVolumeTargets.js', () => ({ loadWeeklyVolumeStatus: async () => ({}), formatWeeklyVolumeForPrompt: () => '' }))
vi.mock('./coachLongTermMemory.js', () => ({ loadLongTermMemoryBlock: async () => '' }))

describe.skipIf(!process.env.TEST_DATABASE_URL)('атомарный каскад (#495)', () => {
  const name = 'test_' + randomUUID().replaceAll('-', '')
  let admin, pool
  beforeAll(async () => {
    const url = new URL(process.env.TEST_DATABASE_URL)
    admin = new pg.Pool({ connectionString: url.href })
    await admin.query('create database ' + name)
    url.pathname = '/' + name
    pool = new pg.Pool({ connectionString: url.href })
    await pool.query(`
      create table planned_workouts (id text primary key, user_id text, scheduled_date date,
        status text, source text, workout_day_id text, workout_day_name text, goal text,
        coach_reason text, readiness_snapshot jsonb, created_at timestamptz, updated_at timestamptz);
      create table planned_workout_exercises (id text primary key, planned_workout_id text, exercise_id text,
        sort_order int, sets_count int, rep_min int, rep_max int, target_weight numeric, weight_step numeric,
        rest_seconds int, intensity_target text, coach_focus text, reason text, easing_reasons text[],
        constraint reject_second check (exercise_id <> 'fail'));
      create table exercise_library (id text, name text, muscle_group text, instruction text,
        common_mistakes text[], alternatives text[], weight_direction text, equipment text, target_muscles text[]);
      create table workout_drafts (id text, user_id text, workout_day_id text, payload jsonb);
    `)
  })
  afterAll(async () => {
    await pool?.end()
    if (pool) await admin.query('drop database ' + name)
    await admin?.end()
  })
  const plan = (...ids) => ({ exercises: ids.map(exerciseId => ({ exerciseId })), workoutDayName: 'new' })
  beforeEach(async () => {
    buildGeneratedPlannedWorkout.mockReset().mockResolvedValue(plan('one', 'two'))
    await pool.query(`
      truncate planned_workouts, planned_workout_exercises, workout_drafts;
      insert into planned_workouts values ('day','u',current_date,'planned','user');
      insert into planned_workout_exercises values ('old','day','old',1);
      insert into workout_drafts values ('draft','u','day','{"logs":{}}');
    `)
  })
  const run = db => cascadeRegenerateFutureWorkouts(db, { userId: 'u' })
  const state = async db => (await db.query(`select status,
    array(select exercise_id from planned_workout_exercises where planned_workout_id = 'day' order by sort_order) as ids,
    exists(select from workout_drafts where workout_day_id = 'day') as draft
    from planned_workouts where id = 'day'`)).rows[0]
  const original = { status: 'planned', ids: ['old'], draft: true }

  it('возвращает оборудование из справочника в календаре (#499)', async () => {
    await pool.query(`
      insert into exercise_library (id, name, equipment) values ('old', 'Отжимания', 'bodyweight');
      update planned_workout_exercises set sets_count=2, rep_min=8, rep_max=12, target_weight=0, weight_step=2.5;
    `)
    const [day] = await loadPlannedWorkouts(pool, 'u')
    expect(day.workoutDay.exercises[0].equipment).toBe('bodyweight')
  })

  it('передаёт в предпросмотр причины облегчения из сохранённого назначения (#504)', async () => {
    await pool.query("insert into exercise_library (id, name) values ('press', 'Жим')")
    buildGeneratedPlannedWorkout.mockResolvedValueOnce({
      workoutDayName: 'new',
      exercises: [{ exerciseId: 'press', easingReasons: ['deload'], targetWeight: 57.5, setsCount: 2 }],
    })
    expect(await run(pool)).toBe(1)
    const [day] = await loadPlannedWorkouts(pool, 'u')
    expect(day.workoutDay.exercises[0]).toMatchObject({ easingReasons: ['deload'], targetWeight: 57.5, setsCount: 2 })
  })

  it('откатывает сбой второй вставки, затем успешно заменяет весь день', async () => {
    buildGeneratedPlannedWorkout.mockResolvedValueOnce(plan('one', 'fail'))
    expect(await run(pool)).toBe(0)
    expect(await state(pool)).toEqual(original)
    expect(await run(pool)).toBe(1)
    expect(await state(pool)).toEqual({ status: 'generated', ids: ['one', 'two'], draft: false })
  })

  it('сохраняет внешнюю транзакцию и обрабатывает следующий день', async () => {
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query("insert into planned_workouts values ('next','u',current_date+1,'planned','user')")
      buildGeneratedPlannedWorkout.mockResolvedValueOnce(plan('one', 'fail'))
      expect(await run(client)).toBe(1)
      expect(await state(client)).toEqual(original)
      expect((await client.query("select status from planned_workouts where id='next'")).rows[0].status).toBe('generated')
    } finally {
      await client.query('rollback')
      client.release()
    }
    expect((await pool.query('select from planned_workouts')).rowCount).toBe(1)
  })

  it.each([
    ["update planned_workouts set status='completed'", 'completed'],
    ["update workout_drafts set payload='{\"logs\":{\"press\":{\"sets\":[{\"reps\":5}]}}}'", 'planned'],
    ["update planned_workouts set scheduled_date=current_date+1", 'planned'],
  ])('не затирает изменения за время генерации №%#', async (sql, status) => {
    buildGeneratedPlannedWorkout.mockImplementationOnce(async () => {
      await pool.query(sql)
      return plan('one')
    })
    expect(await run(pool)).toBe(0)
    expect(await state(pool)).toEqual({ ...original, status })
  })

  it('сохраняет уже начатый подход', async () => {
    await pool.query('update workout_drafts set payload=$1', [{ logs: { a: { sets: [{ reps: 6 }] } } }])
    expect(await run(pool)).toBe(0)
    expect(await state(pool)).toEqual(original)
  })

  it('не удаляет отметку отмены при очистке пустых черновиков (#490)', async () => {
    await pool.query('update workout_drafts set payload=$1', [{ closed: true }])
    expect(await run(pool)).toBe(1)
    expect((await pool.query('select payload from workout_drafts')).rows).toEqual([{ payload: { closed: true } }])
  })

  it('отклоняет пустой состав', async () => {
    buildGeneratedPlannedWorkout.mockResolvedValueOnce(plan())
    expect(await run(pool)).toBe(0)
    expect(await state(pool)).toEqual(original)
  })
})
