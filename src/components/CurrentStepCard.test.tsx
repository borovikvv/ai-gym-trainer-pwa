import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { CurrentStepCard } from './CurrentStepCard'

const exercise = {
  id: 'bench-press',
  name: 'Жим лёжа',
  muscleGroup: 'Грудь',
  prescription: '3×6–8',
  setsCount: 3,
  repMin: 6,
  repMax: 8,
  targetWeight: 60,
  weightStep: 2.5,
  restSeconds: 120,
  previous: '',
  todayGoal: '',
  coachFocus: '',
  alternatives: [],
  instruction: '',
  commonMistakes: [],
}

const activeLog = {
  exerciseId: 'bench-press',
  pain: false,
  sets: [
    { weight: 60, reps: 8, rpe: 7, completed: true },
    { weight: 60, reps: 8, rpe: 7, completed: false },
    { weight: 60, reps: 8, rpe: 7, completed: false },
  ],
}

function baseProps(overrides = {}) {
  return {
    exercise,
    activeLog,
    activeSetIndex: 1,
    allSetsCompleted: false,
    recommendation: null,
    restRemainingSeconds: 0,
    timedExercise: false,
    formatWeight: String,
    updateSetWeight: vi.fn(),
    updateSetReps: vi.fn(),
    addSet: vi.fn(),
    markSetDone: vi.fn(),
    extendRest: vi.fn(),
    skipRest: vi.fn(),
    removeSet: vi.fn(),
    ...overrides,
  }
}

