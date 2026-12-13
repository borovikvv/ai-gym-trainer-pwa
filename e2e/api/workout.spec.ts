import { expect, test } from '@playwright/test'
import pg from 'pg'

test('PWA → API → PostgreSQL: сохранение, повтор POST и история с сервера', async ({ page }) => {
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL })
  await db.connect()
  try {
    await page.addInitScript(() => localStorage.setItem('ai-gym-trainer:v0.1:onboarding-completed', '1'))
    const planned = page.waitForResponse(r => r.url().includes('/api/planned-workouts?userId=vyacheslav'))
    await page.goto('/')
    expect((await (await planned).json()).plannedWorkouts[0].id).toBe('e2e-day')
    await page.getByTestId('nav-gym').click()
    await expect(page.getByTestId('preview-exercise-list')).toContainText(/47[.,]5/)
    await page.getByLabel('Начать тренировку', { exact: true }).click()
    await expect(page.getByLabel('Вес', { exact: true })).toHaveValue('47,5')
    await page.getByLabel('Повторы', { exact: true }).fill('8')
    await page.getByLabel('Норм — 3 в запасе').click()
    const advice = page.waitForResponse(r => r.url().endsWith('/api/coach/next-set') && r.request().method() === 'POST')
    await page.getByLabel('Подход 1 выполнен').click()
    expect((await (await advice).json()).recommendation.source).toBe('rules')
    await page.getByRole('button', { name: 'Пропустить', exact: true }).click()
    // Дожидаемся автозаполнения от тренера и оставляем следующий подход пустым.
    const reps = page.getByLabel('Повторы', { exact: true })
    await expect(reps).toHaveValue(/^\d+$/)
    await reps.clear()
    await expect(reps).toHaveValue('')
    await page.getByRole('button', { name: 'Завершить всю тренировку' }).click()

    const saved = page.waitForResponse(r => r.url().endsWith('/api/workout-history') && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Сохранить и на главную' }).click()
    const response = await saved
    expect(response.status()).toBe(201)
    const result = await response.json()
    expect(result).toMatchObject({ ok: true, debrief: { qualityScore: expect.any(Number) } })
    const payload = response.request().postDataJSON()
    expect(payload.workoutDayId).toBe('e2e-day')
    expect(payload.exercises[0].sets).toContainEqual(expect.objectContaining({ completed: false, reps: 0 }))
    await expect(page.getByTestId('history-entry')).toHaveCount(1)

    const snapshot = async () => (await db.query(`
      select s.id, s.quality_score, w.status,
        (select count(*)::int from workout_save_receipts) as receipts,
        (select json_agg(json_build_object('id', a.id, 'weight', a.weight, 'reps', a.reps,
           'rpe', a.rpe, 'completed', a.completed)) from workout_sets a where a.session_id = s.id) as sets
      from workout_sessions s left join planned_workouts w on w.id = s.workout_day_id
    `)).rows
    const original = await snapshot()
    expect(original).toEqual([{
      id: payload.id, quality_score: result.debrief.qualityScore, status: 'completed', receipts: 1,
      sets: [{ id: expect.any(String), weight: 47.5, reps: 8, rpe: 7, completed: true }],
    }])

    // Повторяем именно запрос браузера. Даже удаление и вставка такого же
    // подхода изменят его UUID и должны сломать тест.
    const replay = await page.request.fetch(response.request())
    expect(replay.status()).toBe(201)
    expect(await replay.json()).toEqual(result)
    expect(await snapshot()).toEqual(original)

    await page.evaluate(() => localStorage.removeItem('ai-gym-trainer:v0.1:history'))
    const loaded = page.waitForResponse(r => r.url().endsWith('/api/workout-history') && r.request().method() === 'GET')
    await page.reload()
    const history = await loaded
    expect(history.status()).toBe(200)
    expect(await history.json()).toMatchObject([{ id: payload.id, workout_sets: [{ weight: 47.5, reps: 8 }] }])
    await expect(page.getByTestId('history-entry')).toHaveCount(1)
    await page.getByTestId('history-entry').click()
    await expect(page.getByTestId('history-set')).toHaveCount(1)
    await expect(page.getByTestId('history-set')).toHaveText(/47[.,]5.*×\s*8/)
  } finally {
    await db.end()
  }
})
