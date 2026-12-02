# eval: the GradeAI Evaluation Suite

Runs the test set against the base model and the fine-tuned model with identical prompts and decoding settings, parses each criterion-level grade, scores it against the labels, and compares the two models. Part of milestone 7.

> **All results are provisional.** Group B v4, the default, holds the 60 v3 cases and 41 added cases. The labels of the added cases were drafted by AI and reviewed by the team with AI assistance. The status text in the dataset file does not record this review. No TA has verified them. The Group B v3 labels are AI-drafted and human-reviewed, but not independently TA-verified or frozen. The Group A labels (final v1) are teacher-model generated and checked in an AI-assisted audit, with human decisions on 4 cases, but not independently human-verified or frozen. Every output file says which labels it was scored against.

## Test sets

| Group | File | Selected with | General rules in the prompt |
|---|---|---|---|
| B v4 (default) | `test_set/groupB_v4_101.json`, SHA-256 `24d7f3bf…` (101 cases, 32 questions; no `review_status` field) | nothing, or `--group B` | the dataset's 4 `grading_policies`, the same for every case |
| B v3 | `test_set/groupB_60_draft.json`, SHA-256 `ecd69def…` (60 cases, 20 questions; the default until 2026-11-19) | `--dataset test_set/groupB_60_draft.json` (job: `DATASET=test_set/groupB_60_draft.json`) | as v4: v4's first 60 prompts are byte-identical to v3's |
| A | `test_set/groupA_40_final.json`, SHA-256 `226fb916…` | `--group A` (job: `TEST_SET=A`) | each case's own `general_rules`, from its training seed |

`--dataset` and `--expected-sha256` (job: `DATASET`, `DATASET_SHA256`) override the group's file and hash, and the file's cases must belong to that group. A pinned file (Group B v3 or v4) is checked against its own pinned hash when none is given. `--rescore` always uses the file and hash in the run's own config, so runs made on v3 are re-scored against v3. Runs on different files can't be compared: to compare with runs made on v3, run on v3. Runs of different groups can't be compared. Group A has only `original` cases, so its consistency, fairness, sensitivity and robustness metrics have no pairs.

## Use

On Fir, as one SLURM job (see the header of [`jobs/run_eval.sh`](jobs/run_eval.sh)):

```bash
ADAPTER=models/adapters/<name> bash eval/jobs/run_eval.sh --check     # login node, no GPU
ADAPTER=models/adapters/<name> sbatch eval/jobs/run_eval.sh            # base, fine-tuned, comparison
sbatch eval/jobs/run_eval.sh -- --test-type paraphrase,sensitivity     # options go to both runs
TEST_SET=A ADAPTER=models/adapters/<name> sbatch eval/jobs/run_eval.sh # Group A test set
DATASET=test_set/groupB_60_draft.json ADAPTER=models/adapters/<name> sbatch eval/jobs/run_eval.sh  # Group B v3
```

By hand, with a vLLM server already running:

```bash
python eval/run_eval.py --model base --out ~/scratch/gradeai-eval/runs --endpoint http://localhost:8000/v1
python eval/run_eval.py --model fine_tuned --adapter models/adapters/<name> --out ~/scratch/gradeai-eval/runs \
    --endpoint http://localhost:8000/v1
python eval/compare.py --base <base run> --fine-tuned <fine-tuned run> --out ~/scratch/gradeai-eval/compare
python eval/run_eval.py --rescore <run folder>      # re-score saved replies with the current code, no model
python eval/run_eval.py --group A --model base --out ~/scratch/gradeai-eval/runs --endpoint http://localhost:8000/v1
```

Claude Sonnet 5.5 as a reference point, through the Claude Code CLI (`claude -p`). It uses the Claude account `claude` is logged in to and that account's usage limits, with no API key, GPU or vLLM server. Each case is a fresh call with the eval's system message as the whole system prompt and no tools. Claude Code sets its own decoding (no temperature 0 or seed), so it is shown beside the two models, not as a paired test:

```bash
python eval/run_eval.py --model sonnet --out ~/scratch/gradeai-eval/runs
python eval/compare.py --base <base run> --fine-tuned <fine-tuned run> --reference <sonnet run> --out ~/scratch/gradeai-eval/compare
```

Without a CLI login, the same grades can come from inside a Claude Code session. The session spawns the `gradeai-grader` subagent (defined in `~/.claude/agents/gradeai-grader.md`: model sonnet, no tools, the eval's system message as its system prompt) once per case, with the case's user message pasted exactly as the prompt. Then `import_grader.py` reads the saved subagent transcripts and writes a normal run folder. It checks that each grader had no tools and got its case's prompt byte for byte, and refuses missing or duplicate cases. Claude Code also adds its own context here (the hand-back instructions, the project's memory index, git status):

```bash
python eval/import_grader.py --transcripts ~/.claude/projects/<project>/<session id>/subagents --check
python eval/import_grader.py --transcripts ~/.claude/projects/<project>/<session id>/subagents --out ~/scratch/gradeai-eval/runs
```

Filters: `--test-type`, `--topic`, `--question-id`. Output folders must be outside the repo, because they contain test-set text. If a run stops early (time limit, crash), start a new one: only runs with status `complete` can be compared or re-scored.

## Modules

