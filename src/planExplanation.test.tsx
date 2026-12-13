import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ExercisePlan } from '../shared/types'
import App from './App'
import { fallbackProgramData, loadProgramDataFromApi } from './data/programApi'
import { WORKOUT_HISTORY_STORAGE_KEY } from './hooks/useProgramData'

vi.mock('./data/programApi', async importOriginal => ({
  ...await importOriginal<typeof import('./data/programApi')>(),
  isProgramApiConfigured: true,
  loadProgramDataFromApi: vi.fn(),
  loadPlannedWorkoutsFromApi: vi.fn().mockResolvedValue([]),
}))

const userId = fallbackProgramData.users[0].id
const day = fallbackProgramData.workoutDays[0]
const bench = { ...day.exercises[0], easingReasons: ['deload'], targetWeight: 57.5, setsCount: 2 }
const working = { completed: true, weight: 60, reps: 12, rpe: 8 }

function previous(weight: number, daysAgo = 1) {
  const completedAt = new Date(Date.now() - daysAgo * 86400000).toISOString()
  return {
    id: completedAt, completedAt, userId, workoutDayId: 'past', workoutDayName: 'A', totalVolume: 2000,
    exercises: [{
      exerciseId: bench.id + '-light', exerciseName: bench.name, nextRecommendedWeight: 90,
      progressionType: 'hold', progressionReason: '', pain: false, volume: 2000,
      sets: [
        { ...working, weight: 20, isWarmup: true }, { ...working, weight }, working, working,
        { ...working, completed: false },
      ],
    }],
  }
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('ai-gym-trainer:v0.1:onboarding-completed', '1')
})

async function preview(exercises: ExercisePlan[], history = [previous(60)]) {
  localStorage.setItem(WORKOUT_HISTORY_STORAGE_KEY, JSON.stringify(history))
  const days = [{ ...day, exercises }]
  vi.mocked(loadProgramDataFromApi).mockResolvedValue({
    ...fallbackProgramData, workoutDays: days, workoutDaysByUser: { [userId]: days },
  })
  const user = userEvent.setup()
  render(<App />)
  await user.click(await screen.findByTestId('nav-gym'))
  return user
}

const explanation = () => screen.getByTestId('plan-explanation')

it('разгрузка сравнивается с первым рабочим подходом и объёмом последней сопоставимой тренировки', async () => {
  const user = await preview([bench], [previous(70, 5), previous(60, 2), { ...previous(80), userId: 'other' }])
  expect(explanation()).toHaveTextContent(/разгрузочн/i)
  expect(explanation()).toHaveTextContent('60 кг → 57,5 кг')
  expect(explanation()).toHaveTextContent('12 повт. → 8–10 повт.')
  expect(explanation()).toHaveTextContent('3 подхода → 2 подхода')
  await user.click(screen.getByLabelText('Начать тренировку'))
  expect(screen.getByLabelText('Вес')).toHaveValue('57,5')
})

it('противовес подписан как помощь в плане и при изменении режима', async () => {
  const user = await preview([{ ...bench, weightDirection: 'assistance', targetWeight: 62.5 }])
  expect(explanation()).toHaveTextContent('60 кг помощи → 62,5 кг помощи')
  await user.click(screen.getByLabelText('Полегче'))
  expect(explanation()).toHaveTextContent('62,5 кг помощи → 65 кг помощи')
  expect(screen.getByTestId('preview-exercise-list')).toHaveTextContent('65 кг помощи')
  await user.click(screen.getByLabelText('Обычно'))
  expect(explanation()).not.toHaveTextContent('65 кг')
})

it('лимит учитывает снятые подходы и исключённые упражнения, отмена убирает объяснение', async () => {
  const user = await preview(day.exercises, [])
  expect(screen.queryByTestId('plan-explanation')).toBeNull()
  await user.click(screen.getByLabelText('Есть только 35 минут'))
  expect(explanation()).toHaveTextContent('35 мин')
  expect(explanation()).toHaveTextContent('15 подходов → 5 подходов')
  await user.click(screen.getByLabelText('Есть только 35 минут'))
  expect(screen.queryByTestId('plan-explanation')).toBeNull()
})

it('новое упражнение и неизвестная причина не дают вымышленного сравнения', async () => {
  await preview([{ ...bench, id: 'new' }, { ...bench, easingReasons: ['unknown'] }])
  expect(screen.queryByTestId('plan-explanation')).toBeNull()
})

it('в первой сессии видны только реальные корректировки плана по самочувствию', async () => {
  const user = await preview([bench], [])
  expect(screen.queryByTestId('plan-explanation')).toBeNull()
  await user.click(screen.getByLabelText('Забиты мышцы'))
  await user.click(screen.getByLabelText('Забиты мышцы: Грудь'))
  expect(explanation()).toHaveTextContent('57,5 кг → 52,5 кг')
  expect(explanation()).toHaveTextContent('2 подхода → 1 подход')
  expect(explanation()).not.toHaveTextContent(/разгрузочн/i)
  await user.click(screen.getByLabelText('Забиты мышцы'))
  expect(screen.queryByTestId('plan-explanation')).toBeNull()
})

it('для планки сравнивает секунды без фиктивного изменения веса', async () => {
  const plank = day.exercises.find(item => item.id === 'plank')!
  const history = previous(0)
  history.exercises[0].exerciseId = plank.id
  history.exercises[0].exerciseName = plank.name
  history.exercises[0].sets = [{ ...working, weight: 0, reps: 60 }]
  await preview([{ ...plank, repMin: 30, repMax: 40, easingReasons: ['deload'] }], [history])
  expect(explanation()).toHaveTextContent('60 сек → 30–40 сек')
  expect(explanation()).not.toHaveTextContent(/кг|повт\./)
})
