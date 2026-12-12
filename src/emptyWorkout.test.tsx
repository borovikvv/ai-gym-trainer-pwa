import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { fallbackProgramData, loadProgramDataFromApi } from './data/programApi'
import { saveActiveWorkoutDraft } from './data/workoutDraftStorage'
import { WORKOUT_HISTORY_STORAGE_KEY } from './hooks/useProgramData'

vi.mock('./data/programApi', async importOriginal => ({
  ...await importOriginal<typeof import('./data/programApi')>(),
  isProgramApiConfigured: true,
  loadProgramDataFromApi: vi.fn(),
  loadPlannedWorkoutsFromApi: vi.fn().mockResolvedValue([]),
}))

const userId = fallbackProgramData.users[0].id
const day = fallbackProgramData.workoutDays[0]
const exercise = { ...day.exercises[0], alternatives: [], targetMuscles: ['квадрицепс'] }

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('ai-gym-trainer:v0.1:onboarding-completed', '1')
})

async function openPreview(exercises: typeof day.exercises) {
  const user = userEvent.setup()
  const days = [{ ...day, exercises }]
  vi.mocked(loadProgramDataFromApi).mockResolvedValue({
    ...fallbackProgramData, workoutDays: days, workoutDaysByUser: { [userId]: days },
  })
  render(<App />)
  await user.click(await screen.findByTestId('nav-gym'))
  return user
}

it('после пропуска последнего упражнения можно отменить пропуск и начать тренировку', async () => {
  const user = await openPreview([exercise])
  await user.click(screen.getByLabelText('Есть боль'))
  await user.click(screen.getByLabelText('Боль: Колено/нога'))
  await user.click(within(screen.getByTestId('preview-pain-suggestion')).getByRole('button'))
  const start = screen.getByLabelText('Начать тренировку')
  expect(start).toBeDisabled()
  await user.click(start)
  expect(screen.queryByTestId('gym-active-day')).toBeNull()
  await user.click(screen.getByTestId('restore-skipped'))
  expect(screen.getByLabelText('Начать тренировку')).toBeEnabled()
  await user.click(screen.getByLabelText('Начать тренировку'))
  expect(screen.getByTestId('gym-active-day')).toBeInTheDocument()
})

it.each([false, true])('пустой день API, восстановление %s — можно уйти в календарь', async restore => {
  if (restore) saveActiveWorkoutDraft({
    userId, workoutDayId: day.id, activeExerciseIndex: 0, exercises: [], savedAt: new Date().toISOString(),
    logs: { old: { exerciseId: 'old', pain: false, sets: [{ completed: true, weight: 20, reps: 8, rpe: 8 }] } },
  })
  const user = await openPreview([])
  expect(screen.getByLabelText('Начать тренировку')).toBeDisabled()
  expect(screen.queryByTestId('gym-active-day')).toBeNull()
  expect(screen.queryByTestId('restore-skipped')).toBeNull()
  await user.click(screen.getByTestId('empty-plan-calendar'))
  expect(screen.queryByTestId('empty-plan-calendar')).toBeNull()
  expect(localStorage.getItem(WORKOUT_HISTORY_STORAGE_KEY)).toBeNull()
})
