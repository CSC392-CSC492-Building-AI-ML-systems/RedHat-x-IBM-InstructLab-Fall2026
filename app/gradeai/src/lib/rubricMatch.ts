import type { Rubric } from './types'

// Guesses which rubric a student answer belongs to, so GradeAI can warn before a batch is graded
// against the wrong question. It compares words: a word that appears in only one rubric (say
// "fibonacci" or "leaves") counts for a lot, a word every rubric uses ("proof", "induction")
// for almost nothing.

const STOP = new Set(`
the and for are but not you all any can had her was one our out has him his how its may new now
see two who did get let put say she too use that this with from have they will your what when
which their there then them than been were into more also some such only other each must every
both does done just like over same very most made make after before where while about these
those between because through under using used gives give given show shows shown states state
stated answer student students point points mark marks full partial minimal none credit level
levels criterion criteria earns earn grade graded grading rule rules general correct correctly
wrong missing step steps hence thus therefore so proof prove proves proved holds hold true false
assume assumes assumed case cases let
`.trim().split(/\s+/))

function tokens(text: string): Set<string> {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const w of lower.split(/[^a-z]+/)) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w)
  }
  // Bits of math such as F_n, (3/2)^(n-2), n^2, T(n/2) or 2^i: often the only words that tell
  // two induction questions apart.
  for (const m of lower.match(/[a-z0-9_^/()+\-]+/g) ?? []) {
    if (!/[_^/]/.test(m)) continue
    const t = m.replace(/[()]/g, '').replace(/^[_^/+\-]+|[_^/+\-]+$/g, '')
    if (t.length >= 3 && /[a-z0-9]/.test(t)) out.add(t)
  }
  return out
}

function rubricText(r: Pick<Rubric, 'name' | 'question' | 'criteria'>): string {
  const parts = [r.name.replace(/_/g, ' '), r.question ?? '']
  for (const c of r.criteria) {
    parts.push(c.name, c.description ?? '')
    for (const l of c.levels ?? []) parts.push(l.description ?? '')
  }
  return parts.join(' ')
}

export interface RubricIndex {
  ids: string[]
  sets: Set<string>[]
  idf: Map<string, number>
  norms: number[]
}

export function indexRubrics(rubrics: Pick<Rubric, 'id' | 'name' | 'question' | 'criteria'>[]): RubricIndex {
  const sets = rubrics.map(r => tokens(rubricText(r)))
  const df = new Map<string, number>()
  for (const s of sets) for (const t of s) df.set(t, (df.get(t) ?? 0) + 1)
  const n = rubrics.length
  const idf = new Map<string, number>()
  for (const [t, d] of df) idf.set(t, Math.log((n + 1) / d))
  const norms = sets.map(s => Math.sqrt([...s].reduce((a, t) => a + (idf.get(t) ?? 0) ** 2, 0)) || 1)
  return { ids: rubrics.map(r => r.id), sets, idf, norms }
}

/** Rubric ids ranked by how well `text` matches them, best first, with a 0..1 score. */
export function rankRubrics(text: string, index: RubricIndex): { id: string; score: number }[] {
  const ans = tokens(text)
  const known = [...ans].filter(t => index.idf.has(t))
  const ansNorm = Math.sqrt(known.reduce((a, t) => a + (index.idf.get(t) ?? 0) ** 2, 0)) || 1
  return index.ids
    .map((id, i) => {
      let dot = 0
      for (const t of known) if (index.sets[i].has(t)) dot += (index.idf.get(t) ?? 0) ** 2
      return { id, score: dot / (ansNorm * index.norms[i]) }
    })
    .sort((a, b) => b.score - a.score)
}

/**
 * The rubric this answer clearly belongs to, or null when it's unclear (too little text, or no
 * rubric stands out). "Clearly" means the best match scores well and beats the runner-up by a margin.
 */
export function clearBestRubric(text: string, index: RubricIndex): string | null {
  if (index.ids.length < 2 || text.trim().length < 80) return null
  const [best, second] = rankRubrics(text, index)
  if (!best || best.score < 0.08) return null
  if (second && best.score < second.score * 1.5) return null
  return best.id
}
