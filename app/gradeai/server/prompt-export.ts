/* The exact grading prompts GradeAI sends, written in the evaluation suite's prompts.jsonl format,
   so an experiment on Fir (e.g. the flagging temperature experiment) can measure the app's own
   prompt instead of eval-prompt-v3. Used by scripts/export-app-prompts.ts. */
import { createHash } from 'node:crypto'
import { DEFAULT_SETTINGS } from '../src/lib/defaults'
import { buildTrainedUserMessage, rubricFromTrainingSource, trainedFormatProblems, TRAINED_SYSTEM_PROMPT } from '../src/lib/trained'

export const APP_TEMPLATE = 'gradeai-trained'

export type ChatMessage = { role: 'system' | 'user'; content: string }

/** json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")), for the JSON values
 *  a prompt record holds (strings, numbers, arrays, plain objects). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** eval/prompt.py's messages_sha256. */
export function messagesSha256(messages: ChatMessage[]): string {
  return createHash('sha256').update(canonicalJson(messages), 'utf8').digest('hex')
}

export interface PromptRecord { test_id: string; messages: ChatMessage[]; prompt_sha256: string }

interface TestCase { test_id: string; question: string; rubric: unknown[]; student_answer: string }

/**
 * One record per case, in dataset order. Only question, rubric and student_answer are read from a
 * case, plus the dataset's grading_policies as the General rules (as eval/prompt.py does for Group B).
 * The answer goes through the same cut to maxInputChars as an upload does.
 */
export function appPromptsForDataset(dataset: { test_cases?: TestCase[]; grading_policies?: unknown[] }, maxInputChars = DEFAULT_SETTINGS.maxInputChars) {
  const cases = dataset.test_cases ?? []
  if (!cases.length) throw new Error('the dataset has no test_cases')
  const rules = (dataset.grading_policies ?? []).map(String)
  let truncated = 0
  const records: PromptRecord[] = cases.map(c => {
    const r = rubricFromTrainingSource({ question: c.question, rubric: c.rubric, general_rules: rules }, c.test_id)
    if (!r) throw new Error(`${c.test_id}: the rubric is not in the training format`)
    const problems = trainedFormatProblems(r)
    if (problems.length) throw new Error(`${c.test_id}: ${problems[0]}`)
    if (c.student_answer.length > maxInputChars) truncated++
    const messages: ChatMessage[] = [
      { role: 'system', content: TRAINED_SYSTEM_PROMPT },
      { role: 'user', content: buildTrainedUserMessage(r, c.student_answer.slice(0, maxInputChars)) },
    ]
    return { test_id: c.test_id, messages, prompt_sha256: messagesSha256(messages) }
  })
  return { records, truncated }
}
