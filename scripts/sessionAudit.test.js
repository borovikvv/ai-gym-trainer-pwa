import { describe, expect, it, vi } from 'vitest'
import { buildSessionAudit, parseAuditLog } from './coach-self-audit.js'
import { sessionRef, setRef, llmAuditScope } from '../server/lib/llmAuditScope.js'
import { logActivity, logLlmOutcome } from '../server/activityLog.js'

const now = new Date().toISOString()
const session = {
  userId: 'u', id: 's', completedAt: now,
  plan: [{ exerciseId: 'press', setsCount: 2 }, { exerciseId: 'row', setsCount: 2 }],
  sets: [1, 2, 3].map(() => ({ exerciseId: 'press', exerciseName: 'Жим', weight: 55, reps: 8, performedAt: now })),
  body: JSON.stringify({ outcome: {
    weightEdits: { observed: 3, changed: 1 },
    repDeviation: { avgDeviation: 1.5 },
    weightDeviation: { exercises: [{ easingReasons: ['deload'], sets: [{ deviation: 5 }] }] },
  } }),
}
const prices = { mini: { input: 1, output: 4 } }
const line = data => 'TRAINER_EVENT ' + JSON.stringify(data)
const call = {
  event: 'llm.call', eventId: 'a', auditRef: sessionRef('u', 's'), caller: 'coachPlanningService',
  latencyMs: 21, ok: true, model: 'mini', promptTokens: 100, completionTokens: 50,
}
function report(sessions, events = [], rates = prices) {
  return buildSessionAudit(sessions, parseAuditLog(events.map(line)), rates).lines.join('\n')
}

describe('самоаудит подтверждённых сессий (#505)', () => {
  it('учитывает пропуски, ограничивает зачёт планом каждого упражнения и пропускает неполные планы', () => {
    const partial = { ...session, id: 'partial', plan: [session.plan[0], { exerciseId: 'row' }], body: null }
    const result = buildSessionAudit([session, session, partial], parseAuditLog([]), {})
    expect(result.weights.byReason.get('deload').get('heavier')).toBe(1)
    const text = result.lines.join('\n')
    expect(text).toContain('сессий 2')
    expect(text).toContain('планом 1/2')
    expect(text).toContain('2/4 (50')
    expect(text).toContain('1/3 (33')
    expect(text).toContain('1.50')
    expect(text).toContain('мало данных')
    expect(text).not.toMatch(/NaN|Infinity|USD/)
  })

  it('не считает расхождение с планом ручной правкой и не принимает факт за план', () => {
    const body = JSON.stringify({ decision: { exercises: [{ setsCount: 3 }] }, outcome: {
      weightDeviation: { exercises: [{ sets: [{ deviation: 5 }] }] },
    } })
    const text = report([{ ...session, plan: [], body }])
    expect(text).toMatch(/Ручные правки веса.*нет данных/)
    expect(text).toMatch(/Выполнение плана.*нет данных/)
    expect(report([])).not.toMatch(/NaN|Infinity|0%/)
  })

  it('считает уникальные вызовы по точной связи с сессией и подходом, не по времени журнала', () => {
    const live = { ...call, eventId: 'b', auditRef: setRef('u', 'press', now) }
    const foreign = { ...call, eventId: 'c', auditRef: sessionRef('other', 's') }
    const legacy = { ...call, eventId: undefined, auditRef: undefined }
    const text = report([session, session], [call, call, live, foreign, legacy])
    expect(text).toContain('вызовов 2.00')
    expect(text).toContain('токенов 300.00')
    expect(text).toContain('0.000600 USD')
    expect(report([session], [call], {})).not.toContain('USD')
    expect(report([session], [call, { ...live, promptTokens: null }])).not.toContain('USD')
    expect(report([session], [foreign, legacy])).toMatch(/вызовов нет данных/)
    expect(report([session, { ...session, id: 'ambiguous' }], [live])).not.toContain('USD')
  })

  it('различает кламп, полный отказ и сбой транспорта, игнорирует дубли и посторонний текст', () => {
    const outcome = { event: 'llm.outcome', caller: 'coachSetAdvisor', auditRef: call.auditRef,
      eventId: '1', outcome: 'ok', prompt: 'PRIVATE', responseText: 'PRIVATE' }
    const text = report([session], [outcome, outcome,
      { ...outcome, eventId: '2', outcome: 'degraded', reason: 'rejected_by_clamp' },
      { ...outcome, eventId: '3', outcome: 'fallback', reason: 'rejected_by_clamp', caller: 'coachPlanningService' },
      { ...outcome, eventId: '4', outcome: 'fallback', reason: 'timeout' },
      { ...outcome, eventId: '5', caller: 'coachNarrator' },
    ])
    expect(text).toContain('принято 1, ограничено 1, отклонено 1')
    expect(text).not.toContain('PRIVATE')
  })

  it('не смешивает параллельные цепочки и не теряет связь при await', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await Promise.all(['s', 'other'].map(id => llmAuditScope.run(sessionRef('u', id), async () => {
        await Promise.resolve()
        logActivity('llm.call', { caller: 'demo', model: 'mini', latencyMs: 3, promptTokens: 1, completionTokens: 2 })
        logLlmOutcome('coachPlanningService', 'ok')
      })))
      const lines = log.mock.calls.map(([value]) => value)
      const parsed = parseAuditLog([...lines, ...lines, 'TRAINER_EVENT null'])
      expect(parsed.calls).toHaveLength(2)
      expect(parsed.outcomes).toHaveLength(2)
      expect(new Set(parsed.calls.map(c => c.auditRef))).toHaveLength(2)
      expect(buildSessionAudit([session], parsed, prices).lines.join(' ')).toContain('токенов 3.00')
    } finally { log.mockRestore() }
  })
})
