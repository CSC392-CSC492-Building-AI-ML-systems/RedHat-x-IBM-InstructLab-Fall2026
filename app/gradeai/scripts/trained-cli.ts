// Bridge for scripts/test_trained.py: reads one JSON request per line on stdin, answers one JSON line.
//   {"op": "yaml", "text": "..."}                         -> parsed value
//   {"op": "render", "source": {...rubric yaml...}}       -> {"context": "...", "user": "...", "problems": [...]}
//   {"op": "parse", "source": {...}, "reply": "..."}      -> parsed reply
import { createInterface } from 'node:readline'
import { parseYaml } from '../src/lib/yaml'
import { buildTrainedUserMessage, parseTrainedReply, renderContext, rubricFromTrainingSource, trainedFormatProblems } from '../src/lib/trained'

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  let res: unknown
  try {
    if (req.op === 'yaml') res = { value: parseYaml(req.text) }
    else {
      const r = rubricFromTrainingSource(req.source)
      if (!r) throw new Error('not a training rubric')
      if (req.op === 'render') res = { context: renderContext(r), user: buildTrainedUserMessage(r, req.answer ?? 'ANSWER'), problems: trainedFormatProblems(r) }
      else if (req.op === 'parse') res = parseTrainedReply(req.reply, r)
      else throw new Error(`unknown op ${req.op}`)
    }
  } catch (e) {
    res = { error: String((e as Error).message ?? e) }
  }
  process.stdout.write(JSON.stringify(res) + '\n')
})
