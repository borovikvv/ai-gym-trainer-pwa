import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import App from './App'

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  // App starts on onboarding screen for first-time users. Existing tests
  // assume the home screen — mark onboarding as completed.
  window.localStorage.setItem('ai-gym-trainer:v0.1:onboarding-completed', '1')
})

/**
 * Record the current set in the unified gym logger: pick a RIR dot (required
 * to enable "Готово"), then click the "Подход N выполнен" button. If a rest
 * timer appears afterwards, skip it so the logger is ready for the next set
 * (or for finishing the workout). After the LAST set there is no rest — the
 * card switches to the "next/finish" state — so the rest skip is best-effort.
 * `setNumber` is 1-based and must match the eyebrow counter shown in the card.
 */
async function recordCurrentSet(user: ReturnType<typeof userEvent.setup>, setNumber: number) {
  await user.click(screen.getByRole('button', { name: 'Норм — 3 в запасе' }))
  await user.click(screen.getByRole('button', { name: `Подход ${setNumber} выполнен` }))
  // Rest mode shows a "Пропустить" button to end the rest early — but only when
  // there are more sets to do. After the last set the card switches state, so
  // skip is best-effort.
  const skipRest = screen.queryByRole('button', { name: 'Пропустить' })
  if (skipRest) await user.click(skipRest)
}

