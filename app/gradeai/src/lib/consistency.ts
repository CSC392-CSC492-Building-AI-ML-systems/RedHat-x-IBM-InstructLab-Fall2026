/**
 * Consistency check: grade the same submission several more times with a little randomness and
 * flag it when those check runs disagree on a criterion.
 *
 * The rule is the one from the Group B temperature experiment (Sungmin, job 6696570; restated in
 * gradeai-flagging/2_flagging/flag_rules.py). A run's grade for a criterion is the pair (level,
 * points), and only grades the reply parser accepts count:
 *   - strict (main rule): flagged when the valid grades are not all identical;
 *   - lenient: flagged when at least 2 runs are valid and the most common level occurs in at most 3
 *     of them (with 5 runs, a 5-0 or 4-1 split passes, 3-2 / 3-1-1 / 2-2-1 is flagged);
 *   - fewer than 2 valid runs: never flagged. A failed run never creates a flag by itself.
 * A submission is flagged when any criterion is. The reported grade (the T=0 reply) takes no part
 * in the comparison, as in the experiment.
 *
 * The experiment used eval-prompt-v3; GradeAI's prompt has no output-format block, so the default
 * settings (5 runs, T=0.3, strict) are provisional until it is re-run on GradeAI's own prompt
 * (docs/rerun-flagging-on-app-prompt.md).
 */
import type { LevelName, ParsedReply } from './trained'

export type FlagRule = 'strict' | 'lenient'

/** One check run's grade for one criterion. */
export interface RunGrade { level: LevelName; points: number }

export interface Consistency {
  /** Check runs asked for. */
  requested: number
  /** Check runs that came back with at least one usable criterion. */
  readable: number
  /** Per check run, per criterion in rubric order: its grade, or null when that run failed for it. */
  runs: (RunGrade | null)[][]
  /** Criterion IDs (C1, …) whose check runs disagree under `rule`. */
  disagreeing: string[]
  /** Criterion IDs with fewer than 2 usable runs, so they could not be checked. */
  unchecked: string[]
  rule: FlagRule
  temperature: number
  seeds: number[]
}

/** flag_rules.py criterion_flag. `grades` holds one entry per run, null for a failed run. */
export function criterionFlag(grades: (RunGrade | null)[], rule: FlagRule = 'strict'): boolean {
  const valid = grades.filter((g): g is RunGrade => g !== null)
  if (rule === 'strict') return new Set(valid.map(g => `${g.level}|${g.points}`)).size > 1
  if (valid.length < 2) return false
  const counts = new Map<string, number>()
  for (const g of valid) counts.set(g.level, (counts.get(g.level) ?? 0) + 1)
  return Math.max(...counts.values()) <= 3
}

/** flag_rules.py submission_flags, on runs given per run as criterion ID -> grade. */
export function submissionFlags(runs: Record<string, RunGrade | null | undefined>[], ids: string[], rule: FlagRule = 'strict') {
  const perCriterion = Object.fromEntries(ids.map(id => [id, criterionFlag(runs.map(r => r[id] ?? null), rule)])) as Record<string, boolean>
  return { flagged: Object.values(perCriterion).some(Boolean), perCriterion }
}

/** A check run's grades in rubric order, from the reply parser: only criteria with status "ok" count. */
export function runGrades(p: ParsedReply): (RunGrade | null)[] {
  return p.criteria.map(c => (c.status === 'ok' && c.level !== null && c.points !== null ? { level: c.level, points: c.points } : null))
}

/** Compare the parsed check runs of one submission. `ids` are the rubric's criterion IDs in order. */
export function checkConsistency(checks: ParsedReply[], ids: string[], opts: { requested: number; rule: FlagRule; temperature: number; seeds: number[] }): Consistency {
  const runs = checks.map(runGrades)
  const column = (i: number) => runs.map(r => r[i] ?? null)
  const disagreeing = ids.filter((_, i) => criterionFlag(column(i), opts.rule))
  const unchecked = ids.filter((_, i) => column(i).filter(Boolean).length < 2)
  return {
    requested: opts.requested,
    readable: runs.filter(r => r.some(Boolean)).length,
    runs,
    disagreeing,
    unchecked,
    rule: opts.rule,
    temperature: opts.temperature,
    seeds: opts.seeds,
  }
}

/** Share of the checked criteria on which the check runs agreed, 0–100; null when none could be checked. */
export function agreementPercent(c: Consistency, criteriaCount: number): number | null {
  const checked = criteriaCount - c.unchecked.length
  if (checked <= 0) return null
  return Math.round(100 * (checked - c.disagreeing.filter(id => !c.unchecked.includes(id)).length) / checked)
}

/** Why a grade should go to a TA, judged from its check runs. Empty when they agree. */
export function consistencyFlags(c: Consistency, names: Record<string, string> = {}): string[] {
  const label = (id: string) => (names[id] ? `${id} (${names[id]})` : id)
  if (c.requested > 0 && c.readable < 2) {
    return [`Consistency not checked: ${c.readable} of ${c.requested} check runs could be read`]
  }
  return c.disagreeing.length ? [`Check runs disagree on ${c.disagreeing.map(label).join(', ')}`] : []
}

/** Whether a grade passed the consistency check (checked, and no criterion disagreed). */
export function passedConsistency(c: Consistency | null | undefined): boolean {
  return !!c && c.requested > 0 && c.readable >= 2 && c.disagreeing.length === 0
}
