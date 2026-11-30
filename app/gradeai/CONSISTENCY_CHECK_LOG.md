# Design log: consistency flagging (branch `consistency-flagging`)

Running notes for the PR. The branch is from `main` @ `443b710`, which includes the `pdf-ocr` PR and
Nikita's model-layer commit `b13ab4c`. It replaces the earlier local branch `grading-consistency`
(`d6eaf99`), which was built on the old JSON prompt.

## Problem

After `b13ab4c`, grades come from the trained Markdown format and `confidence` is `null`, so nothing
decides which grades a TA should look at, apart from format problems, OCR and truncation. Bulk approve
also matched nothing, because it required `confidence ≥ threshold`.

Sungmin's Group B temperature experiment (job 6696570) tested a rule for this:
- grade every submission 5 more times at T=0.3 with seeds 301–305;
- flag it when those runs disagree on any criterion's `(level, points)`.

At T=0.3 it flagged 16 of 101 submissions, catching 12 of the 26 that had grading errors (75% of
flagged submissions had errors, against 16.5% of the others).

## The prompt mismatch

The experiment, like every eval run, used **eval-prompt-v3**. GradeAI sends the training layout instead,
which has no output-format block. `npm run export:prompts` showed that on all 101 Group B v4 cases the
app's prompt is exactly eval-prompt-v3 with that block removed and the answer trimmed.

**What transfers:**
- the mechanism;
- the rule;
- the parser. `parseTrainedReply` reads both layouts, so the check runs are compared on the same values
  his rule uses.

**What doesn't:**
- the flag rate;
- the share of errors caught;
- the 26-error baseline. The T=0 grades can change without the block.

Decision (option A): keep Nikita's training-layout prompt, ship the experiment's setup as
**provisional** defaults, and re-run the experiment on the app's own prompts. See
`docs/rerun-flagging-on-app-prompt.md`.

## What changed

| Area | Change |
|---|---|
| `src/lib/consistency.ts` (new) | Port of `flag_rules.py`: `criterionFlag` (strict/lenient), `submissionFlags`, plus `checkConsistency`, `agreementPercent`, `consistencyFlags`, `passedConsistency`. |
| `scripts/gradeai_worker.py` | 1.1.0. If a task has `check`, the worker sends `runs` extra requests at `temperature` with `seed = seedBase + i` (and `top_p: 1`), at the same time as the T=0 request. It posts `checks[]` and `finish_reason`. A failed check run becomes `""` and never fails the file. |
| `server/queue.ts` | `checkSpec()` from settings, fixed in the task payload when the file is queued. `claim()` sends `check`. `complete()` keeps `b13ab4c`'s grade from the T=0 reply, parses each check run, flags, and sets `confidence` and `consistency`. It also flags a reply that hit `max_tokens`. `migrateSettings()` is new (below). |
| `server/index.ts`, `server/docs.ts` | `/api/worker/result` accepts `checks` and `finish_reason`. `consistency` is a server-only submission field. |
| `src/lib/types.ts`, `defaults.ts` | Settings `checkRuns` 5, `checkTemperature` 0.3, `checkSeedBase` 301, `flagRule` strict. `Submission.consistency`. `AWAITING_SIGNOFF`. |
| UI | **Settings:** a Consistency Check section, and a "Check runs agreed" line under Model Info. **Submissions:** a per-file `runs =` / `runs ≠ C2` badge, and bulk approve fixed. **ReviewModal:** each criterion lists the check runs' grades, and the side box shows runs read, T and rule. |
| `scripts/mock-model.py` | Check runs match the main reply. An `UNSURE` answer gets a level drawn from the seed and the answer on C1, so it is flagged reproducibly. |
| `server/prompt-export.ts`, `scripts/export-app-prompts.ts` (new) | `npm run export:prompts` writes the app's exact prompts in `prompts.jsonl` format, using the same hash as `messages_sha256`. It refuses paths inside the repo (test-set guard). |
| `docs/rerun-flagging-on-app-prompt.md` (new) | The change Sungmin's run script needs, the runs to do, and what to report back. |
| `tests/consistency.test.ts` (new) | 16 tests: the `flag_rules.py` examples, the lenient splits, parsed runs, the export hash checked against Python, and the queue end to end on a temporary database. |

## Design decisions

1. **The grade is always the T=0 reply.** Check runs only decide the flag. Sungmin found that a
   majority vote did not improve accuracy, and T=0 keeps regrades reproducible. If the T=0 reply can't be
   read, the file is retried; a check run is never promoted to the grade.
2. **The rule matches `flag_rules.py`.** Only criteria the parser accepts count: a missing line, an
   unknown level, or points that don't match the level all count as a failed run for that criterion.
   Fewer than 2 valid runs means the criterion is never flagged. The T=0 grade isn't compared.
3. **One deliberate deviation:** if fewer than 2 check runs can be read at all, the file gets
   "Consistency not checked". In the experiment a failure never flagged on its own. In the app, silence
   would let an old worker (which sends no `checks`) or a failing check path approve grades unchecked.
   A criterion with too few valid runs while others are fine is shown as unchecked in the review window,
   but isn't flagged, matching the experiment.
4. **Separate seeded requests, not vLLM `n`.** This matches how the experiment sampled (one seed per
   request), and records each run's seed. vLLM's prefix cache shares most of the prompt processing, and
   the requests go out together so vLLM batches them.
5. **`confidence` is the % of checkable criteria where the runs agreed.** It reuses the existing field and
   displays. `null` means not checked.
6. **The check settings are fixed when a file is queued**, so changing them mid-batch can't mix rules.
   Tasks queued before this change use the current settings.
7. **Bulk approve** takes only `review` grades that passed the check, have no `formatIssues` and no
   similarity flag, and whose only reason is `AWAITING_SIGNOFF`. An OCR or truncation flag still needs a
   person.
8. **System-message migration (model-layer fix).** `settings/course` is written only on first setup, so
   databases created before `b13ab4c` kept "…reply with JSON only." and grading kept sending it. At
   startup, a saved message that exactly equals that old default is replaced with the training one. A
   message someone wrote themselves is kept, and Nikita's Settings warning still applies.
9. **Rubric import is unchanged.** YAML and JSON rubrics are read in the browser without the model. Only
   PDF, Word and text documents go to the model, with JSON structured output. A merged deployment has no
   base model to send them to.

## Shortfalls and tradeoffs

- **The defaults are unvalidated on the app's prompt** until the re-run. The paper's §4.3 and §6.5 cite
  the v3 numbers.
- **Consistency is not correctness.** In the experiment about half of the wrong grades were not caught,
  because the model repeated the same mistake in every run.
- **Cost:** 6 requests per file instead of 1. `WORKER_CONCURRENCY` (8 files) now means up to 48
  concurrent requests.
- **Old workers:** a worker older than 1.1.0 sends no checks, so every file is flagged "Consistency not
  checked". It's visible and safe; the fix is to update the worker. The worker runs on your own
  computer since the merge, so it updates with `git pull`.
- **T=0 is not perfectly deterministic** on vLLM: the experiment saw 1 of 101 flagged even at T=0.

## Verification

- `npm run typecheck` passes.
- `npm test`: 41 of 41 pass, including the 16 new ones.
- `test_trained.py` (Nikita's parity check): 48 rubrics, 816 replies, all match. On Windows I ran it
  directly with `python`, since `npm run test:trained` calls `python3`.
- `npm run export:prompts` on Group B v4: 101 prompts, with the hash matching `messages_sha256` for all
  of them. Each is the eval-prompt-v3 prompt minus its output-format block.
- **End to end with the mock:** see the PR description.