describe('Coach Timeline workout flow', () => {
  it('keeps the bottom navigation focused and opens profile/library from the coach home', async () => {
    const user = userEvent.setup()
    render(<App />)

    expect(screen.getByRole('navigation')).not.toHaveTextContent('Анкета')
    expect(screen.getByRole('navigation')).not.toHaveTextContent('Библиотека')
    expect(screen.getByRole('button', { name: 'Тренер' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Зал' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Прогресс' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'План' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /открыть библиотеку упражнений/i }))
    expect(await screen.findByRole('searchbox', { name: /поиск упражнения/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Все' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Тренер' }))
    // #116: avatar dropdown — open it, then tap the active user to open the
    // questionnaire (the old direct "Профиль" button is gone).
    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Вячеслав/ }))
    expect(await screen.findByRole('heading', { name: 'Анкета пользователя' })).toBeInTheDocument()
    expect(screen.getByLabelText('Тренировок в неделю')).toBeInTheDocument()
  })

  it('shows a pre-workout preview and adapts the session after the user chooses today readiness', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    expect(screen.getByText('Перед тренировкой')).toBeInTheDocument()
    expect(screen.getByText('Как тренируемся сегодня?')).toBeInTheDocument()
    expect(screen.getByText('План тренировки')).toBeInTheDocument()
    expect(screen.getAllByText(/Жим лёжа/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/Тяга верхнего блока/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /мало спал/i }))
    await user.click(screen.getByRole('button', { name: /мало энергии/i }))
    expect(screen.getByText('Мало спал, мало энергии. Снизим объём и оставим главное.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Полегче$/i })).toHaveClass('active')

    await user.click(screen.getByRole('button', { name: /^Полегче$/i }))
    expect(screen.getAllByText(/снизим нагрузку/i).length).toBeGreaterThan(0)
    expect(screen.getByTestId('preview-exercise-list')).toHaveTextContent('57,5 кг')
    expect(screen.getByTestId('plan-explanation')).toHaveTextContent('60 кг → 57,5 кг')

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByTestId('gym-active-day')).toHaveTextContent('День A')
    expect(screen.getByLabelText('Вес')).toHaveValue('57,5')
  })

  it('lets the user specify sore muscles and pain areas before training', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /забиты мышцы/i }))
    await user.click(screen.getByRole('button', { name: /забиты мышцы: грудь/i }))
    await user.click(screen.getByRole('button', { name: /забиты мышцы: плечи/i }))
    expect(screen.getByText(/забиты мышцы: Грудь, Плечи/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^есть боль$/i }))
    await user.click(screen.getByRole('button', { name: /боль: спина/i }))
    expect(screen.getByText(/Есть боль: Плечо, Спина/i)).toBeInTheDocument()
    expect(screen.getByText(/Уберём рискованные движения/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Полегче$/i })).toHaveClass('active')
  })

  it('lets the user open the gym, record a set, move to the next exercise, and finish the workout', async () => {
    const user = userEvent.setup()
    render(<App />)

    expect(screen.getByRole('heading', { name: 'Тренер' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByTestId('gym-active-day')).toHaveTextContent('День A')
    expect(screen.getByRole('heading', { level: 2, name: 'Жим лёжа' })).toBeInTheDocument()
    expect(screen.queryByText(/RPE/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Норм — 3 в запасе' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Тяж — 2 в запасе' }))
    expect(screen.getByRole('button', { name: 'Тяж — 2 в запасе' })).toHaveClass('rir-dot--active')

    const firstSetReps = screen.getByLabelText('Повторы')
    await user.clear(firstSetReps)
    await user.type(firstSetReps, '10')
    await user.click(screen.getByRole('button', { name: 'Подход 1 выполнен' }))
    expect(screen.getByTestId('toast')).toHaveTextContent('Подход записан')
    // Recorded set appears as a done chip "60×10" (weight×reps) above the logger
    expect(screen.getByText('60×10')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /пропустить упражнение/i }))
    expect(screen.getByTestId('gym-progress-counter')).toHaveTextContent('2 из 5')
    expect(screen.getByRole('heading', { level: 2, name: 'Тяга верхнего блока' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    expect(screen.getByRole('heading', { name: 'Отличная работа' })).toBeInTheDocument()
    expect(screen.getByText(/сохранить и на главную/i)).toBeInTheDocument()

    await user.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Прогресс' }))
    expect(screen.getByRole('heading', { name: 'Отличная работа' })).toBeInTheDocument()
    expect(screen.getByText(/Сначала сохрани тренировку/i)).toBeInTheDocument()
  })

  it('lets the user choose another workout day before opening the gym', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /выбрать день b/i }))
    expect(screen.getByTestId('toast')).toHaveTextContent(/Выбран День B/i)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByTestId('gym-active-day')).toHaveTextContent('День B')
    expect(screen.getByRole('heading', { level: 2, name: 'Присед со штангой' })).toBeInTheDocument()
    expect(screen.getByTestId('gym-progress-counter')).toHaveTextContent('1 из 4')

    await user.click(screen.getByRole('button', { name: /пропустить упражнение/i }))
    expect(screen.getByRole('heading', { level: 2, name: 'Румынская тяга' })).toBeInTheDocument()
    expect(screen.getByTestId('gym-progress-counter')).toHaveTextContent('2 из 4')
  })

  it('opens a 3/4 exercise guide sheet when the current exercise name is tapped in the gym', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /открыть описание упражнения: жим лёжа/i }))

    expect(screen.getByRole('dialog', { name: /описание упражнения жим лёжа/i })).toBeInTheDocument()
    expect(screen.getByText('Как делать')).toBeInTheDocument()
    expect(screen.getByText(/Сведи лопатки/i)).toBeInTheDocument()
    expect(screen.getByText('Частые ошибки')).toBeInTheDocument()
    expect(screen.getByText(/отбив штанги от груди/i)).toBeInTheDocument()
    expect(screen.getByText('Изображение упражнения')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /закрыть описание упражнения/i }))
    expect(screen.queryByRole('dialog', { name: /описание упражнения жим лёжа/i })).not.toBeInTheDocument()
  })

  it('shows previous workout sets in the gym and pre-fills weight from the plan', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem('ai-gym-trainer:v0.1:history', JSON.stringify([
      {
        id: 'vyacheslav-day-a-old',
        userId: 'vyacheslav',
        workoutDayId: 'day-a',
        workoutDayName: 'День A',
        completedAt: '2026-06-02T10:00:00.000Z',
        totalVolume: 1350,
        exercises: [
          {
            exerciseId: 'bench-press',
            exerciseName: 'Жим лёжа',
            pain: false,
            volume: 1350,
            nextRecommendedWeight: 52.5,
            progressionType: 'hold',
            progressionReason: 'оставляем вес',
            sets: [
              { weight: 50, reps: 9, rpe: 7, completed: true },
              { weight: 50, reps: 9, rpe: 8, completed: true },
              { weight: 50, reps: 9, rpe: 8, completed: true },
            ],
          },
        ],
      },
    ]))

    render(<App />)
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    expect(screen.getByText('Прошлый раз: 50×9 / 50×9 / 50×9')).toBeInTheDocument()
    // Issue #33: weight is now pre-filled from plan (targetWeight=60), not
    // from history (nextRecommendedWeight=52.5).
    expect(screen.getByLabelText('Вес')).toHaveValue('60')

    const firstWeight = screen.getByLabelText('Вес')
    await user.clear(firstWeight)
    await user.type(firstWeight, '52.5')
    const firstReps = screen.getByLabelText('Повторы')
    await user.clear(firstReps)
    await user.type(firstReps, '8')
    await recordCurrentSet(user, 1)

    // Recorded set 1 appears as a done chip "52,5×8" above the logger
    expect(screen.getByText('52,5×8')).toBeInTheDocument()
  })

  it('autosaves the active workout draft after each recorded set and restores it after reload', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    const weight = screen.getByLabelText('Вес')
    await user.clear(weight)
    await user.type(weight, '52.5')
    const reps = screen.getByLabelText('Повторы')
    await user.clear(reps)
    await user.type(reps, '8')
    await recordCurrentSet(user, 1)

    expect(screen.getByRole('status')).toHaveTextContent(/Черновик сохранён · \d{2}\.\d{2}, \d{2}:\d{2}/i)
    const rawDraft = window.localStorage.getItem('ai-gym-trainer:v0.1:active-draft')
    expect(rawDraft).toContain('bench-press')
    expect(rawDraft).toContain('52.5')
    expect(JSON.parse(rawDraft ?? '{}').savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:/)

    unmount()
    render(<App />)
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    // Recorded set 1 appears as a done chip "52,5×8" above the logger
    expect(screen.getByText('52,5×8')).toBeInTheDocument()
    expect(screen.getByLabelText('Вес')).toBeInTheDocument()
  })

  it('returns to the pre-workout preview instead of resuming a session with zero completed sets (issue #211)', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByTestId('gym-active-day')).toHaveTextContent('День A')

    // Закрыли приложение, не выполнив ни одного подхода (draft уже
    // сохранён — beginPreparedWorkout персистит его сразу при входе в session).
    unmount()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    expect(screen.getByText('Перед тренировкой')).toBeInTheDocument()
    expect(screen.queryByTestId('gym-active-day')).not.toBeInTheDocument()
    expect(window.localStorage.getItem('ai-gym-trainer:v0.1:active-draft')).toBeNull()
  })

  it('autosaves typed set values before the set is recorded', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    const weight = screen.getByLabelText('Вес')
    await user.clear(weight)
    await user.type(weight, '47.5')
    const reps = screen.getByLabelText('Повторы')
    await user.clear(reps)
    await user.type(reps, '7')

    const rawDraft = window.localStorage.getItem('ai-gym-trainer:v0.1:active-draft')
    expect(rawDraft).toContain('47.5')
    expect(rawDraft).toContain('"reps":7')

    unmount()
    render(<App />)
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    // Issue #211: введённые, но не подтверждённые ("Подход выполнен" не
    // нажат) значения не считаются прогрессом — черновик не резюмится.
    expect(screen.getByText('Перед тренировкой')).toBeInTheDocument()
    expect(window.localStorage.getItem('ai-gym-trainer:v0.1:active-draft')).toBeNull()
  })

  it('supports decimal weights, editing a completed set via chip, and adding a set in the gym', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    const weight = screen.getByLabelText('Вес')
    await user.clear(weight)
    await user.type(weight, '52,5')
    expect(screen.getByLabelText('Вес')).toHaveValue('52.5')

    const reps = screen.getByLabelText('Повторы')
    await user.clear(reps)
    await user.type(reps, '8')
    // Record the set manually (not via recordCurrentSet) so we can assert the
    // rest-mode UI that appears between sets.
    await user.click(screen.getByRole('button', { name: 'Норм — 3 в запасе' }))
    await user.click(screen.getByRole('button', { name: 'Подход 1 выполнен' }))

    // Фаза 3: отдых показывает фокусная карточка текущего шага
    expect(screen.getByText('Отдых')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Пропустить' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '+30 с' })).toBeInTheDocument()
    // Recorded set 1 appears as a done chip "52,5×8" above the logger
    expect(screen.getByText('52,5×8')).toBeInTheDocument()

    // End the rest so the logger shows set 2
    await user.click(screen.getByRole('button', { name: 'Пропустить' }))

    // Reopen set 1 for editing by tapping its done chip
    await user.click(screen.getByRole('button', { name: /подход 1: выполнен/i }))
    expect(screen.getByLabelText('Вес')).toHaveValue('52.5')

    // Add a 3rd set via the in-card "Добавить подход" button
    await user.click(screen.getByRole('button', { name: 'Добавить подход' }))
  })

  it('lets the user add an extra exercise to the current workout and choose an extra day today', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Вячеслав/ }))
    const workoutsInput = await screen.findByLabelText('Тренировок в неделю')
    await user.clear(workoutsInput)
    await user.type(workoutsInput, '2')
    await user.click(screen.getByRole('button', { name: /сохранить анкету/i }))
    await user.click(screen.getByRole('button', { name: 'Тренер' }))

    expect(screen.queryByRole('button', { name: /выбрать день c/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /вне плана/i }))
    await user.click(screen.getByRole('button', { name: /добавить день c/i }))
    expect(screen.getByRole('button', { name: /выбрать день c/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /добавить упражнение/i }))
    await user.click(screen.getByRole('button', { name: /добавить жим лёжа/i }))
    expect(screen.getByTestId('gym-progress-counter')).toHaveTextContent('1 из 5')
  })

  it('shows a trainer suggestion for an exercise that can be added to the current workout', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    expect(screen.getByText('Тренер предлагает добавить')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /добавить предложенное упражнение/i }))
    expect(screen.getByTestId('toast')).toHaveTextContent(/Добавлено упражнение/i)
    expect(screen.getByTestId('gym-progress-counter')).toHaveTextContent('1 из 6')
  })

  it('saves a finished workout locally, shows history, and applies next recommended weight after reload', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    for (const index of [1, 2, 3]) {
      const reps = screen.getByLabelText('Повторы')
      await user.clear(reps)
      await user.type(reps, '10')
      await recordCurrentSet(user, index)
    }

    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    expect(screen.getByText(/Жим лёжа: все подходы/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /сохранить и на главную/i }))
    expect(screen.getByRole('heading', { name: 'История' })).toBeInTheDocument()
    expect(screen.getAllByText('День A').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/\.\d{2} · \d+/).length).toBeGreaterThan(0)
    const savedHistory = JSON.parse(window.localStorage.getItem('ai-gym-trainer:v0.1:history') ?? '[]')
    // Issue #246: пользователь не трогал панель готовности — дефолт не
    // записывается как измерение, в историю уходит null.
    expect(savedHistory[0].readinessCheckIn).toBeNull()

    unmount()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    // Issue #33: weight pre-filled from plan (targetWeight=60), not from
    // history (nextRecommendedWeight=62.5).
    expect(screen.getByLabelText('Вес')).toHaveValue('60')
  })

  it('saves a touched readiness check-in as a measurement, not the default (#246)', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /мало спал/i }))
    await user.click(screen.getByRole('button', { name: /мало энергии/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    for (const index of [1, 2, 3]) {
      const reps = screen.getByLabelText('Повторы')
      await user.clear(reps)
      await user.type(reps, '10')
      await recordCurrentSet(user, index)
    }

    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    await user.click(screen.getByRole('button', { name: /сохранить и на главную/i }))

    // Issue #246: тронутый чек-ин обязан сохраниться в БД/историю —
    // защита от регрессии «после фикса перестали сохранять даже тронутое».
    const savedHistory = JSON.parse(window.localStorage.getItem('ai-gym-trainer:v0.1:history') ?? '[]')
    expect(savedHistory[0].readinessCheckIn).toEqual(expect.objectContaining({ sleepQuality: 2, energy: 2 }))
  })

  it('resets the readiness check-in between workouts saved from the same App mount (#255)', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /мало спал/i }))
    await user.click(screen.getByRole('button', { name: /мало энергии/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    for (const index of [1, 2, 3]) {
      const reps = screen.getByLabelText('Повторы')
      await user.clear(reps)
      await user.type(reps, '10')
      await recordCurrentSet(user, index)
    }

    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    await user.click(screen.getByRole('button', { name: /сохранить и на главную/i }))

    let savedHistory = JSON.parse(window.localStorage.getItem('ai-gym-trainer:v0.1:history') ?? '[]')
    expect(savedHistory[0].readinessCheckIn).toEqual(expect.objectContaining({ sleepQuality: 2, energy: 2 }))

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByRole('button', { name: /мало спал/i })).not.toHaveClass('active')
    expect(screen.getByRole('button', { name: /мало энергии/i })).not.toHaveClass('active')
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))

    for (const index of [1, 2, 3]) {
      const reps = screen.getByLabelText('Повторы')
      await user.clear(reps)
      await user.type(reps, '10')
      await recordCurrentSet(user, index)
    }

    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    await user.click(screen.getByRole('button', { name: /сохранить и на главную/i }))

    savedHistory = JSON.parse(window.localStorage.getItem('ai-gym-trainer:v0.1:history') ?? '[]')
    expect(savedHistory[0].readinessCheckIn).toBeNull()
  })

  it('shows the progress tab as a trainer dashboard instead of a mock bench-only chart', async () => {
    const user = userEvent.setup()
    // Use a fixed ISO date 5 days ago — inside the dashboard's 14-day window,
    // independent of when the test is run. Avoids the original time-relative
    // workaround which masked a real wording mismatch (production code says
    // "закрепить" but the old assertion expected "закрепляем").
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    window.localStorage.setItem('ai-gym-trainer:v0.1:history', JSON.stringify([
      {
        id: 'vyacheslav-day-a-progress',
        userId: 'vyacheslav',
        workoutDayId: 'day-a',
        workoutDayName: 'День A',
        completedAt: fiveDaysAgo,
        totalVolume: 1500,
        exercises: [
          {
            exerciseId: 'bench-press',
            exerciseName: 'Жим лёжа',
            pain: false,
            volume: 240,
            nextRecommendedWeight: 40,
            progressionType: 'hold',
            progressionReason: 'Жим лёжа: RPE высокий, вес оставляем и добираем качество повторений.',
            sets: [{ weight: 40, reps: 6, rpe: 10, completed: true }],
          },
          {
            exerciseId: 'lat-pulldown',
            exerciseName: 'Тяга верхнего блока',
            pain: false,
            volume: 1260,
            nextRecommendedWeight: 37.5,
            progressionType: 'increase',
            progressionReason: 'Тяга верхнего блока: все подходы на верхней границе — следующий раз +2.5 кг.',
            sets: [
              { weight: 35, reps: 12, rpe: 7, completed: true },
              { weight: 35, reps: 12, rpe: 7, completed: true },
              { weight: 35, reps: 12, rpe: 8, completed: true },
            ],
          },
        ],
      },
    ]))

    render(<App />)
    await user.click(screen.getByRole('button', { name: 'Прогресс' }))

    expect(await screen.findByText('Панель динамики')).toBeInTheDocument()
    expect(screen.getAllByText('Следующий фокус').length).toBeGreaterThan(0)
    // Issue #43: "Лучшие движения" is now inside <details>, not a heading
    expect(screen.getByText('Лучшие движения')).toBeInTheDocument()
    expect(screen.getByText('Все упражнения')).toBeInTheDocument()
    expect(screen.getByText('Все упражнения').closest('details')).not.toHaveAttribute('open')
    expect(screen.getByText(/Жим лёжа: закрепить/i)).toBeInTheDocument()
    // Issue #43: removed progress-signal-grid (duplicates Hero data)
    expect(screen.queryByText('Ритм')).not.toBeInTheDocument()
    expect(screen.queryByText('Движение')).not.toBeInTheDocument()
    expect(screen.getAllByText(/1\s*500 кг/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/40×6/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/37.5 кг/i).length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('График прогресса жима лёжа')).not.toBeInTheDocument()
    expect(screen.queryByText('История жима')).not.toBeInTheDocument()
  })

  it('has Vyacheslav and Oleg profiles with separate local progress', async () => {
    const user = userEvent.setup()
    render(<App />)

    // #116: users live behind the avatar dropdown now.
    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    expect(screen.getByRole('menuitemradio', { name: /Вячеслав/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: /Олег/ })).toHaveAttribute('aria-checked', 'false')

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    for (const index of [1, 2, 3]) {
      const reps = screen.getByLabelText('Повторы')
      await user.clear(reps)
      await user.type(reps, '10')
      await recordCurrentSet(user, index)
    }
    await user.click(screen.getByRole('button', { name: /завершить всю тренировку/i }))
    await user.click(screen.getByRole('button', { name: /сохранить и на главную/i }))
    // Issue #57: history simplified — no more "X кг дальше" text
    expect(screen.getByRole('heading', { name: 'История' })).toBeInTheDocument()

    // Switch to Oleg via the avatar dropdown.
    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Олег/ }))
    expect(screen.queryByRole('heading', { name: 'История' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByLabelText('Вес')).toHaveValue('60')
  })

  it('lets the user edit and save the questionnaire including workouts per week', async () => {
    const user = userEvent.setup()
    render(<App />)

    // #116: open the avatar dropdown, then tap the active user to open the
    // questionnaire (was a direct "Профиль" button).
    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Вячеслав/ }))
    expect(await screen.findByRole('heading', { name: 'Анкета пользователя' })).toBeInTheDocument()
    expect(screen.getByLabelText('Тренировок в неделю')).toHaveValue('3')

    await user.click(screen.getByRole('button', { name: '4×/нед' }))
    await user.click(screen.getByRole('button', { name: /Сила \+ масса/i }))
    await user.click(screen.getByRole('button', { name: 'Штанга' }))
    await user.click(screen.getByRole('button', { name: 'Грудь' }))
    await user.click(screen.getByRole('button', { name: 'Спина' }))
    await user.click(screen.getAllByRole('button', { name: 'Жим лёжа' })[0])
    await user.click(screen.getByRole('button', { name: /На пределе редко/i }))
    await user.click(screen.getByRole('button', { name: 'Умеренно и стабильно' }))

    await user.click(screen.getByRole('button', { name: /сохранить анкету/i }))

    expect(screen.getByText(/Программа обновлена: 4 тренировки\/нед/i)).toBeInTheDocument()
    expect(screen.getAllByText(/4 тренировки\/нед/i).length).toBeGreaterThan(0)

    // Switch to Oleg via the avatar dropdown (back on the home screen) and
    // re-open his questionnaire.
    await user.click(screen.getByRole('button', { name: 'Тренер' }))
    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Олег/ }))
    await user.click(screen.getByRole('button', { name: /профиль олег/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Олег/ }))
    expect(await screen.findByLabelText('Тренировок в неделю')).toHaveValue('3')
  })

  it('automatically limits the visible program days when workouts per week is lowered', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Вячеслав/ }))
    await screen.findByRole('heading', { name: 'Анкета пользователя' })
    await user.click(screen.getByRole('button', { name: '2×/нед' }))
    await user.click(screen.getByRole('button', { name: /сохранить анкету/i }))

    expect(screen.getByText(/Программа обновлена: 2 тренировки\/нед/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'План' }))
    expect((await screen.findAllByText('День A')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('День B').length).toBeGreaterThan(0)
    expect(screen.queryByText('День C')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Тренер' }))
    expect(screen.queryByRole('button', { name: /выбрать день c/i })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByTestId('gym-active-day')).toHaveTextContent('День A')
  })

  it('shows the plan as a coach calendar and recommends the next set during the workout', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: /профиль вячеслав/i }))
    await user.click(screen.getByRole('menuitemradio', { name: /Вячеслав/ }))
    await screen.findByRole('heading', { name: 'Анкета пользователя' })
    await user.click(screen.getByRole('button', { name: 'Четверг' }))
    await user.click(screen.getByRole('button', { name: 'Воскресенье' }))
    await user.click(screen.getByRole('button', { name: /сохранить анкету/i }))

    await user.click(screen.getByRole('button', { name: 'План' }))
    expect(await screen.findByRole('heading', { name: /^План$/ })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Дни недели для тренировок' })).toBeInTheDocument()
    expect(screen.getAllByText(/3 тренировки\/нед/i).length).toBeGreaterThan(0)
    // #120: week strip — plan two rest days to populate the calendar. Pick the
    // first available rest day twice (re-querying after each click, since a
    // toggled day flips its label to «тренировка»). Using whichever rest days
    // are on offer keeps this independent of today's weekday.
    await user.click(screen.getAllByRole('button', { name: /· отдых$/i })[0])
    await user.click(screen.getAllByRole('button', { name: /· отдых$/i })[0])
    // Two planned workouts now populate the «Расписание» section: the soonest
    // shows as «Следующая · <дата>», the later one as «Потом · <дата>».
    expect(screen.getAllByText(/Следующая ·/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Потом ·/i).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/День A/i).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('button', { name: 'Зал' }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    const reps = screen.getByLabelText('Повторы')
    await user.clear(reps)
    await user.type(reps, '6')
    await user.click(screen.getByRole('button', { name: 'Макс — 0 в запасе' }))
    await user.click(screen.getByRole('button', { name: 'Подход 1 выполнен' }))

    expect(screen.getByText(/Следующий подход: 57,5 кг × 8/i)).toBeInTheDocument()
    expect(screen.getByText(/прошлый подход был на пределе/i)).toBeInTheDocument()
  })

  it('lets the user edit an exercise in the plan and saves the changes through the program API', async () => {
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole('button', { name: 'План' }))
    const editBenchPress = await screen.findByRole('button', { name: /редактировать жим лёжа/i })
    await user.click(editBenchPress)

    const setsInput = screen.getByLabelText('Подходы')
    await user.clear(setsInput)
    await user.type(setsInput, '4')
    const minInput = screen.getByLabelText('Минимум повторов')
    await user.clear(minInput)
    await user.type(minInput, '6')
    const maxInput = screen.getByLabelText('Максимум повторов')
    await user.clear(maxInput)
    await user.type(maxInput, '8')
    const weightInput = screen.getByLabelText('Рекомендованный вес')
    await user.clear(weightInput)
    await user.type(weightInput, '62.5')

    await user.click(screen.getByRole('button', { name: /сохранить упражнение/i }))

    expect(screen.getByTestId('toast')).toHaveTextContent('Изменения программы сохранены')
    expect(screen.getByText(/4×6–8 · 62,5 кг/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Зал' }))
    await user.click(screen.getByRole('button', { name: /начать тренировку/i }))
    expect(screen.getByLabelText('Вес')).toHaveValue('62,5')
    expect(screen.getByText(/4×6–8 · рекомендовано 62,5 кг/i)).toBeInTheDocument()
  })
})
