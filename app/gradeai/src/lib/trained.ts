/**
 * The format the fine-tuned model was trained on, so GradeAI asks it exactly the way its training
 * data did and reads its reply the way the team's evaluation suite does.
 *
 * Prompt: ported from the repository's eval/prompt.py (itself a copy of tools/rubrics.py:
 * INSTRUCTION, LEVELS, WRAP, norm, fmt, wrap, render_block, render_context). The layout of the
 * student answer, "\n\nStudent Answer:\n" after the rubric, was checked against a real line of
 * data/generated/stage2_v2clean_2026-11-15/train.jsonl. Unlike the evaluation prompt, GradeAI adds
 * no output-format block, because the training prompts have none.
 *
 * Reply: ported from eval/parse.py. A criterion that is missing, repeated, at an unknown level, or
 * with points that don't match its level is a failed prediction, never 0 points.
 *
 * scripts/test-trained.mjs checks the rendering byte for byte against eval/prompt.py and the
 * training example, and the parser against eval/parse.py's rules.
 */
import type { Criterion, CriterionResult, Level, Rubric } from './types'

export const LEVELS = ['full', 'partial', 'minimal', 'none'] as const
export type LevelName = (typeof LEVELS)[number]

/** The system message InstructLab puts in every training example. */
export const TRAINED_SYSTEM_PROMPT =
  'I am an advanced AI language model designed to assist you with a wide range of tasks ' +
  'and provide helpful, clear, and accurate responses. My primary role is to serve as a ' +
  'chat assistant, engaging in natural, conversational dialogue, answering questions, ' +
  'generating ideas, and offering support across various topics.'

export const INSTRUCTION =
  'Grade the student answer against the question and rubric below. For each criterion,\n' +
  'choose the level that fits the answer and give a one-sentence reason.'

export const ANSWER_LABEL = 'Student Answer:'
const WRAP = 94

/* ---------- rendering (tools/rubrics.py) ---------- */

/** Python's re.sub(r"\s+", " ", text).strip(). */
export function normWs(text: unknown): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** Python's f"{float(n):g}" for the point values a rubric uses. */
export function fmtNum(n: number): string {
  const x = Number(n)
  if (!Number.isFinite(x)) return String(x)
  if (Number.isInteger(x) && Math.abs(x) < 1e6) return String(x)
  return String(parseFloat(x.toPrecision(6)))
}

const cpLen = (s: string) => Array.from(s).length

/** Python's textwrap.wrap(norm(text), width=94, initial_indent=first, subsequent_indent=rest,
 *  break_on_hyphens=False, break_long_words=False). */
export function wrapPy(text: string, first: string, rest: string, width = WRAP): string[] {
  const chunks = normWs(text).split(/(\s+)/).filter(c => c !== '').reverse()
  const lines: string[] = []
  while (chunks.length) {
    const indent = lines.length ? rest : first
    const avail = width - cpLen(indent)
    if (lines.length && chunks[chunks.length - 1].trim() === '') chunks.pop()
    const cur: string[] = []
    let len = 0
    while (chunks.length) {
      const l = cpLen(chunks[chunks.length - 1])
      if (len + l <= avail) { cur.push(chunks.pop()!); len += l } else break
    }
    if (chunks.length && cpLen(chunks[chunks.length - 1]) > avail && !cur.length) cur.push(chunks.pop()!)
    if (cur.length && cur[cur.length - 1].trim() === '') cur.pop()
    if (cur.length) lines.push(indent + cur.join(''))
  }
  return lines
}

export function criterionId(c: Criterion, i: number): string {
  return (c.id ?? '').trim() || `C${i + 1}`
}

export function levelOf(c: Criterion, name: LevelName): Level | undefined {
  return c.levels.find(l => l.label.trim().toLowerCase() === name)
}

