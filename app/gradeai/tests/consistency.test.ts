import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  agreementPercent, checkConsistency, consistencyFlags, criterionFlag, passedConsistency, submissionFlags, type RunGrade,
} from '../src/lib/consistency'
import { criterionId, parseTrainedReply, type LevelName } from '../src/lib/trained'
import { AWAITING_SIGNOFF, SEED_RUBRICS } from '../src/lib/defaults'
import type { Rubric, Submission } from '../src/lib/types'
import { canonicalJson, messagesSha256 } from '../server/prompt-export'

const g = (level: LevelName, points: number): RunGrade => ({ level, points })

describe('flag rule (port of flag_rules.py)', () => {
  // The examples at the bottom of gradeai-flagging/2_flagging/flag_rules.py.
  const same = Array(5).fill(g('partial', 2))
  const oneOff = [...Array(4).fill(g('partial', 2)), g('full', 4)]
  const split = [...Array(3).fill(g('partial', 2)), ...Array(2).fill(g('minimal', 1))]

  it('strict and lenient on identical, one-off and split runs', () => {
    assert.deepEqual([criterionFlag(same), criterionFlag(same, 'lenient')], [false, false])
    assert.deepEqual([criterionFlag(oneOff), criterionFlag(oneOff, 'lenient')], [true, false])
    assert.deepEqual([criterionFlag(split), criterionFlag(split, 'lenient')], [true, true])
  })

  it('a criterion with one valid run is never flagged, and failed runs never flag', () => {
    assert.equal(criterionFlag([g('full', 3), null, null, null, null]), false)
    assert.equal(criterionFlag([g('full', 3), null, null, null, null], 'lenient'), false)
    assert.equal(criterionFlag([g('full', 3), g('full', 3), null, null, null]), false)
  })

  it('lenient: 3-1-1 and 2-2-1 are flagged, 4-1 is not', () => {
    assert.equal(criterionFlag([g('full', 4), g('full', 4), g('full', 4), g('partial', 2), g('none', 0)], 'lenient'), true)
    assert.equal(criterionFlag([g('full', 4), g('full', 4), g('partial', 2), g('partial', 2), g('none', 0)], 'lenient'), true)
    assert.equal(criterionFlag([g('full', 4), g('full', 4), g('full', 4), g('full', 4), g('none', 0)], 'lenient'), false)
  })

  it('submission example', () => {
    const runs = [{ C1: g('full', 4), C2: g('partial', 2) }, { C1: g('full', 4), C2: g('minimal', 1) }]
    assert.deepEqual(submissionFlags(runs, ['C1', 'C2']), { flagged: true, perCriterion: { C1: false, C2: true } })
  })
})

/* ---------- replies in the trained format, for a seed rubric ---------- */

const rubric = SEED_RUBRICS[0]
const ids = rubric.criteria.map((c, i) => criterionId(c, i))

/** A reply in the trained format choosing `levels[i]` for criterion i. */
function reply(levels: LevelName[], r: Rubric = rubric): string {
  const pts = r.criteria.map((c, i) => c.levels.find(l => l.label.toLowerCase() === levels[i])!.points)
  const total = pts.reduce((a, b) => a + b, 0)
  const lines = r.criteria.map((c, i) => `- ${criterionId(c, i)} ${c.name}: ${levels[i]} (${pts[i]}/${c.points}). Reason ${i + 1}.`)
  return `**Grade:** ${total} / ${r.totalPoints}\n\n**Feedback:**\n${lines.join('\n')}\nTotal: ${pts.join(' + ')} = ${total}.`
}
const allFull = () => rubric.criteria.map(() => 'full' as LevelName)
const opts = { requested: 5, rule: 'strict' as const, temperature: 0.3, seeds: [301, 302, 303, 304, 305] }

