import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { expect, it } from 'vitest'
import { deleteWorkoutDraft, loadActiveWorkoutDraft, saveWorkoutDraft, saveWorkoutHistoryEntry } from './services/workoutService.js'

// Изолированная БД на тестовой PostgreSQL, права CREATEDB требуются только здесь.
it.skipIf(!process.env.TEST_DATABASE_URL)('запоздалый POST не заменяет свежий или отменённый черновик (#490)', async () => {
  const name = 'draft_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.TEST_DATABASE_URL)
  const admin = new pg.Pool({ connectionString: url.href })
  let db
  try {
    await admin.query('create database ' + name)
    url.pathname = '/' + name
    db = new pg.Pool({ connectionString: url.href })
    await db.query(`create table workout_drafts (id text primary key, user_id text, workout_day_id text,
      active_exercise_index int, payload jsonb, saved_at timestamptz)`)
    const draft = n => ({
      userId: 'oleg', workoutDayId: 'day', logs: { sets: n },
      savedAt: new Date(Date.now() - (10 - n) * 10000).toISOString(),
    })
    await saveWorkoutDraft(db, draft(3))
    expect(await saveWorkoutDraft(db, draft(1))).toBeNull()
    expect((await loadActiveWorkoutDraft(db, 'oleg')).logs).toEqual({ sets: 3 })
    await deleteWorkoutDraft(db, 'oleg:day')
    expect(await saveWorkoutDraft(db, draft(2))).toBeNull()
    expect(await loadActiveWorkoutDraft(db, 'oleg', 'day')).toMatchObject({ closed: true })
    expect(await loadActiveWorkoutDraft(db, 'oleg')).toBeNull()
    const reopened = { ...draft(4), savedAt: new Date(Date.now() + 1000).toISOString() }
    await saveWorkoutDraft(db, reopened)
    expect((await loadActiveWorkoutDraft(db, 'oleg')).logs).toEqual({ sets: 4 })

    // Завершение без клиентского DELETE. В PostgreSQL идут только запросы
    // к черновикам, остальные таблицы тренировки здесь не нужны.
    const client = {
      query: (sql, args) => sql.includes('public.workout_drafts')
        ? db.query(sql, args)
        : Promise.resolve({ rows: [], rowCount: 0 }),
    }
    await saveWorkoutHistoryEntry(client, {
      userId: 'oleg', workoutDayId: 'day', id: 'done',
      completedAt: new Date(Date.now() + 2000).toISOString(), exercises: [],
    })
    expect(await saveWorkoutDraft(db, reopened)).toBeNull()
    expect(await loadActiveWorkoutDraft(db, 'oleg')).toBeNull()

    // Отмена, обогнавшая самый первый POST на другом устройстве.
    await deleteWorkoutDraft(db, 'oleg:another', new Date().toISOString())
    expect(await saveWorkoutDraft(db, { ...draft(1), workoutDayId: 'another' })).toBeNull()
  } finally {
    await db?.end()
    if (db) await admin.query('drop database ' + name)
    await admin.end()
  }
})