export function renderRubricBlock(r: Pick<Rubric, 'criteria' | 'generalRules'>): string {
  const total = r.criteria.reduce((s, c) => s + Number(c.points), 0)
  const lines = [`Rubric (Total ${fmtNum(total)} pts):`]
  r.criteria.forEach((c, i) => {
    lines.push(`- ${criterionId(c, i)} ${normWs(c.name)}: ${fmtNum(c.points)} pts.`)
    for (const name of LEVELS) {
      const spec = levelOf(c, name)
      if (!spec) throw new Error(`${criterionId(c, i)} has no "${name}" level`)
      lines.push(...wrapPy(`${name} (${fmtNum(spec.points)}): ${spec.description}`, '  ', '    '))
    }
  })
  const rules = (r.generalRules ?? []).filter(x => normWs(x))
  if (rules.length) {
    lines.push('General rules:')
    rules.forEach((rule, n) => lines.push(...wrapPy(`${n + 1}. ${rule}`, '', '   ')))
  }
  return lines.join('\n') + '\n'
}

const PY_LINE_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

export function renderContext(r: Pick<Rubric, 'question' | 'criteria' | 'generalRules'>): string {
  const q = String(r.question ?? '').replace(/^\n+|\n+$/g, '')
  const question = q.split(PY_LINE_BREAK).map(l => l.replace(/\s+$/, '')).join('\n')
  return `${INSTRUCTION}\n\nQuestion:\n${question}\n\n${renderRubricBlock(r)}`
}

/** The user message, laid out like the training data. */
export function buildTrainedUserMessage(r: Pick<Rubric, 'question' | 'criteria' | 'generalRules'>, answer: string): string {
  return `${renderContext(r)}\n\n${ANSWER_LABEL}\n${answer.trim()}`
}

/* ---------- is a rubric in the trained format? ---------- */

/** What stops a rubric from being used with the model; empty when it is ready. Mirrors the checks
 *  of tools/rubrics.py validate that apply to a single rubric. */
export function trainedFormatProblems(r: Pick<Rubric, 'question' | 'criteria'>): string[] {
  const out: string[] = []
  if (!normWs(r.question)) out.push('The question is missing: the model sees the question, the rubric and the answer.')
  if (!r.criteria.length) out.push('There are no criteria.')
  const ids = new Set<string>()
  r.criteria.forEach((c, i) => {
    const id = criterionId(c, i)
    const label = `${id} ${normWs(c.name) || '(no name)'}`
    if (!/^C\d+$/.test(id)) out.push(`${label}: its ID must look like C1, C2, …`)
    if (ids.has(id)) out.push(`${label}: the ID ${id} is used twice.`)
    ids.add(id)
    if (!normWs(c.name)) out.push(`${id}: the criterion has no name.`)
    const extra = c.levels.filter(l => !(LEVELS as readonly string[]).includes(l.label.trim().toLowerCase()))
    if (extra.length) out.push(`${label}: levels must be named full, partial, minimal and none (found "${extra.map(l => l.label).join('", "')}").`)
    const found = LEVELS.map(n => levelOf(c, n))
    LEVELS.forEach((n, k) => { if (!found[k]) out.push(`${label}: the "${n}" level is missing.`) })
    if (found.every(Boolean)) {
      const pts = found.map(l => Number(l!.points))
      if (pts[0] !== Number(c.points)) out.push(`${label}: full must be worth the criterion's maximum (${fmtNum(c.points)}), not ${fmtNum(pts[0])}.`)
      if (pts[3] !== 0) out.push(`${label}: none must be worth 0 points.`)
      if (!(pts[0] > pts[1] && pts[1] > pts[2] && pts[2] > pts[3])) out.push(`${label}: points must go down from full to partial to minimal to none.`)
      found.forEach((l, k) => { if (!normWs(l!.description)) out.push(`${label}: the "${LEVELS[k]}" level has no description.`) })
    }
  })
  return out
}

/** Make a criterion's levels the four trained ones, in order, keeping what can be kept. */
export function toTrainedLevels(c: Criterion): Level[] {
  const max = Number(c.points) || 0
  const guess: Record<LevelName, number> = { full: max, partial: Math.round(max * 0.6), minimal: Math.max(Math.round(max * 0.25), max > 2 ? 1 : 0), none: 0 }
  return LEVELS.map(n => {
    const l = levelOf(c, n)
    return { label: n, points: l ? Number(l.points) : guess[n], description: l?.description ?? '' }
  })
}