describe('checkConsistency on parsed check runs', () => {
  it('agreeing runs pass, with 100% agreement', () => {
    const c = checkConsistency(Array.from({ length: 5 }, () => parseTrainedReply(reply(allFull()), rubric)), ids, opts)
    assert.equal(c.readable, 5)
    assert.deepEqual(c.disagreeing, [])
    assert.equal(agreementPercent(c, ids.length), 100)
    assert.deepEqual(consistencyFlags(c), [])
    assert.equal(passedConsistency(c), true)
  })

  it('one run with a different level on C1 flags C1 only', () => {
    const odd = allFull(); odd[0] = 'partial'
    const replies = [reply(allFull()), reply(allFull()), reply(odd), reply(allFull()), reply(allFull())]
    const c = checkConsistency(replies.map(r => parseTrainedReply(r, rubric)), ids, opts)
    assert.deepEqual(c.disagreeing, ['C1'])
    assert.equal(agreementPercent(c, ids.length), Math.round(100 * (ids.length - 1) / ids.length))
    assert.match(consistencyFlags(c, { C1: rubric.criteria[0].name })[0], /Check runs disagree on C1 \(/)
    assert.equal(passedConsistency(c), false)
    // The same split passes the lenient rule (4-1).
    assert.deepEqual(checkConsistency(replies.map(r => parseTrainedReply(r, rubric)), ids, { ...opts, rule: 'lenient' }).disagreeing, [])
  })

  it('unreadable runs are left out; fewer than 2 readable runs means "not checked"', () => {
    const c = checkConsistency([parseTrainedReply(reply(allFull()), rubric), ...Array(4).fill(parseTrainedReply('', rubric))], ids, opts)
    assert.equal(c.readable, 1)
    assert.deepEqual(c.disagreeing, [])
    assert.deepEqual(c.unchecked, ids)
    assert.equal(agreementPercent(c, ids.length), null)
    assert.match(consistencyFlags(c)[0], /Consistency not checked: 1 of 5/)
    assert.equal(passedConsistency(c), false)
  })

  it('a criterion line with points that do not match its level does not count as a grade', () => {
    const bad = reply(allFull()).replace(/^(- C1 [^:]+: full \()(\d+)/m, (_m, a, p) => `${a}${Number(p) - 1}`)
    const c = checkConsistency([reply(allFull()), bad, reply(allFull())].map(r => parseTrainedReply(r, rubric)), ids, { ...opts, requested: 3 })
    assert.equal(c.runs[1][0], null)
    assert.deepEqual(c.disagreeing, [])
  })
})

describe('prompt export hash', () => {
  it('matches eval/prompt.py messages_sha256', () => {
    // Python: prompt.messages_sha256([{"role":"system","content":"S"},{"role":"user","content":'Grade ✓ "x"\n\tℕ ≤ n³ \\ end'}])
    const m = [{ role: 'system' as const, content: 'S' }, { role: 'user' as const, content: 'Grade ✓ "x"\n\tℕ ≤ n³ \\ end' }]
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 'x', c: null }] }), '{"a":[2,{"c":null,"d":"x"}],"b":1}')
    assert.equal(messagesSha256(m), '86ede5da515ce3f92a140ce02d4138eabf39c2a710b1818d010aac8e760f51f0')
  })
})

/* ---------- the queue, end to end on a temporary database ---------- */

