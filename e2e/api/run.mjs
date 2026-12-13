import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

if (!process.env.TEST_DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to a local PostgreSQL database with CREATEDB')
const url = new URL(process.env.TEST_DATABASE_URL)
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.search) {
  throw new Error('Expected a local PostgreSQL test URL without query parameters')
}

async function seed(db) {
  const sql = name => readFile(new URL(`../../supabase/${name}.sql`, import.meta.url), 'utf8')
  // Like workoutReplay.test.js, skip policies for the Supabase-only anon role.
  const schema = (await sql('schema')).split('alter table public.app_users enable')[0]
  await db.query(schema.replace('create extension if not exists pgcrypto;', ''))
  for (const migration of [
    '2026-07-10_coach_memory', '2026-07-10_missed_status', '2026-07-29_mesocycle_block_goals',
    '2026-07-30_body_weight_log', '2026-07-30_weekly_volume_targets', '2026-07-30_stagnation_diagnosis',
    '2026-10-05_progression_type_calibration', '2026-10-06_workout_coach_chain_claim',
    '2026-10-11_easing_reasons', '2026-10-12_post_workout_signal', '2026-10-13_athlete_unavailable_dates',
    '2026-10-13_program_change_actions', '2026-12-13_workout_save_receipts',
  ]) await db.query(await sql(migration))
  await db.query(await readFile(new URL('./seed.sql', import.meta.url), 'utf8'))
}

const admin = new pg.Client({ connectionString: url.href })
const name = 'trainer_e2e_' + randomUUID().replaceAll('-', '')
await admin.connect()
try {
  await admin.query('create database ' + name)
  try {
    await admin.query(`alter database ${name} set timezone to 'UTC'`)
    url.pathname = '/' + name
    const db = new pg.Client({ connectionString: url.href })
    await db.connect()
    try { await seed(db) } finally { await db.end() }

    const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'))
    const runner = spawn(process.execPath, [cli, 'test', '-c', 'e2e/api/playwright.config.ts'], {
      stdio: 'inherit',
      env: { ...process.env, E2E_DATABASE_URL: url.href, TZ: 'UTC' },
    })
    const stop = () => runner.kill('SIGTERM')
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const [code] = await once(runner, 'exit')
    process.exitCode = code ?? 1
  } finally {
    await admin.query('drop database ' + name + ' with (force)')
  }
} finally {
  await admin.end()
}
