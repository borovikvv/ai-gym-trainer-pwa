import type { Dispatch, SetStateAction } from 'react'
import type { Screen, WorkoutDay } from '../../shared/types'
import type { CoachMemory, CoachState } from '../data/programApi'
import { useProgram } from '../contexts/ProgramContext'
import { CoachHome } from '../components/CoachHome'
import { useExtraWorkoutToday } from '../hooks/useExtraWorkoutToday'
import { formatWeight, formatDateTime } from '../lib/format'
import { addDays, formatDateOnly, todayDateInputValue } from '../hooks/usePlannedWorkouts'
import type { ExerciseLog } from '../domain/workoutHistory'

interface CoachHomePageProps {
  // Data not available in context
  activeWorkoutDay: WorkoutDay
  manualWorkoutDaySelected: boolean
  scheduledWorkoutDays: WorkoutDay[]
  allUserWorkoutDays: WorkoutDay[]
  extraExercisesByDay: Record<string, unknown[]>
  // Coach state (previously via CoachContext, now passed as props)
  coachMemory: CoachMemory | null
  coachState: CoachState | null
  // Lifted state (shared with useActiveWorkoutContext in App)
  coachTodayWorkoutDay: WorkoutDay | null
  setCoachTodayWorkoutDay: (day: WorkoutDay | null) => void
  coachTodaySummary: string
  setCoachTodaySummary: (summary: string) => void
  extraWorkoutDayIds: string[]
  setExtraWorkoutDayIds: Dispatch<SetStateAction<string[]>>
  // Workout session actions (shared with other screens)
  setActiveWorkoutDayId: (workoutDayId: string) => void
  setActiveExerciseIndex: (index: number) => void
  setLogs: (logs: Record<string, ExerciseLog>) => void
  // Callbacks
  onRetryWorkout: (id: string) => Promise<void>
  onSelectUser: (userId: string) => void
  onNavigate: (screen: Screen) => void
  onStartWorkout: (day?: WorkoutDay) => void
  onSelectWorkoutDay: (day: WorkoutDay) => void
  // Toast
  notify: (message: string) => void
}

/**
 * Issue #69 (#37 part 1): Page component for the 'home' screen.
 *
 * Pulls program data from ProgramContext; coach state is passed as props
 * (previously via CoachContext — collapsed in #146 since this was the only
 * consumer). Calls useExtraWorkoutToday with lifted state so App can share
 * coachTodayWorkoutDay with useActiveWorkoutContext.
 */
export function CoachHomePage(props: CoachHomePageProps) {
  const program = useProgram()

  const preliminaryNextTargets = program.nextTargets
  const preliminaryAllUserWorkoutDays = props.allUserWorkoutDays
  const preliminaryScheduledWorkoutDays = props.scheduledWorkoutDays

  const {
    extraDayPickerOpen,
    addExtraWorkoutDay,
    requestWorkoutToday,
    coachTodaySummary: hookCoachTodaySummary,
  } = useExtraWorkoutToday({
    activeUserId: program.activeUserId,
    allUserWorkoutDays: preliminaryAllUserWorkoutDays,
    scheduledWorkoutDays: preliminaryScheduledWorkoutDays,
    extraExercisesByDay: props.extraExercisesByDay as Record<string, WorkoutDay['exercises']>,
    nextTargets: preliminaryNextTargets,
    setActiveWorkoutDayId: props.setActiveWorkoutDayId,
    setActiveExerciseIndex: props.setActiveExerciseIndex,
    setLogs: props.setLogs,
    notify: props.notify,
    coachTodayWorkoutDay: props.coachTodayWorkoutDay,
    setCoachTodayWorkoutDay: props.setCoachTodayWorkoutDay,
    coachTodaySummary: props.coachTodaySummary,
    setCoachTodaySummary: props.setCoachTodaySummary,
    extraWorkoutDayIds: props.extraWorkoutDayIds,
    setExtraWorkoutDayIds: props.setExtraWorkoutDayIds,
  })

  return (
    <CoachHome
      users={program.users}
      activeUser={program.activeUser}
      activeUserId={program.activeUserId}
      activeWorkoutDay={props.activeWorkoutDay}
      manualWorkoutDaySelected={props.manualWorkoutDaySelected}
      workoutDays={program.workoutDays}
      plannedWorkouts={program.plannedWorkouts}
      scheduledWorkoutDays={props.scheduledWorkoutDays}
      allUserWorkoutDays={props.allUserWorkoutDays}
      extraExercisesByDay={props.extraExercisesByDay}
      extraDayPickerOpen={extraDayPickerOpen}
      coachTodaySummary={hookCoachTodaySummary}
      userHistory={program.userHistory}
      onRetryWorkout={props.onRetryWorkout}
      nextTargets={program.nextTargets}
      exerciseLibrary={program.exerciseLibrary}
      coachMemory={props.coachMemory}
      coachState={props.coachState}
      onSelectUser={props.onSelectUser}
      onOpenProfile={() => props.onNavigate('profile')}
      onOpenLibrary={() => props.onNavigate('library')}
      onStartWorkout={props.onStartWorkout}
      onSelectWorkoutDay={props.onSelectWorkoutDay}
      onRequestWorkoutToday={() => requestWorkoutToday(props.onSelectWorkoutDay)}
      onAddExtraWorkoutDay={addExtraWorkoutDay}
      formatWeight={formatWeight}
      formatDateOnly={formatDateOnly}
      formatDateTime={formatDateTime}
      addDays={addDays}
      todayDateInputValue={todayDateInputValue}
    />
  )
}