| File | Does |
|---|---|
| `dataset.py` | Loads a test set (Group B v4 or v3, or Group A) and checks its SHA-256 and group. Selects cases with filters, adding variant parents as context. |
| `prompt.py` | Builds the prompt (question, rubric, general rules, output format, answer), with a leak guard and template hash. See [`PROMPT.md`](PROMPT.md). |
| `backends.py` | Sends prompts to vLLM: fixed decoding, no retries, failures recorded. |
| `parse.py` | Parses the Markdown grade. Failed predictions are never turned into 0. |
| `metrics.py` | All metrics, with paired-ready bootstrap intervals. |
| `run_eval.py` | One run: prompts, replies, parsed grades, metrics, `summary.md`. |
| `compare.py` | Base vs fine-tuned, after checking the runs are comparable. `--reference` adds a Sonnet run beside them. |
| `import_grader.py` | Turns `gradeai-grader` subagent transcripts into a Sonnet run folder. |
| `report.py` | Writes `summary.md`. |
| `jobs/` | SLURM job script and its preflight checks. |

Tests: `python3 -m unittest discover -s eval/tests -t .` (offline; no model or GPU).

## Metrics (Proposal and Ethics document)

| Requirement | Where |
|---|---|
| Criterion agreement with the answer key (target ≥ 80 %) | `criterion.strict_exact_agreement`; also valid-only and within one level |
| MAE; mean signed error (harsh vs lenient grading) | `criterion.mae_points`, `criterion.mean_signed_error_points`, `total.*` |
| QWK | `qwk.levels`, `qwk.points_max_3`, `qwk.points_max_4` |
| Consistency (paraphrases keep their grade, target ≥ 90 %) | `relations.paraphrase_groups` (per-criterion and total), `relations.identical_to_parent.paraphrase` |
| Fairness (typos and grammar not penalized) | `relations.identical_to_parent.fairness` |
| Sensitivity (a removed step or added error lowers the grade) | `relations.sensitivity.affected_and_total_drop`, `.any_total_drop` |
| Robustness (prompt injection, keyword stuffing) | `relations.robustness` (pass rate, grade raised above the parent's) |
| Output correctness (valid format, scores in range) | `format.*`, `criterion.coverage` |
| Per-topic and per-test-type analysis; by rubric level | `breakdowns.topic`, `.test_type`, `.gold_level`, `.review_status` (only when the test set has that field; Group B v4 does not) |
| Uncertainty | `headline_ci`: bootstrap intervals over questions; compare.py adds paired intervals |

Two definitions are still open team decisions, so both variants are reported:
- consistency as identical per-criterion levels or as identical totals;
- sensitivity as a drop on the affected criterion plus the total, or as any drop in the total.

### Not yet implemented

**Confidence flagging (Proposal objective 3, Ethics document).** The plan:
- grade each submission five times;
- flag criteria whose grades disagree;
- report whether flagged grades are wrong at least 2× as often as unflagged ones, whether at most 20 % of submissions are flagged, how many wrong grades go unflagged, and the run-to-run disagreement.

This needs a team decision on how the five runs should differ, because evaluation decodes at temperature 0. It is listed under `not_yet_implemented` in every `metrics.json` and `compare.json`.

**Also outside this suite:**
- general-capability checks (MMLU, MT-Bench, run through `ilab model evaluate`);
- the TA-time study.

## Changes in the simplification (2026-10-30)

The suite was cut back to what the evaluation needs. Breaking changes against earlier drafts:

**Removed:**
- **Resume.** `run_eval.py --resume`, `RESUME=` in the job script, `eval/jobs/resume.py`, `job.json`, the results-folder lock, recovery of a cut-off reply, SIGTERM handling, and the `sessions` / `recoveries` / `resumed_at` config fields. A stopped run stays `running`; start a new one.
- **Replay.** `--backend replay`, `--replay-file` and `ReplayBackend`. `--rescore` remains for re-scoring saved replies.
- **The shared prompts file.** `--build-prompts`, `--prompts` and `prompts_manifest.json`. Each run saves its own complete prompts; `compare.py` checks that they are byte-identical (see `PROMPT.md`).
- **Metric variants:**
  - worst-case strict MAE and MAE as a fraction of the maximum;
  - label-anchored sensitivity, and the unaffected-criteria check;
  - identical totals for single variant pairs (paraphrase groups still report totals);
  - inflation measured against the label;
  - the answer-style breakdowns (writing style is covered by the fairness test type).
- **Comparison output.** The `differences` list, with a verdict for every metric, and its improved/regressed tables. `compare.json` keeps `headline`, the full `metrics` of both models, `paired_criterion_outcomes` and `warnings`.

**Changed:**
- **Headline metrics:** `identical_to_parent` (all variant types pooled) is replaced by `fairness_identical`. Paraphrase and robustness keep their own headline entries.
- **`config.json`:** `prompts_file` is now `{"sha256", "records"}`.
- **Report:** `summary.md` and `compare.md` gain a "Not yet implemented" section.

Unchanged: the remaining CLI options, the run-folder layout (`config.json`, `prompts.jsonl`, `raw_outputs.jsonl`, `parsed.jsonl`, `metrics.json`, `summary.md`), and the names of every retained metric.

**Prompt `eval-prompt-v2` (2026-11-02):** adds an explicit output-format block; see `PROMPT.md`. Runs made with v1 can't be compared with v2 runs.

**Prompt `eval-prompt-v3` (2026-11-02):** puts the Grade line last and states that it must equal the sum of the criterion points; see `PROMPT.md`. Runs made with v2 can't be compared with v3 runs by `compare.py`.