describe('CurrentStepCard', () => {
  it('показывает счётчик подхода, steppers и кнопку Готово (disabled)', () => {
    render(<CurrentStepCard {...baseProps()} />)
    expect(screen.getByText(/подход 2 из 3/i)).toBeInTheDocument()
    // Stepper for weight — editable input shows value 60
    expect((screen.getByLabelText('Вес') as HTMLInputElement).value).toBe('60')
    // Готово is disabled (no RIR selected yet)
    const doneBtn = screen.getByRole('button', { name: /подход 2 выполнен/i })
    expect(doneBtn).toBeDisabled()
  })

  it('выбор RIR активирует Готово; тап пишет rpe и завершает подход', async () => {
    const user = userEvent.setup()
    const markSetDone = vi.fn()
    render(<CurrentStepCard {...baseProps({ markSetDone })} />)

    // Готово disabled until RIR chosen
    const doneBtn = screen.getByRole('button', { name: /подход 2 выполнен/i })
    expect(doneBtn).toBeDisabled()

    // Select RIR = 8 (Тяж, 2 повтора в запасе)
    await user.click(screen.getByRole('button', { name: /тяж.*2/i }))

    // Now Готово is enabled
    expect(doneBtn).not.toBeDisabled()

    // Tap Готово — Issue #133: RPE передаётся прямо в markSetDone (в один
    // setLogs с completed), отдельного updateSet больше нет.
    await user.click(doneBtn)
    expect(markSetDone).toHaveBeenCalledWith(1, { rpe: 8 })
  })

  it('Issue #344: точка «1 в запасе» (Жёстко) пишет rpe 9', async () => {
    const user = userEvent.setup()
    const markSetDone = vi.fn()
    render(<CurrentStepCard {...baseProps({ markSetDone })} />)

    await user.click(screen.getByRole('button', { name: /жёстко/i }))
    await user.click(screen.getByRole('button', { name: /подход 2 выполнен/i }))

    expect(markSetDone).toHaveBeenCalledWith(1, { rpe: 9 })
  })

  it('режим отдыха: таймер, цель следующего подхода, +30 с и пропуск', async () => {
    const user = userEvent.setup()
    const extendRest = vi.fn()
    const skipRest = vi.fn()
    render(
      <CurrentStepCard
        {...baseProps({
          restRemainingSeconds: 95,
          extendRest,
          skipRest,
          recommendation: {
            weight: 62.5, reps: 8, restSeconds: 120,
            reason: 'подход шёл легко — добавляем шаг',
            action: 'continue',
            detail: 'RPE 7 при растущем e1RM — есть запас.',
          },
        })}
      />,
    )
    expect(screen.getByText('1:35')).toBeInTheDocument()
    expect(screen.getByText(/Следующий: 62.5 кг × 8/)).toBeInTheDocument()
    expect(screen.getByText(/добавляем шаг/)).toBeInTheDocument()

    await user.click(screen.getByText('почему?'))
    expect(screen.getByText(/есть запас/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '+30 с' }))
    expect(extendRest).toHaveBeenCalledWith(30)
    await user.click(screen.getByRole('button', { name: 'Пропустить' }))
    expect(skipRest).toHaveBeenCalled()
  })

  it('секундное упражнение: stepper для секунд без веса', () => {
    render(
      <CurrentStepCard
        {...baseProps({
          timedExercise: true,
          exercise: { ...exercise, id: 'plank', name: 'Планка', repMin: 40, repMax: 60, targetWeight: 0 },
          activeLog: { exerciseId: 'plank', pain: false, sets: [{ weight: 0, reps: 45, rpe: 7, completed: false }] },
          activeSetIndex: 0,
        })}
      />,
    )
    // Stepper shows 45 (seconds) in the editable input, no weight stepper
    expect((screen.getByLabelText('Повторы') as HTMLInputElement).value).toBe('45')
    // No "Вес (кг)" label for timed exercises
    expect(screen.queryByText('Вес (кг)')).not.toBeInTheDocument()
    // "Секунды" label is present
    expect(screen.getByText('Секунды')).toBeInTheDocument()
  })

  it('скрывается, когда все подходы выполнены', () => {
    const { container } = render(<CurrentStepCard {...baseProps({ allSetsCompleted: true })} />)
    expect(container.firstChild).toBeNull()
  })

  it('Issue #123: coach hint показывает тег ИИ для LLM рекомендаций', () => {
    render(
      <CurrentStepCard
        {...baseProps({
          recommendation: {
            weight: 62.5, reps: 8, restSeconds: 120,
            reason: 'LLM советует +2.5 кг',
            action: 'continue',
            source: 'llm',
          },
        })}
      />,
    )
    expect(screen.getByText('ИИ')).toBeInTheDocument()
    expect(screen.getByText(/LLM советует/)).toBeInTheDocument()
  })

  it('ручной ввод веса: печать в input веса вызывает updateSetWeight с raw строкой и индексом подхода', async () => {
    const user = userEvent.setup()
    const updateSetWeight = vi.fn()
    render(<CurrentStepCard {...baseProps({ updateSetWeight })} />)
    const weightInput = screen.getByLabelText('Вес')
    // userEvent.type appends to the existing "60" → "602"
    await user.type(weightInput, '2')
    expect(updateSetWeight).toHaveBeenCalledWith(1, '602')
  })

  it('кнопка «Добавить подход» вызывает addSet', async () => {
    const user = userEvent.setup()
    const addSet = vi.fn()
    render(<CurrentStepCard {...baseProps({ addSet })} />)
    const addButton = screen.getByRole('button', { name: 'Добавить подход' })
    await user.click(addButton)
    expect(addSet).toHaveBeenCalledTimes(1)
  })

  it('кнопка удаления подхода вызывает removeSet с индексом текущего подхода', async () => {
    const user = userEvent.setup()
    const removeSet = vi.fn()
    render(<CurrentStepCard {...baseProps({ removeSet })} />)
    await user.click(screen.getByRole('button', { name: /удалить подход/i }))
    expect(removeSet).toHaveBeenCalledWith(1) // activeSetIndex = 1
  })

  it('кнопка удаления подхода не показывается, когда подход один', () => {
    render(
      <CurrentStepCard
        {...baseProps({
          activeLog: {
            exerciseId: 'bench-press',
            pain: false,
            sets: [{ weight: 60, reps: 8, rpe: 7, completed: false }],
          },
          activeSetIndex: 0,
        })}
      />,
    )
    expect(screen.queryByRole('button', { name: /удалить подход/i })).not.toBeInTheDocument()
  })
})

it.each([true, false])('не завершает пустой подход после выбора RIR (на время %s)', async timedExercise => {
  const user = userEvent.setup()
  const props = baseProps({ timedExercise, activeLog: { ...activeLog, sets: activeLog.sets.map(s => ({ ...s, reps: 0 })) } })
  render(<CurrentStepCard {...props} />)
  await user.click(screen.getByRole('button', { name: /тяж.*2/i }))
  const done = screen.getByRole('button', { name: /подход 2 выполнен/i })
  expect(done).toBeDisabled()
  expect(screen.getByRole('alert')).toBeVisible()
  expect(props.markSetDone).not.toHaveBeenCalled()
})
