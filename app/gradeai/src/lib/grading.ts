import type { Criterion, Rubric, RosterEntry } from './types'
import { rubricFromTrainingSource, toTrainedLevels } from './trained'

function toNum(v: unknown, fallback = 0) {
  const n = typeof v === 'number' ? v : parseFloat(String(v))
  return Number.isFinite(n) ? n : fallback
}

function norm(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/* Grading prompts and replies use the trained format: see trained.ts. What follows is for reading
   rubric documents, roster matching and the similarity check. */

export const RUBRIC_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    assignment: { type: 'string' },
    question: { type: 'string' },
    general_rules: { type: 'array', items: { type: 'string' } },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          points: { type: 'number' },
          levels: {
            type: 'array',
            minItems: 4,
            maxItems: 4,
            items: {
              type: 'object',
              properties: { label: { type: 'string', enum: ['full', 'partial', 'minimal', 'none'] }, points: { type: 'number' }, description: { type: 'string' } },
              required: ['label', 'points', 'description'],
            },
          },
        },
        required: ['name', 'points', 'levels'],
      },
    },
  },
  required: ['name', 'assignment', 'question', 'general_rules', 'criteria'],
}

/** Prompt that turns an uploaded rubric document into a rubric in the trained format. */
export function buildRubricImportPrompt(text: string, assignmentHint: string) {
  return `Convert this grading rubric for one question into JSON.

Reply with ONLY JSON in this shape:
{"name": "<short name, e.g. 'A3 Q2 — Structural induction'>", "assignment": "<e.g. 'Assignment 3'>", "question": "<the question text exactly as written>", "general_rules": ["<each general grading rule, one per item>"], "criteria": [{"name": "<criterion>", "points": 3, "levels": [{"label": "full", "points": 3, "description": "..."}, {"label": "partial", "points": 2, "description": "..."}, {"label": "minimal", "points": 1, "description": "..."}, {"label": "none", "points": 0, "description": "..."}]}]}

Rules: keep the rubric's own criteria, point values and level descriptions; do not invent criteria. Every criterion has exactly four levels named full, partial, minimal and none: full is worth the criterion's points, none is worth 0, and the points go down in between. If the document gives fewer levels, write the missing ones consistent with its description. If the question or assignment is not stated, use "" for the question and "${assignmentHint}" for the assignment.

RUBRIC DOCUMENT:
<rubric>
${text.slice(0, 20000)}
</rubric>`
}

/** Parse a model reply that should be JSON but may carry a fence or a sentence around it. */
export function parseJsonLoose(text: string): unknown {
  // Reasoning models may write <think>…</think> before the answer; braces in there are not the answer.
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*<\/think>/, '').trim()
  try { return JSON.parse(t) } catch { /* fall through */ }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) { try { return JSON.parse(fence[1]) } catch { /* fall through */ } }
  const first = Math.min(...['{', '['].map(c => { const i = t.indexOf(c); return i < 0 ? Infinity : i }))
  const last = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'))
  if (Number.isFinite(first) && last > first) return JSON.parse(t.slice(first, last + 1))
  throw new Error('No JSON found in the model reply')
}

export function coerceRubric(o: Record<string, unknown>, fallbackAssignment: string): Omit<Rubric, 'id' | 'createdBy' | 'updatedAt' | 'version'> {
  const fromRepo = rubricFromTrainingSource(o)
  if (fromRepo) return { ...fromRepo, assignment: String(o.assignment ?? fallbackAssignment), criteria: fromRepo.criteria.map(c => ({ ...c, levels: toTrainedLevels(c) })) }
  const criteria: Criterion[] = (Array.isArray(o.criteria) ? o.criteria : []).map((c: Record<string, unknown>, i: number) => {
    const points = Math.max(0, toNum(c.points ?? c.maxScore ?? c.max))
    const levels = (Array.isArray(c.levels) ? c.levels : []).map((l: Record<string, unknown>) => ({
      label: String(l.label ?? l.name ?? 'Level'),
      points: Math.max(0, Math.min(points, toNum(l.points ?? l.score))),
      description: String(l.description ?? l.expectation ?? ''),
    }))
    const crit: Criterion = { id: typeof c.id === 'string' ? c.id : `C${i + 1}`, name: String(c.name ?? c.criterion ?? c.title ?? 'Criterion'), points, description: String(c.description ?? ''), levels }
    return { ...crit, levels: toTrainedLevels(crit) }
  })
  const rules = Array.isArray(o.general_rules) ? o.general_rules : Array.isArray(o.generalRules) ? o.generalRules : []
  return {
    name: String(o.name ?? 'Untitled rubric'),
    assignment: String(o.assignment ?? fallbackAssignment),
    question: String(o.question ?? ''),
    generalRules: (rules as unknown[]).map(String).filter(r => r.trim()),
    instructions: String(o.instructions ?? ''),
    totalPoints: criteria.reduce((s, c) => s + c.points, 0),
    criteria,
  }
}

/* ---------- Roster matching ---------- */

export function matchRoster(roster: RosterEntry[], hints: { studentId?: string | null; name?: string | null; fileName: string }): RosterEntry | null {
  if (!roster.length) return null
  const id = (hints.studentId ?? '').replace(/\D/g, '')
  if (id.length >= 6) {
    const m = roster.find(r => r.studentId.replace(/\D/g, '') === id)
    if (m) return m
  }
  const fname = hints.fileName.toLowerCase()
  const byUtorid = roster.find(r => r.utorid && new RegExp(`(^|[^a-z0-9])${r.utorid.toLowerCase()}([^a-z0-9]|$)`).test(fname))
  if (byUtorid) return byUtorid
  const byEmail = roster.find(r => r.email && fname.includes(r.email.split('@')[0].toLowerCase()))
  if (byEmail) return byEmail
  if (hints.name) {
    const n = norm(hints.name)
    const m = roster.find(r => norm(r.name) === n)
    if (m) return m
  }
  return null
}

/* ---------- Pairwise similarity (plagiarism check) ---------- */

function shingles(text: string, k = 5) {
  const toks = text.toLowerCase().replace(/#.*$/gm, '').match(/[a-z0-9_]+|[^\sa-z0-9_]/g) ?? []
  const set = new Set<string>()
  for (let i = 0; i + k <= toks.length; i++) set.add(toks.slice(i, i + k).join(' '))
  return set
}

export function similarityPairs(items: { id: string; text: string }[], minPercent: number) {
  const sh = items.filter(i => i.text.length > 200).map(i => ({ id: i.id, s: shingles(i.text) }))
  const out: { a: string; b: string; percent: number }[] = []
  for (let i = 0; i < sh.length; i++) {
    for (let j = i + 1; j < sh.length; j++) {
      const A = sh[i].s, B = sh[j].s
      if (!A.size || !B.size) continue
      let inter = 0
      const [small, big] = A.size < B.size ? [A, B] : [B, A]
      for (const x of small) if (big.has(x)) inter++
      const pct = Math.round((inter / Math.min(A.size, B.size)) * 100)
      if (pct >= minPercent) out.push({ a: sh[i].id, b: sh[j].id, percent: pct })
    }
  }
  return out
}
