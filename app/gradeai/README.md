# GradeAI

AI-assisted grading for CSC236. GradeAI runs on your computer at `http://localhost:8080`. You upload student work, your **fine-tuned model running on Fir** grades it against the course rubric, and you review, approve and export the grades for Crowdmark.

```
 Your computer                                              Fir
 ┌──────────────────────────────────────────┐              ┌──────────────────────────────┐
 │ browser ─▶ GradeAI (npm start)           │              │ Slurm job on one H100        │
 │            · website, rubrics, grades    │   SSH tunnel │ · vLLM serving               │
 │            · grading queue               │◀────────────▶│   models/merged-v2clean      │
 │ worker (npm run model:connect) ──────────┼──────────────┼─▶ random port + key per job  │
 └──────────────────────────────────────────┘              └──────────────────────────────┘
```

- `npm run model:connect` submits the model job on Fir if none is running, waits for it, opens an SSH tunnel to it, and starts the worker. The worker takes queued files from GradeAI, sends them through the tunnel to the model, and saves the grades.
- When the model isn't connected, uploads wait as **Waiting for model** and grade on their own once it connects.
- Student work stays on your computer and your Fir allocation, except scans when a Gemini key is set ([below](#handwritten-ocr-with-gemini-optional)). GradeAI only accepts connections from this computer.

New here? Follow the [walkthrough](#walkthrough-grading-a-batch-start-to-finish).

## What's in here

| Path | What it is |
|---|---|
| `src/` | React + TypeScript frontend |
| `server/` | Node server: sign-in, API, live updates, uploads, grading queue, OCR |
| `src/lib/trained.ts` | The training format: system message, question + rubric layout, reply reader (ported from `eval/prompt.py` and `eval/parse.py`) |
| `src/lib/consistency.ts` | Consistency check rules |
| `src/lib/grading.ts` | Reading rubric documents, roster matching, plagiarism check |
| `scripts/test_trained.py` | Checks `trained.ts` against the repo's `eval/` code and `data/rubrics/` (`npm run test:trained`) |
| `scripts/fir.sh` | Runs the model on Fir from your computer (`npm run model:…`) |
| `scripts/gradeai_worker.py` | Worker that connects GradeAI to the model |
| `scripts/setup.mjs` | One-time setup of `.env` (`npm run setup`) |
| `deploy/fir/` | Goes on Fir: model job, its helper, LoRA merge, setup script |
| `scripts/mock-model.py` | Fake model for trying GradeAI without Fir |

## Walkthrough: grading a batch, start to finish

Two ways to run it:

- **A. With our fine-tuned model on Fir.** You need an Alliance account with access to `def-engine14` (with Duo), and a Mac, Linux or WSL: the `model:` commands are bash scripts that use `ssh`.
- **B. On your own computer, with a stand-in model.** No Fir needed, for looking around. A fake model answers in the real format with made-up grades.

From Step 3 on, both are the same. The screenshots use path B with five made-up students.

### Step 1. Install (once)

You need Node.js 22.13 or newer and Python 3. Keep the repo out of folders synced by iCloud, OneDrive or Dropbox: they make GradeAI hang on start and can corrupt its database.

```bash
cd app/gradeai
npm install
npm run setup -- <your-alliance-username>   # writes .env (any name works for path B)
npm run build                               # run again after every git pull
```

### Step 2A. Connect the model on Fir

Once per person, install the job scripts on your Fir account. Each command asks for your password and Duo. The second ends with **"Fir is ready"**. The merged model is already in the project folder, so there's nothing to download.

```bash
rsync -a --delete deploy/fir/ <you>@fir.alliancecan.ca:gradeai-setup/
ssh <you>@fir.alliancecan.ca 'bash -l gradeai-setup/setup-fir.sh'
```

Each time you grade, open two terminals in `app/gradeai`:

```bash
npm start               # terminal 1, then open http://localhost:8080
npm run model:connect   # terminal 2: approve Duo, answer Y, leave it open
```

Terminal 2 goes through three stages:
1. **`waiting for a GPU`:** a few minutes to over an hour. Shorter jobs start sooner, so set `MODEL_HOURS=2` in `.env` if you won't need the default 4 hours.
2. **`preparing the model…`:** about **35 minutes**. On a node whose GPU doesn't work, it starts a new job on another node by itself.
3. **Model online:** shown in the sidebar.

Files uploaded in the meantime wait and grade once the model connects.

When you're done, press Ctrl-C in terminal 2, then run `npm run model:stop` to free the GPU. Running `model:connect` again reconnects to a running job with no wait. To see why a job ended, use `npm run model:why`, or check [Troubleshooting](#troubleshooting).

### Step 2B. Or: run the stand-in model

Open three terminals in `app/gradeai`:

```bash
npm start                                      # terminal 1
python3 scripts/mock-model.py 8001 local-key   # terminal 2 (Windows: python)
```

Terminal 3, macOS or Linux:

```bash
set -a; source .env; set +a
GRADEAI_URL=http://127.0.0.1:8080 GRADEAI_WORKER_TOKEN=$WORKER_TOKEN \
  VLLM_URL=http://127.0.0.1:8001/v1 VLLM_API_KEY=local-key MODEL_NAME=mock python3 scripts/gradeai_worker.py
```

Terminal 3, Windows PowerShell:

```powershell
$env:GRADEAI_URL = "http://127.0.0.1:8080"
$env:GRADEAI_WORKER_TOKEN = (Select-String -Path .env -Pattern '^WORKER_TOKEN=(.*)').Matches[0].Groups[1].Value
$env:VLLM_URL = "http://127.0.0.1:8001/v1"; $env:VLLM_API_KEY = "local-key"; $env:MODEL_NAME = "mock"
python scripts/gradeai_worker.py
```

To see the review flags:
- an answer containing `UNSURE` makes its check runs disagree;
- an answer containing `MALFORMED` makes the reply skip a criterion.

### Step 3. Create the first account

Open `http://localhost:8080` and create the administrator account. It's stored only on this computer.

![First-run setup screen](docs/images/guide/01-setup.png)

The Dashboard shows the grades waiting for review, and **Model online** at the bottom of the sidebar.

![Dashboard](docs/images/guide/02-dashboard.png)

### Step 4. Pick a rubric

A rubric covers one question, in the training format:
- the question;
- criteria C1, C2, …, each with `full` / `partial` / `minimal` / `none` levels;
- general rules.

Two come preloaded. Upload more from `data/rubrics/*.yaml` under **Rubrics**. A PDF or Word rubric also works while the model is connected. The editor lists anything missing, and **Show what the model sees** prints the exact prompt.

![Rubrics page](docs/images/guide/03-rubrics.png)

### Step 5. Upload a batch

On **Grade Batch**:
1. Pick the rubric.
2. Drop in the files: `.txt`, `.pdf`, `.docx`, `.tex`, `.py`, scans, photos, or a `.zip`. Use one student per file; the name comes from the file name.
3. Press **Start Grading**.

If some files look like answers to a different question, GradeAI warns you and can grade each with its matching rubric. Scans go through [OCR](#handwritten-ocr-with-gemini-optional) first.

![Grade Batch page](docs/images/guide/04-grade-batch.png)

Each file gets its grade at temperature 0 plus 5 check runs at temperature 0.3. On Fir, expect about a minute per file, with several files graded at a time.

### Step 6. Review

Every grade waits in **Submissions** for a TA. The **Model reply** column shows two marks per file:

| Mark | Meaning |
|---|---|
| `✓ ok` / `⚠ check` | The reply was (or wasn't) in the trained format and added up |
| `runs =` / `runs ≠ C1` | The 5 check runs agreed on every criterion, or disagreed on C1, so look there first |

![Submissions list](docs/images/guide/05-submissions.png)

- **Approve N whose check runs agreed** signs off every grade with nothing to check.
- For the rest, **View Full Feedback** shows the flag, each criterion's level and reason, and the check runs' levels. Change a level if needed, then press **Approve Grade**.
- The **Submission** tab shows the file, or a scan beside its OCR text. **Model reply** shows exactly what the model wrote.
- Professors can tick rows and press **Delete N**.

![Review window with check runs](docs/images/guide/06-review-check-runs.png)

![Model reply tab](docs/images/guide/07-review-model-reply.png)

![Selecting submissions to delete](docs/images/guide/08-submissions-selected.png)

Check runs are set in **Settings → Consistency Check**. Setting them to 0 turns the check off.

![Consistency Check settings](docs/images/guide/09-settings-consistency.png)

### Step 7. Export to Crowdmark

On **Crowdmark**, press **Export for Crowdmark**. The CSV has one row per student, one column per criterion, the total, and optionally the feedback. Grades still in review are left out. Upload a class roster in **Settings** so students match Crowdmark.

![Crowdmark export page](docs/images/guide/10-crowdmark.png)

## Fir setup details

Step 2A's two commands put `gradeai-serve.sbatch`, `fir-ctl.sh` and the merge files in `~/gradeai` on Fir. They also create `~/gradeai/gradeai.env`, set for the project: `models/merged-v2clean`, the `env/model/.venv` vLLM environment (modules `opencv/4.13 python/3.13 cuda/13.2`) and a 16,384-token context. Your copy is kept when you rerun them. Use `rsync` as shown, not `scp -r`: `scp -r` nests the new files in `gradeai-setup/fir/` and leaves the old ones in place.

The job asks for one H100, 8 CPUs and 128 GB on `def-engine14` (see the top of `~/gradeai/gradeai-serve.sbatch`). Before loading the model, it checks that the GPU works and records a bad node in `~/gradeai/bad-nodes`, which later jobs skip.

**Merging a new adapter** (maintainers only). vLLM's live LoRA support doesn't cover the adapter's linear-attention layers, so GradeAI serves a merged copy. On Fir, from your home folder:

```bash
M=/project/def-engine14/RedHat-x-IBM-InstructLab-Fall2026/models
sbatch ~/gradeai/merge-lora.sbatch $M/Qwen3.8-27B $M/adapters/<adapter-folder> $M/<new-merged-folder>
```

Then point `MODEL_PATH` in `~/gradeai/gradeai.env` at the new folder. The merge adds `lora_alpha / r × B·A` to exactly the trained weights and keeps the base model's weight names and file layout, which vLLM needs. It takes about as long as copying 52 GB. Don't use `transformers`' `merge_and_unload`: it renames the weights and drops the `mtp.*` tensors, and vLLM rejects the result.

## Handwritten OCR with Gemini (optional)

Scans and photos are read by OCR before grading. Without a key, Tesseract does this on this computer (`brew install tesseract poppler`). It handles typed text but garbles handwriting and math. For handwriting, add a Google AI Studio key to `.env` and restart GradeAI:

```bash
GEMINI_API_KEY=your-key
```

- **Output:** Gemini writes math as LaTeX, keeps the student's mistakes, and marks unreadable text `[illegible]`. **Settings → AI Grading Model** shows which engine is in use.
- **Failures:** failed OCR is retried, then shown on the submission, and the file isn't graded. GradeAI never falls back to Tesseract. **Regrade** runs OCR again.
- **Review:** every OCR'd grade goes to review. **Compare with document** shows the original beside the transcription.
- **Data:**
  - With a key set, every scanned or photographed submission goes to Google, names and student numbers included. Typed files never do.
  - Use a key on a paid plan, as the team's is. On the free tier, Google may use what you send and have people read it.
  - Check that your course allows this. To stop, remove the key.

## How GradeAI talks to the model

GradeAI asks the model exactly the way its training data did, and reads the reply the way the team's evaluation suite does (`src/lib/trained.ts`):

- **System message:** the InstructLab one from every training example. **Settings → AI Grading Model** warns if it's changed.
- **User message:** `Grade the student answer against the question and rubric below…`, then `Question:`, `Rubric (Total N pts):` with `C1`…`Cn` and their four levels, `General rules:`, and `Student Answer:` with the answer.
  - It's the same text as `tools/rubrics.py`, checked against a real line of `stage2_v2clean_2026-11-15/train.jsonl`.
  - Unlike `eval/prompt.py`, it has no output-format block, because the training prompts have none.
- **Decoding:** temperature 0, at most 2,048 tokens, thinking off.
- **Reply:** `**Grade:** x / N`, one `- C1 Name: level (points/max). reason` line per criterion, then `Total:`. Points always come from the level in the rubric. A criterion that's missing, repeated, at an unknown level or with the wrong points is never counted as 0: the file goes to review.
- **Checking against `eval/`:** `npm run test:trained -- /path/to/RedHat-x-IBM-InstructLab-Fall2026` compares the rendering and the reply reader with `eval/` for every rubric in `data/rubrics/`.

**A grade goes to review** when the reply doesn't check out, its check runs disagree, the file was cut to fit (**Max submission length**, 16,000 characters) or it was read by OCR. With **Approve the other grades automatically** off (the default), every grade waits for a TA.

**Consistency check** (**Settings → Consistency Check**):
- **How it works:** the grade is the temperature-0 reply. The worker also sends 5 check runs at temperature 0.3, with seeds 301–305.
  - The strict rule (default) flags a criterion when the runs don't all give it the same level and points.
  - The lenient rule flags it only when the most common level has 3 or fewer of the runs.
- **Unreadable runs:** they're left out. With fewer than 2 readable runs, the file is flagged "Consistency not checked".
- **The defaults are provisional:** they come from the team's Group B experiment, which used `eval/prompt.py` with its output-format block. To measure them on GradeAI's own prompts, see [docs/rerun-flagging-on-app-prompt.md](docs/rerun-flagging-on-app-prompt.md).
- **Cost:** each file costs 6 requests instead of 1. Set the check runs to 0 to turn it off.

## Accounts and roles

Everyone uses this computer, but separate accounts (**Settings → Team** makes a one-time sign-in link) record approvals under each person's name.

| | TA | Professor | Admin |
|---|---|---|---|
| Upload & grade, approve/override, regrade | ✓ | ✓ | ✓ |
| Create/edit rubrics, course settings, Crowdmark export, delete submissions | | ✓ | ✓ |
| Invite people, change roles, reset passwords, danger zone | | | ✓ |

## Data and backups

Everything is in `data/`: `gradeai.db` (users, rubrics, grades, queue) and `files/` (original uploads). To back it up, stop GradeAI and run `cp -R data ~/gradeai-backup-$(date +%F)`. `data/` and `.env` are git-ignored; keep them out of the repo. **Settings → Danger Zone** deletes an assignment's grades, or all course data, for good.

## Development

- `npm run dev` serves the frontend with hot reload, proxying `/api` to `localhost:8080` (run `npm run dev:server` alongside it).
- `npm test` runs the unit tests.
- `npm run export:prompts` writes GradeAI's exact prompts for the flagging experiment.

## Troubleshooting

| Symptom | Check |
|---|---|
| `npm start` hangs with no output | The repo is in an iCloud/OneDrive/Dropbox folder. Move it, then run `rm -rf node_modules && npm install && npm run build` |
| `EADDRINUSE … 8080` | Another GradeAI is still running. Close it |
| "No accounts yet", but you have one | You started GradeAI from another copy of the folder |
| Changes from `git pull` don't show | Run `npm install && npm run build`, then restart `npm start` |
| `model:connect` says "Couldn't ask Fir about the model job" | Run the Fir setup in Step 2A. Check `FIR_USER` in `.env` |
| It waits for a GPU for a long time | Fir is busy. Set `MODEL_HOURS=2` in `.env`. Files wait in GradeAI meanwhile |
| "The model job ended before it was ready" | `npm run model:why` or `npm run model:log`. Usually `MODEL_PATH` is wrong, or `MAX_MODEL_LEN` is above the model's limit |
| "CUDA doesn't work on node …", "CUDA out of memory" or "No CUDA GPUs are available" at startup | The node's GPU was broken or busy. `model:connect` retries on another node (up to 3 times). If it keeps happening, tell support@tech.alliancecan.ca which nodes |
| vLLM: "max_num_seqs (…) exceeds available Mamba cache blocks" | Lower `MAX_NUM_SEQS` in `~/gradeai/gradeai.env` on Fir (default 64) |
| vLLM: "Following weights were not initialized from checkpoint" | Merge again into an empty folder ([Fir setup details](#fir-setup-details)) |
| The model replies with `!!!!` or nonsense | It's serving an unmerged adapter (`LORA_PATH`). Merge it |
| Merge fails with `FileNotFoundError` for `adapter_model.safetensors` | The adapter's owner needs to run `setfacl -R -m g:def-engine14:rX <adapter folder>` |
| "GradeAI refused the worker" | You ran `npm run setup` after starting GradeAI. Restart `npm start` |
| "Couldn't open the tunnel on port 18000" | Set `MODEL_TUNNEL_PORT=18001` in `.env` |
| Every file says "Consistency not checked" | The worker is out of date. `git pull`, then restart `model:connect`; it should say `GradeAI worker 1.1.0` |
| "Model output needs checking" | Open **Model reply**: the model left out a criterion or added up wrong. Pick the levels by hand |
| "Its rubric isn't in the format the model was trained on" | Open it under **Rubrics**; the editor lists what's missing |
| "Too long for the model's context window" | Lower **Max submission length** in Settings |
| A PDF/Word rubric fails with "structured output refused" | Set `JSON_MODE=guided_json` in `.env`, or upload the rubric as `.yaml` |
| Scans fail with "pdftoppm (poppler) is not installed" | `brew install tesseract poppler`, or set `GEMINI_API_KEY`, then restart |
| Scans fail with a Gemini error | Invalid key: fix it and restart. Rate limit or timeout: wait, then **Regrade**. Blocked by safety filters: grade by hand |
| A PDF with a typed cover page scores ~0 | Known issue: GradeAI decides once per PDF whether to OCR it, so handwritten pages after a typed cover are skipped. Remove the cover page |
| Someone forgot their password | **Settings → Team → Reset password** gives a new sign-in link |

## Configuration reference

This computer (`.env`): `FIR_USER`, `WORKER_TOKEN`, `FIR_HOST` (fir.alliancecan.ca), `PORT` (8080), `MODEL_HOURS` (4), `MODEL_TUNNEL_PORT` (18000), `WORKER_CONCURRENCY` (8), `JSON_MODE` (json_schema, for reading rubric documents only), `ENABLE_THINKING` (false), `DATA_DIR` (./data), `MAX_UPLOAD_MB` (25), `SESSION_DAYS` (14), `WORKER_TIMEOUT_SEC` (90), `TASK_LEASE_SEC` (600), `TASK_MAX_ATTEMPTS` (3), `GEMINI_API_KEY` (unset: Tesseract), `GEMINI_OCR_MODEL` (gemini-flash-latest), `GEMINI_OCR_TIMEOUT_MS` (60000), `GEMINI_OCR_MAX_RETRIES` (3).

Fir (`~/gradeai/gradeai.env`): `MODEL_PATH`, `LORA_PATH`, `VLLM_VENV`, `MODULES`, `MODEL_NAME`, `MAX_MODEL_LEN`, `GPU_MEMORY_UTILIZATION`, `MAX_NUM_SEQS` (64), `VLLM_EXTRA_ARGS`.