/* ---------- importing rubrics from the training repository ---------- */

type Obj = Record<string, unknown>

/** One rubric in the repository's format (data/rubrics/*.yaml, or a test-set case's question and
 *  rubric): {id, question, criteria|rubric: [{id, criterion, max, levels: {full: {points,
 *  expectation}, …}}], general_rules}. Returns null when the object is not in that format. */
export function rubricFromTrainingSource(o: Obj, fallbackName = 'Imported rubric'):
  Pick<Rubric, 'name' | 'question' | 'criteria' | 'generalRules' | 'totalPoints' | 'instructions'> | null {
  const list = (Array.isArray(o.criteria) ? o.criteria : Array.isArray(o.rubric) ? o.rubric : null) as Obj[] | null
  if (!list || !list.length || !list.every(c => c && typeof c === 'object' && c.levels && typeof c.levels === 'object' && !Array.isArray(c.levels))) return null
  const criteria: Criterion[] = list.map((c, i) => {
    const levels = c.levels as Record<string, Obj>
    return {
      id: String(c.id ?? `C${i + 1}`),
      name: String(c.criterion ?? c.name ?? `Criterion ${i + 1}`),
      points: Number(c.max ?? c.points ?? 0),
      description: '',
      levels: LEVELS.filter(n => levels[n]).map(n => ({ label: n, points: Number(levels[n].points ?? 0), description: String(levels[n].expectation ?? levels[n].description ?? '') })),
    }
  })
  const rules = (Array.isArray(o.general_rules) ? o.general_rules : Array.isArray(o.generalRules) ? o.generalRules : []) as unknown[]
  return {
    name: String(o.name ?? o.id ?? o.question_id ?? fallbackName),
    question: String(o.question ?? '').replace(/\s+$/, ''),
    criteria,
    generalRules: rules.map(x => String(x)),
    totalPoints: criteria.reduce((s, c) => s + c.points, 0),
    instructions: '',
  }
}

/* ---------- reading the reply (eval/parse.py) ---------- */

export type CaseStatus = 'ok' | 'parse_failure' | 'invalid_criteria' | 'inconsistent_total'
export type CriterionStatus = 'ok' | 'missing' | 'duplicate' | 'unparseable' | 'invalid_level' | 'points_mismatch'

export interface ParsedCriterion {
  id: string
  name: string
  max: number
  status: CriterionStatus
  level: LevelName | null
  points: number | null
  reason: string
  problem: string | null
}

export interface ParsedReply {
  status: CaseStatus
  criteria: ParsedCriterion[]
  /** Sum of the criterion points, only when every criterion is valid. */
  total: number | null
  maxScore: number
  statedGrade: number | null
  issues: string[]
  warnings: string[]
  thinking: boolean
}

const NUM = String.raw`-?\d+(?:\.\d+)?`
const BULLET = String.raw`(?:[-*•]|\d+[.)])`
const HEADER_RE = new RegExp(
  String.raw`^(?<indent>\s*)(?<bullet>${BULLET}\s*)?\**\s*(?<cid>C\d+)(?=[\s:*])(?<name>[^\n]*?)\s*:\s*\**\s*` +
  String.raw`(?<level>[A-Za-z]+)\s*\**\s*\(\s*(?<pts>${NUM})\s*/\s*(?<max>${NUM})\s*\)\s*\**\s*[.:;,]?\s*(?<rest>.*)$`)
const CANDIDATE_RE = new RegExp(String.raw`^\s*${BULLET}\s*\**\s*(?<cid>C\d+)\b`)
const ATTEMPT_HINT_RE = new RegExp(String.raw`\(\s*${NUM}\s*/\s*${NUM}\s*\)|\b(?:${LEVELS.join('|')})\b`, 'i')
const GRADE_RE = new RegExp(String.raw`\**\s*Grade\s*:\s*\**\s*(?<got>${NUM})\s*/\s*(?<out>${NUM})`, 'gi')
const TOTAL_RE = new RegExp(String.raw`^\s*\**\s*Total\s*:\s*\**\s*(?<expr>.*)$`, 'i')
const EPS = 1e-9
const same = (a: number, b: number) => Math.abs(a - b) < EPS

