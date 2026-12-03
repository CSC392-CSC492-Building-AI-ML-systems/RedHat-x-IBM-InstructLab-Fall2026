# Re-running the flagging experiment on GradeAI's own prompt

## Why

The Group B temperature experiment (job 6696570) used **eval-prompt-v3**. GradeAI sends the training
layout instead (`src/lib/trained.ts`, from Nikita's commit `b13ab4c`). The only difference is the
output-format block: the app's prompt is eval-prompt-v3 without the block that starts
`Write your grade in exactly this format…` and ends `…The Grade must equal the sum of all criterion
points.`

Two other details, for completeness:
- The app trims leading and trailing whitespace from the student answer.
- The system message is identical in both.

`scripts/export-app-prompts.ts` was checked on all 101 Group B v4 cases. Each exported prompt equals the
eval-prompt-v3 prompt with that block removed and the answer trimmed.

So these numbers describe eval-prompt-v3, not the app:
- 16/101 flagged;
- 12/26 error cases caught;
- the 26-case error baseline.

The app currently uses the experiment's setup as **provisional** defaults: 5 check runs, T = 0.3, seeds
301–305, strict rule.

## 1. Export the app's prompts (on any machine with the repo)

```bash
cd app/gradeai
npm install
npm run export:prompts -- ../../test_set/groupB_v4_101.json ~/gradeai-app-prompts/prompts.jsonl
```

- **What it writes:** `prompts.jsonl` (one `{test_id, messages, prompt_sha256}` per case, the same format
  as an eval run's `prompts.jsonl`) and `prompts.jsonl.config.json` (template `gradeai-trained`, dataset
  hash, app commit).
- **Where it can write:** it refuses any path inside the repository, because the file holds test-set
  text.
- **Line endings:** on Windows, a checkout with CRLF line endings changes the dataset's file hash but not
  its content. Run it on Fir or Linux to get the usual `24d7f3bf…` hash in the config.

## 2. Change needed in `run_groupb_temperature.py`

`load_prompts` rebuilds every prompt with eval-prompt-v3 and stops if it differs from the saved one, so
the app's prompts would be rejected. Add a template option that keeps every other check:

```python
# main():
p.add_argument("--template", default="eval-prompt-v3", choices=["eval-prompt-v3", "gradeai-trained"])

# load_prompts(..., template): keep the file-hash and per-prompt-hash checks, and only compare with a
# fresh eval build when the template is eval-prompt-v3:
    if template == "eval-prompt-v3":
        rebuilt = {r["test_id"]: r["messages"] for r in prompt.build_prompts(ds, TEMPLATE)}
        ...existing comparison...
    # the role check (system, user) stays for both

# run(): use args.template wherever TEMPLATE is recorded in config.json.
```

Point `PROMPTS` and `PROMPTS_SHA256` in `groupb_temperature.sbatch` at the exported file, and pass
`--template gradeai-trained`. Parsing does not change: `eval/parse.py` reads replies with or without the
block, which puts the Grade line last.

## 3. Runs

`selection.json` needs the same number of seeds for every temperature.

| Plan | Requests | Time at ~5 s each |
|---|---|---|
| T=0 seeds 1–5, T=0.3 seeds 301–305 | 1,010 | ~1.4 h |
| plus T=0.5 seeds 501–505 | 1,515 | ~2.1 h |

The grade the app reports is the T=0 reply. Use the first T=0 run as the "original grade" when counting
errors against the provisional labels (`reanalyze_label_only.py`).

The **error baseline has to be recounted**, because the T=0 grades themselves may change without the
output-format block.

## 4. What to send back

For each temperature, under the strict and the lenient rule:
- submissions flagged (out of 101);
- error cases caught (out of the new error count);
- the error rate when flagged vs not flagged;
- how many replies failed to parse, which matters more now that the prompt no longer spells out the
  format.

These set the defaults in Settings → Consistency check and replace the v3 numbers in the paper
(§4.3, §6.5).