describe('queue: grading with check runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gradeai-consistency-'))
  let q: typeof import('../server/queue')
  let docs: typeof import('../server/docs')
  let n = 0

  before(async () => {
    process.env.DATA_DIR = tmp
    docs = await import('../server/docs')
    q = await import('../server/queue')
    const { id: rid, ...r } = rubric
    docs.docSet(`rubrics/${rid}`, r as unknown as Record<string, unknown>)
  })
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows may still hold the db */ } })
  beforeEach(() => { docs.docSet('settings/course', {}) })

  /** Queue a new text submission and lease its task, as the worker would. */
  function queued() {
    const id = `s${++n}`
    const sub: Partial<Submission> = {
      student: 'Test', studentId: '', email: '', assignment: rubric.assignment, rubricId: rubric.id, rubricName: rubric.name,
      file: `${id}.txt`, fileSize: 10, fileKind: 'text', score: null, total: rubric.totalPoints, aiScore: null, status: 'pending',
      gradedBy: '', confidence: null, criteria: [], summary: '', flagReason: '', submittedAt: Date.now(), gradedAt: null,
      updatedAt: Date.now(), approvedBy: null, approvedAt: null, overridden: false, uploadedBy: 'u1', options: { flagLow: true, detailed: true, plagiarism: false },
    }
    docs.docSet(`submissions/${id}`, sub as Record<string, unknown>)
    docs.docSet(`submissionContent/${id}`, { text: 'student answer' })
    q.enqueueGrade(id)
    const task = q.claim(32).find(t => t.kind === 'grade')!
    return { id, task, get: () => docs.docGet(`submissions/${id}`) as unknown as Submission }
  }

  it('sends 5 seeded check runs at T=0.3 next to the T=0 request', () => {
    const { task } = queued()
    assert.equal(task.temperature, 0)
    assert.deepEqual(task.check, { runs: 5, temperature: 0.3, seedBase: 301 })
  })

  it('agreeing check runs: the T=0 grade is kept and waits only for sign-off', () => {
    const { task, get } = queued()
    const odd = allFull(); odd[0] = 'partial'
    q.complete(task.id, true, reply(odd), '', 'mock', Array(5).fill(reply(allFull())))
    const s = get()
    assert.equal(s.criteria[0].level, 'partial') // from the T=0 reply, not the check runs
    assert.equal(s.flagReason, AWAITING_SIGNOFF)
    assert.equal(s.confidence, 100)
    assert.equal(passedConsistency(s.consistency), true)
    assert.deepEqual(s.consistency?.seeds, [301, 302, 303, 304, 305])
  })

  it('disagreeing check runs send the grade to review, naming the criterion', () => {
    const { task, get } = queued()
    const odd = allFull(); odd[1] = 'minimal'
    q.complete(task.id, true, reply(allFull()), '', 'mock', [reply(allFull()), reply(odd), reply(allFull()), reply(allFull()), reply(allFull())])
    const s = get()
    assert.equal(s.status, 'review')
    assert.match(s.flagReason, /Check runs disagree on C2/)
    assert.deepEqual(s.consistency?.disagreeing, ['C2'])
  })

  it('a worker that sends no check runs gets "not checked"', () => {
    const { task, get } = queued()
    q.complete(task.id, true, reply(allFull()), '', 'mock', null)
    assert.match(get().flagReason, /Consistency not checked: 0 of 5/)
    assert.equal(get().confidence, null)
  })

  it('an unreadable T=0 reply is retried, even when the check runs are fine', () => {
    const { id, task, get } = queued()
    q.complete(task.id, true, 'no grade here', '', 'mock', Array(5).fill(reply(allFull())))
    assert.equal(get().status, 'pending')
    assert.equal(get().queueState, 'waiting')
    q.dropTasksFor(id)
  })

  it('0 check runs turns the check off', () => {
    docs.docSet('settings/course', { checkRuns: 0 })
    const { task, get } = queued()
    assert.equal(task.check, undefined)
    q.complete(task.id, true, reply(allFull()), '', 'mock', null)
    assert.equal(get().consistency, null)
    assert.equal(get().flagReason, AWAITING_SIGNOFF)
  })

  it('the old JSON-only system message is replaced at startup; a custom one is kept', () => {
    docs.docSet('settings/course', { systemPrompt: q.OLD_DEFAULT_SYSTEM_PROMPT })
    q.migrateSettings()
    assert.notEqual(q.settings().systemPrompt, q.OLD_DEFAULT_SYSTEM_PROMPT)
    assert.match(q.settings().systemPrompt, /^I am an advanced AI language model/)
    docs.docSet('settings/course', { systemPrompt: 'Custom.' })
    q.migrateSettings()
    assert.equal(q.settings().systemPrompt, 'Custom.')
  })
})
