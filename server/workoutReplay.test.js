import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import express from 'express'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { pool } from './db.js'
import { loadAuditSessions, summarizeSessions } from '../scripts/sessionAudit.js'
import { llmAuditScope, sessionRef, setRef } from './lib/llmAuditScope.js'
import { workoutRoutes } from './routes/workoutRoutes.js'
import { errorHandler } from './errorHandler.js'
import { requestLlmJson, requestLlmJsonDetailed } from './lib/llmClient.js'
import { runPostWorkoutCoachChain } from './services/workoutService.js'
import { runMemoryReflection } from './services/memoryReflectionService.js'

vi.mock('./db.js', () => ({ pool: { connect: vi.fn(), query: vi.fn() } }))
vi.mock('./lib/llmClient.js', () => ({
  isLlmConfigured: () => true,
  requestLlmJson: vi.fn().mockResolvedValue({ type: 'easy', confidence: 1 }),
  requestLlmJsonDetailed: vi.fn().mockResolvedValue({ data: null, reason: 'test' }),
}))
// Реальные классификатор, планировщик и рефлексия. Дожидаемся их после ответа HTTP.
vi.mock('./services/workoutService.js', { spy: true })
vi.mock('./services/memoryReflectionService.js', { spy: true })
vi.mock('./services/plannedWorkoutService.js', () => ({ cascadeRegenerateFutureWorkouts: async () => 0 }))
vi.mock('./coachProgressAnalysis.js', () => ({ analyzeProgress: async () => null }))
vi.mock('./services/programService.js', () => ({
  loadUserProfile: async () => ({ userId: 'oleg', workoutsPerWeek: 2 }),
  loadUserWorkoutDays: async () => ['day', 'next'].map(id => ({ id, name: id, exercises: [] })),
  loadRecentHistory: async () => [],
  loadExerciseLibrary: async () => [],
  loadCoachStateForUser: async () => ({}),
}))

const entry = {
  id: 'one', userId: 'oleg', workoutDayId: 'day', workoutDayName: 'A', completedAt: new Date().toISOString(),
  exercises: [{ exerciseId: 'bench', exerciseName: 'Жим', progressionType: 'hold', progressionReason: 'ok',
    sets: [{ weight: 50, reps: 8, rpe: 7 }, { weight: 50, reps: 7, rpe: 8 }] }],
  postWorkoutSignal: { exerciseId: 'bench', exerciseName: 'Жим', responseText: 'легко',
    assignedWeight: 45, actualWeight: 50, deviation: 5 },
}

