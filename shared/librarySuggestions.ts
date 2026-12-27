export type LibrarySuggestionPath = 'live_strategy' | 'post_workout_plan'

export interface LibrarySuggestion {
  exerciseId: string | null
  exerciseName: string | null
  reason: string
  path: LibrarySuggestionPath
}

export interface LibrarySuggestionSummary extends LibrarySuggestion {
  key: string
  count: number
  firstSeen: string
  lastSeen: string
}
