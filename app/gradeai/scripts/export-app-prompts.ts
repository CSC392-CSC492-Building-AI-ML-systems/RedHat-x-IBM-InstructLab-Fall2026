// Write GradeAI's exact grading prompts for a test set, in eval/prompt.py's prompts.jsonl format.
//
//   npm run export:prompts -- ../../test_set/groupB_v4_101.json /some/folder/outside/the/repo/prompts.jsonl
//
// The output holds test-set text, so it must be written outside the repository (the script refuses
// a path inside it). Next to it, <out>.config.json records the template, dataset hash and app commit.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { APP_TEMPLATE, appPromptsForDataset } from '../server/prompt-export'
import { TRAINED_SYSTEM_PROMPT } from '../src/lib/trained'
import { DEFAULT_SETTINGS } from '../src/lib/defaults'

function repoRoot(start: string): string | null {
  for (let d = path.resolve(start); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d
    if (path.dirname(d) === d) return null
  }
}

const [datasetPath, outPath] = process.argv.slice(2)
if (!datasetPath || !outPath) {
  console.error('usage: npm run export:prompts -- <dataset.json> <out.jsonl>')
  process.exit(2)
}
const root = repoRoot(process.cwd())
const out = path.resolve(outPath)
if (root && (out + path.sep).toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
  console.error(`Refusing to write test-set prompts inside the repository (${root}). Choose a folder outside it.`)
  process.exit(2)
}
if (fs.existsSync(out)) {
  console.error(`${out} already exists; results are never overwritten.`)
  process.exit(2)
}

const raw = fs.readFileSync(datasetPath)
const { records, truncated } = appPromptsForDataset(JSON.parse(raw.toString('utf8')))
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, records.map(r => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })

let commit: string | null = null
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } catch { /* not a git checkout */ }
const fileSha = createHash('sha256').update(fs.readFileSync(out)).digest('hex')
fs.writeFileSync(`${out}.config.json`, JSON.stringify({
  template: APP_TEMPLATE,
  about: 'GradeAI grading prompts (src/lib/trained.ts): the training layout, with no output-format block, unlike eval-prompt-v3.',
  dataset: { path: path.resolve(datasetPath), sha256: createHash('sha256').update(raw).digest('hex') },
  prompts_sha256: fileSha,
  cases: records.length,
  truncated_answers: truncated,
  max_input_chars: DEFAULT_SETTINGS.maxInputChars,
  system_prompt: TRAINED_SYSTEM_PROMPT,
  app_commit: commit,
  created_at: new Date().toISOString(),
}, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })

console.log(`Wrote ${records.length} prompts to ${out} (SHA-256 ${fileSha})${truncated ? `; ${truncated} answers were cut to ${DEFAULT_SETTINGS.maxInputChars} characters` : ''}.`)