export function stripThinking(text: string): { text: string; thinking: boolean } {
  if (!text.includes('<think>') && !text.includes('</think>')) return { text, thinking: false }
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, '')
  if (t.includes('</think>')) t = t.slice(t.lastIndexOf('</think>') + '</think>'.length)
  if (t.includes('<think>')) t = t.slice(0, t.indexOf('<think>'))
  return { text: t, thinking: true }
}

function header(line: string) {
  const m = line.match(HEADER_RE)
  return m && (m.groups!.bullet || !m.groups!.indent) ? m : null
}

export function parseTrainedReply(text: string | null | undefined, rubric: Pick<Rubric, 'criteria'>): ParsedReply {
  const specs = rubric.criteria.map((c, i) => ({ id: criterionId(c, i), name: normWs(c.name), max: Number(c.points), c }))
  const maxScore = specs.reduce((s, c) => s + c.max, 0)
  const out: ParsedReply = { status: 'ok', criteria: [], total: null, maxScore, statedGrade: null, issues: [], warnings: [], thinking: false }
  const fail = (status: CaseStatus, issue: string): ParsedReply => {
    out.status = status
    out.issues.push(issue)
    out.criteria = specs.map(s => ({ id: s.id, name: s.name, max: s.max, status: 'missing', level: null, points: null, reason: '', problem: issue }))
    return out
  }
  if (!text || !text.trim()) return fail('parse_failure', 'the reply is empty')
  const stripped = stripThinking(text)
  out.thinking = stripped.thinking
  if (out.thinking) out.warnings.push('the reply contains thinking text')

  const lines = stripped.text.split(PY_LINE_BREAK)
  type Head = { cid: string; level: string; pts: string; max: string; reason: string; line: string }
  const heads: Head[] = []
  const strays: { cid: string; line: string }[] = []
  const grades: [number, number][] = []
  const totals: string[] = []
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    for (const m of line.matchAll(GRADE_RE)) grades.push([Number(m.groups!.got), Number(m.groups!.out)])
    const tm = line.match(TOTAL_RE)
    if (tm) { totals.push(tm.groups!.expr); i++; continue }
    const hm = header(line)
    if (hm) {
      const parts = [hm.groups!.rest]
      let j = i + 1
      while (j < lines.length) {
        const nxt = lines[j]
        GRADE_RE.lastIndex = 0
        if (!nxt.trim() || CANDIDATE_RE.test(nxt) || header(nxt) || TOTAL_RE.test(nxt) || new RegExp(GRADE_RE.source, 'i').test(nxt) || /^\s*(\*\*|#)/.test(nxt)) break
        parts.push(nxt)
        j++
      }
      heads.push({ cid: hm.groups!.cid, level: hm.groups!.level, pts: hm.groups!.pts, max: hm.groups!.max, reason: normWs(parts.join(' ')), line })
      i = j
      continue
    }
    const cm = line.match(CANDIDATE_RE)
    if (cm && ATTEMPT_HINT_RE.test(line)) strays.push({ cid: cm.groups!.cid, line })
    i++
  }
  if (!heads.length && !strays.length && !grades.length) return fail('parse_failure', 'no grade found in the reply')
  if (grades.length) out.statedGrade = grades[0][0]

  const ids = specs.map(s => s.id)
  const unknown = heads.filter(h => !ids.includes(h.cid))
  out.criteria = specs.map(s => {
    const found = heads.filter(h => h.cid === s.id)
    const base = { id: s.id, name: s.name, max: s.max, level: null, points: null, reason: '' }
    if (!found.length) {
      const mine = strays.filter(x => x.cid === s.id)
      return mine.length
        ? { ...base, status: 'unparseable' as const, problem: `${s.id} line does not have the form 'level (points/max)'` }
        : { ...base, status: 'missing' as const, problem: `no line grades ${s.id}` }
    }
    if (found.length > 1) return { ...base, status: 'duplicate' as const, problem: `${s.id} is graded ${found.length} times` }
    const f = found[0]
    const level = f.level.toLowerCase()
    if (!(LEVELS as readonly string[]).includes(level)) return { ...base, reason: f.reason, status: 'invalid_level' as const, problem: `${s.id} level '${f.level}' is not one of ${LEVELS.join(', ')}` }
    if (!same(Number(f.max), s.max)) return { ...base, reason: f.reason, status: 'points_mismatch' as const, problem: `${s.id} is marked out of ${f.max} but its maximum is ${fmtNum(s.max)}` }
    const worth = Number(levelOf(s.c, level as LevelName)?.points)
    if (!same(Number(f.pts), worth)) return { ...base, reason: f.reason, status: 'points_mismatch' as const, problem: `${s.id} ${level} is worth ${fmtNum(worth)} points, not ${f.pts}` }
    return { ...base, reason: f.reason, status: 'ok' as const, level: level as LevelName, points: worth, problem: null }
  })
  const graded = heads.map(h => h.cid).filter(c => ids.includes(c))
  if (graded.length && new Set(graded).size === graded.length && graded.join() !== ids.filter(c => graded.includes(c)).join()) out.warnings.push('criteria are not in rubric order')
  for (const c of out.criteria) if (c.status === 'ok' && !c.reason) out.warnings.push(`${c.id} has no reason`)

  const bad = out.criteria.filter(c => c.status !== 'ok')
  if (bad.length || unknown.length) {
    out.status = 'invalid_criteria'
    out.issues.push(...bad.map(c => c.problem!), ...unknown.map(u => `${u.cid} is not a criterion in this rubric`))
    return out
  }
  const total = out.criteria.reduce((s, c) => s + (c.points ?? 0), 0)
  out.total = total
  if (!grades.length) out.issues.push("no '**Grade:** x / N' line")
  else if (new Set(grades.map(g => g.join('/'))).size > 1) out.issues.push('the Grade is stated more than once with different values')
  else {
    if (!same(grades[0][1], maxScore)) out.issues.push(`the Grade is out of ${fmtNum(grades[0][1])}, but the rubric totals ${fmtNum(maxScore)}`)
    if (!same(grades[0][0], total)) out.issues.push(`the Grade is ${fmtNum(grades[0][0])}, but the criteria add up to ${fmtNum(total)}`)
  }
  if (!totals.length) out.issues.push("no 'Total:' line")
  else if (totals.length > 1) out.issues.push('more than one Total line')
  else {
    const expr = totals[0]
    const nums = expr.match(new RegExp(NUM, 'g'))
    if (!nums) out.issues.push('the Total line has no number')
    else {
      const value = Number(nums[nums.length - 1])
      const left = expr.includes('=') ? expr.slice(0, expr.lastIndexOf('=')) : ''
      const terms = left.match(new RegExp(NUM, 'g'))
      if (terms && left.includes('+') && !same(terms.reduce((s, t) => s + Number(t), 0), value)) out.issues.push(`the Total line's sum ${left.trim()} is not ${fmtNum(value)}`)
      else if (!same(value, total)) out.issues.push(`the Total line says ${fmtNum(value)}, but the criteria add up to ${fmtNum(total)}`)
    }
  }
  if (out.issues.length) out.status = 'inconsistent_total'
  return out
}

/** GradeAI's per-criterion results from a parsed reply. Failed criteria are marked for a TA. */
export function toCriterionResults(p: ParsedReply): CriterionResult[] {
  return p.criteria.map(c => c.status === 'ok'
    ? { name: c.name, earned: c.points!, max: c.max, level: c.level!, note: c.reason }
    : { name: c.name, earned: 0, max: c.max, level: 'Not assessed', note: `The model's grade for ${c.id} could not be used (${c.problem}). Grade it by hand.` })
}