// Как в workoutDraftVersion.test.js, нужна отдельная тестовая PostgreSQL с CREATEDB.
describe.skipIf(!process.env.TEST_DATABASE_URL)('повтор POST /workout-history (#503)', () => {
  const name = 'replay_' + randomUUID().replaceAll('-', '')
  let admin, db, server
  beforeAll(async () => {
    vi.stubEnv('ALLOWED_USER_IDS', 'oleg,vyacheslav')
    const url = new URL(process.env.TEST_DATABASE_URL)
    admin = new pg.Pool({ connectionString: url.href })
    await admin.query('create database ' + name)
    url.pathname = '/' + name
    db = new pg.Pool({ connectionString: url.href })
    pool.connect.mockImplementation(() => db.connect())
    pool.query.mockImplementation((sql, values) => db.query(sql, values))
    const sql = file => readFileSync('supabase/' + file + '.sql', 'utf8')
    await db.query(sql('schema').split('alter table public.app_users enable')[0].replace('create extension if not exists pgcrypto;', ''))
    for (const migration of ['2026-07-10_coach_memory', '2026-07-29_mesocycle_block_goals',
      '2026-10-06_workout_coach_chain_claim', '2026-10-11_easing_reasons', '2026-10-12_post_workout_signal',
      '2026-12-13_workout_save_receipts']) {
      await db.query(sql(migration))
    }
    await db.query("insert into app_users (id, name, initials) values ('oleg','Test','T'),('vyacheslav','Test','T')")
    const app = express()
    app.use(express.json(), (req, res, next) => {
      // Обрываем именно ответ после COMMIT, до клиента не доходит ни одного байта.
      if (req.headers['lose-response']) res.json = () => res.destroy()
      next()
    }, workoutRoutes, errorHandler)
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
  })
  afterAll(async () => {
    vi.unstubAllEnvs()
    server?.close()
    await db?.end()
    if (db) await admin.query('drop database ' + name)
    await admin?.end()
  })
  beforeEach(async () => {
    vi.clearAllMocks()
    await db.query('truncate workout_sessions cascade')
  })

  function post(body, headers = {}) {
    return fetch('http://127.0.0.1:' + server.address().port + '/workout-history', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
  }

  async function send(body) {
    const response = await post(body)
    expect(response.status).toBe(201)
    return response.json()
  }

  async function checkSaved(versions = 1, classifications = versions) {
    await Promise.all([runMemoryReflection, runPostWorkoutCoachChain].flatMap(fn => fn.mock.results.map(r => r.value)))
    const { rows } = await db.query(`select
      (select count(*)::int from workout_sessions) as sessions,
      (select count(*)::int from workout_sets) as sets,
      (select count(*)::int from progression_events) as events,
      (select count(*)::int from workout_save_receipts) as receipts,
      (select count(*)::int from recommendations where recommendation_type = 'post_workout_debrief') as debriefs`)
    expect.soft(rows[0]).toEqual({ sessions: 1, sets: 2, events: 1, debriefs: 1, receipts: versions })
    const callers = [requestLlmJson, requestLlmJsonDetailed].flatMap(fn => fn.mock.calls.map(([arg]) => arg.caller))
    expect.soft(callers.filter(name => name === 'postWorkoutSignal')).toHaveLength(classifications)
    for (const caller of ['coachPlanningService', 'memoryReflection']) {
      expect.soft(callers.filter(name => name === caller), caller).toHaveLength(versions)
    }
  }

  it('после потери ответа подтверждает ту же запись, не заменяя подходы', async () => {
    await expect(post(entry, { 'lose-response': '1' })).rejects.toThrow()
    const ids = async () => (await db.query('select id from workout_sets order by set_index')).rows
    const saved = await ids()
    expect(saved).toHaveLength(2)
    expect(await send(entry)).toMatchObject({ ok: true, coachPlan: null, debrief: { qualityScore: expect.any(Number) } })
    await checkSaved()
    expect(await ids()).toEqual(saved)
  })

  it('два одновременных POST получают один и тот же итог', async () => {
    // Первый запрос удерживает транзакцию до прихода второго в PostgreSQL.
    requestLlmJson.mockImplementationOnce(async () => {
      await vi.waitFor(async () => {
        const { rows } = await db.query(`select from pg_stat_activity
          where datname = current_database() and xact_start is not null and pid <> pg_backend_pid()`)
        expect(rows.length).toBeGreaterThanOrEqual(2)
      })
      return { type: 'easy', confidence: 1 }
    })
    const [a, b] = await Promise.all([send(entry), send(entry)])
    expect(a.debrief).toBeTruthy()
    expect(b).toEqual(a)
    await checkSaved()
  })

  it('порядок ключей, метка попытки и расчёты клиента не создают новую версию', async () => {
    const first = await send(entry)
    const retry = structuredClone(entry)
    retry.completedAt = new Date(Date.parse(entry.completedAt) + 1000).toISOString()
    retry.debrief = { qualityScore: 1 }
    retry.totalVolume = 0
    retry.exercises[0].sets[0] = { rpe: 7, reps: 8, weight: 50 }
    expect(await send(retry)).toEqual(first)
    await checkSaved()
  })

  it('не позволяет перенести принятый ID на другой профиль или день', async () => {
    await send(entry)
    expect((await post({ ...entry, userId: 'vyacheslav' })).status).toBe(409)
    expect((await post({ ...entry, workoutDayId: 'another' })).status).toBe(409)
    await checkSaved()
  })

  it('откат до COMMIT убирает также подтверждение, следующая попытка сохраняет сессию', async () => {
    pool.connect.mockImplementationOnce(async () => {
      const client = await db.connect()
      return {
        query: (sql, args) => sql === 'commit' ? Promise.reject(new Error('commit failed')) : client.query(sql, args),
        release: () => client.release(),
      }
    })
    expect((await post(entry)).status).toBe(500)
    expect((await db.query('select from workout_sessions')).rowCount).toBe(0)
    expect((await db.query('select from workout_save_receipts')).rowCount).toBe(0)
    expect(runPostWorkoutCoachChain).not.toHaveBeenCalled()
    expect(runMemoryReflection).not.toHaveBeenCalled()
    // Классификация выполняется до COMMIT. Первая версия не была принята.
    expect(requestLlmJson).toHaveBeenCalledOnce()
    requestLlmJson.mockClear()
    await send(entry)
    await checkSaved()
  })

  it('при первом повторе старой сессии использует разбор ответа и отметку #408 до миграции', async () => {
    const original = await send(entry)
    await checkSaved()
    // Состояние до #503. Есть сигнал, итог и coach_chain_claimed_at, но нет отпечатка POST.
    await db.query('delete from workout_save_receipts')
    vi.clearAllMocks()
    expect(await send(entry)).toEqual(original)
    expect(await send(entry)).toEqual(original)
    expect(requestLlmJson).not.toHaveBeenCalled()
    expect(requestLlmJsonDetailed).not.toHaveBeenCalled()
    expect((await db.query("select from recommendations where recommendation_type = 'post_workout_debrief'")).rowCount).toBe(1)
  })

  it('изменение только ответа атлета образует новую версию', async () => {
    await send(entry)
    const changed = { ...entry, postWorkoutSignal: { ...entry.postWorkoutSignal, responseText: 'устал' } }
    await send(changed)
    await send(changed)
    await checkSaved(2)
    const { rows } = await db.query('select post_workout_signal from workout_sessions')
    expect(rows[0].post_workout_signal.responseText).toBe('устал')
  })

  it('принимает исправление один раз, поздняя доставка исходной версии его не отменяет', async () => {
    const original = await send(entry)
    const changed = structuredClone(entry)
    changed.exercises[0].sets[0].reps = 10
    const corrected = await send(changed)
    expect(corrected.debrief.summary).not.toEqual(original.debrief.summary)
    expect(await send(changed)).toEqual(corrected)
    expect(await send(entry)).toEqual(original)
    await checkSaved(2, 1)
    expect((await db.query('select reps from workout_sets order by set_index')).rows).toEqual([{ reps: 10 }, { reps: 7 }])
    const { rows } = await db.query("select body from recommendations where recommendation_type = 'post_workout_debrief'")
    expect(rows[0].body).toContain(corrected.debrief.summary)
  })

  it('самоаудит берёт подтверждённую сессию один раз и отличает правку от совета (#505)', async () => {
    await db.query(`
      insert into exercise_library(id, name, muscle_group) values ('bench','Жим','Грудь'), ('row','Тяга','Спина');
      insert into planned_workouts(id, user_id, scheduled_date) values ('audit-day','oleg',current_date);
      insert into planned_workout_exercises(id, planned_workout_id, exercise_id, sort_order, sets_count, rep_min, rep_max, target_weight)
        values ('p','audit-day','bench',1,2,6,10,45), ('q','audit-day','row',2,2,6,10,40);
    `)
    const body = structuredClone(entry)
    body.workoutDayId = 'audit-day'
    const [first, second] = body.exercises[0].sets
    first.performedAt = new Date().toISOString()
    first.prefilledWeight = 45
    second.prefilledWeight = 50
    const refs = []
    requestLlmJson.mockImplementationOnce(async () => {
      refs.push(llmAuditScope.getStore())
      return { type: 'easy' }
    })
    await send(body)
    await send(body)
    await checkSaved()
    expect(refs).toEqual([sessionRef(body.userId, body.id)])
    await db.query(`insert into recommendations(user_id, session_id, recommendation_type, body, created_at)
      values ('oleg','one','training_record','{}',now() - interval '1 day')`)
    const audit = summarizeSessions(await loadAuditSessions(db, 4))
    expect(audit.sessions).toHaveLength(1)
    expect(audit.completion).toEqual({ sessions: 1, planned: 4, done: 2 })
    expect(audit.manual).toEqual({ sessions: 1, editedSessions: 1, observed: 2, changed: 1 })
    expect(audit.refs.get(setRef('oleg', 'bench', first.performedAt))).toBe('one')
    await db.query("update workout_sessions set completed_at = now() - interval '5 weeks'")
    expect(await loadAuditSessions(db, 4)).toHaveLength(0)
    expect(await loadAuditSessions(db, 12)).toHaveLength(1)
  })
})
