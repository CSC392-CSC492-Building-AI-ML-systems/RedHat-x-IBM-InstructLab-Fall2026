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
- When the model isn't connected, uploads wait as **Waiting for model** and grade on their own once it connects. Importing a rubric from PDF/Word also needs the model connected.
- Student work stays on your computer and your Fir allocation. Nothing goes to a third-party AI. GradeAI only accepts connections from this computer.

**New here?** Start with the [walkthrough](#walkthrough-grading-a-batch-start-to-finish). It covers running GradeAI with the real model on Fir (or with a stand-in model, to look around without Fir), then grading, reviewing and exporting a batch, with screenshots.

## What's in here

| Path | What it is |
|---|---|
| `src/` | React + TypeScript frontend (the design from the Figma prototype) |
| `server/` | Node server: sign-in, API, live updates, uploads, grading queue, OCR |
| `src/lib/trained.ts` | The training format: system message, question + rubric layout, reply reader (ported from `eval/prompt.py` and `eval/parse.py`) |
| `src/lib/grading.ts` | Reading rubric documents, roster matching, plagiarism check |
| `scripts/test_trained.py` | Checks `trained.ts` against your repo's `eval/` code and `data/rubrics/` (`npm run test:trained`) |
| `scripts/fir.sh` | Runs the model on Fir from your computer (`npm run model:…`) |
| `scripts/gradeai_worker.py` | Worker that connects GradeAI to the model |
| `scripts/setup.mjs` | One-time setup of `.env` (`npm run setup`) |
| `deploy/fir/` | Goes on Fir: model job, its helper, LoRA merge, setup script |
| `scripts/mock-model.py` | Fake model for trying GradeAI without Fir |

## Walkthrough: grading a batch, start to finish

There are two ways to run GradeAI:

- **A. With the fine-tuned model on Fir.** You need an Alliance account in the `def-engine14` group. This path grades with the real model.
- **B. Only to look around, with a stand-in model.** Nothing to set up on Fir. A small fake model (`scripts/mock-model.py`) answers in the same format as the real one, with made-up grades.

Both paths use the same app, and everything from step 3 on is the same. The screenshots below were taken with the stand-in model (path B) and five made-up students; the real model shows the same screens.

### Step 1. Install (both paths, once)

You need [Node.js](https://nodejs.org) 22.13 or newer and Python 3.

```bash
cd app/gradeai
npm install
npm run setup        # writes .env with a private worker token (asks for your Alliance username; any name works for path B)
npm run build
```

### Step 2A. Start it with the real model on Fir

Do the one-time Fir setup first: [§1 Set up Fir](#1-set-up-fir-once) copies the job files over and merges the adapter. Then, in `app/gradeai`:

```bash
npm start                  # terminal 1: GradeAI at http://localhost:8080
npm run model:connect      # terminal 2: starts the model on Fir and connects it. Leave it open.
```

`model:connect` signs in to Fir (approve the Duo/MFA prompt), offers to submit a GPU job (4 hours by default), then waits:
1. **Waiting for a GPU:** Fir is scheduling the job. Shorter jobs start sooner.
2. **Checking the GPU:** some Fir nodes hand out a GPU that's broken or already full. The job tests the GPU before loading anything. On a bad node it stops, records the node in `~/gradeai/bad-nodes`, and `model:connect` submits a new job that avoids it, up to 3 times. You don't need to do anything.
3. **Loading:** vLLM reads the 52 GB model, which takes a few minutes.
4. **Connected:** the sidebar shows **Model online** with the job number and end time.

Files you upload before the model is connected wait as **Waiting for model** and grade on their own once it connects. When you're done, press Ctrl-C in terminal 2 and free the GPU with `npm run model:stop`. `npm run model:status` and `npm run model:log` show what the job is doing.

### Step 2B. Or: try it with the stand-in model

Only for looking around without a Fir account. It shows the same screens, but the grades are made up.

Open three terminals in `app/gradeai`.

```bash
npm start                                  # terminal 1: GradeAI at http://localhost:8080
python3 scripts/mock-model.py 8001 local-key   # terminal 2: the stand-in model (Windows: python instead of python3)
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

The worker prints `model is up`, and the app's sidebar switches to **Model online**.

The stand-in model gives every answer the same made-up grade. Two words in an answer change what it does, so you can see the review flags:
- `UNSURE`: its check runs disagree on the first criterion;
- `MALFORMED`: its reply leaves out a criterion.

### Step 3. Create the first account

Open `http://localhost:8080`. The first time, GradeAI asks for an administrator account. It's stored only on this computer.

![First-run setup screen](docs/images/guide/01-setup.png)

You land on the **Dashboard**:
- **Pending Review** counts grades waiting for a TA.
- **Model online** at the bottom of the sidebar shows the model is connected.
- **Preview as** shows the app as a professor or TA would see it.

![Dashboard](docs/images/guide/02-dashboard.png)

### Step 4. Pick or add a rubric

GradeAI grades **one question at a time** against a rubric in the format the model was trained on:
- the question text;
- criteria C1, C2, … each with the four levels `full` / `partial` / `minimal` / `none` and their points;
- a few general rules.

A new course comes with two of the team's training rubrics. To add more, go to **Rubrics → Upload** and choose any of the repository's `data/rubrics/*.yaml` files (several at once), or a PDF or Word rubric (reading those needs the model connected).

**Show what the model sees** prints the exact prompt. A rubric that isn't in the trained format can't be used for grading, and the editor lists what's missing.

![Rubrics page](docs/images/guide/03-rubrics.png)

### Step 5. Upload a batch

On **Grade Batch**:
1. Pick the rubric on the right.
2. Drop the students' files in the box: `.txt`, `.py`, `.tex`, `.pdf`, `.docx`, scans or photos, or one `.zip` of them all. Each file is one student's answer to that question, and GradeAI takes the student's name from the file name.
3. Press **Start Grading**.

Scans are read by OCR first (Tesseract, or Gemini if `GEMINI_API_KEY` is set; see [Handwritten OCR with Gemini](#handwritten-ocr-with-gemini-optional)).

![Grade Batch page](docs/images/guide/04-grade-batch.png)

Each file is graded once at temperature 0 (the grade you see) and 5 more times with a little randomness (the **check runs**). On the real model a file takes a few seconds once the model is loaded.

### Step 6. Review the grades

**Submissions** lists every file of the assignment. The **Model reply** column has two marks per file:

| Mark | Meaning |
|---|---|
| `✓ ok` | The model's reply was in the trained format and added up. |
| `⚠ check` | It wasn't (a criterion missing, wrong points, a wrong total). Open it and pick the levels yourself. |
| `runs =` | The 5 check runs gave every criterion the same level. |
| `runs ≠ C1` | The check runs disagreed on C1, so the model is unsure there. Look at that criterion first. |

![Submissions list](docs/images/guide/05-submissions.png)

Every grade starts in **Review**: nothing reaches students until a TA approves it. To sign off quickly, use **Approve N whose check runs agreed** (top right). It approves only grades with nothing to look at: the reply checked out, the check runs agreed, and there was no OCR, truncation or plagiarism flag. Open the rest one by one.

**View Full Feedback** opens the review window:
- the flag at the top says why the grade is in review;
- each criterion shows the model's level, its one-sentence reason, and the five check runs' levels;
- change a level with the drop-down (the points follow), or type a score, then press **Approve Grade**.

![Review window with check runs](docs/images/guide/06-review-check-runs.png)

The **Submission** tab shows the student's file, or the original scan next to its OCR text. **Model reply** shows exactly what the model wrote.

![Model reply tab](docs/images/guide/07-review-model-reply.png)

To remove files, a professor or administrator ticks them in the list and presses **Delete N**. This deletes the files and their grades for everyone.

![Selecting submissions to delete](docs/images/guide/08-submissions-selected.png)

### Step 7. Export to Crowdmark

On **Crowdmark**, pick the assignment and press **Export for Crowdmark**. The CSV has:
- one row per student (Name, Email, Student ID);
- one column per criterion, plus the total;
- optionally, the feedback comments.

Grades still in review are left out unless you tick **Include grades still in review**. Upload a class roster under **Settings** so names, emails and IDs match Crowdmark's.

![Crowdmark export page](docs/images/guide/10-crowdmark.png)

### Settings worth knowing

- **Consistency Check:** the number of check runs (0 turns them off, and makes grading 6× cheaper), their temperature and seeds, and the strict or lenient rule. The defaults come from the team's Group B experiment and are provisional (see [the consistency check](#how-gradeai-talks-to-the-model)).
- **Review:** **Approve the other grades automatically** skips TA sign-off for grades with no flag. It's off by default.
- **Team:** invite professors and TAs with a one-time sign-in link, so approvals carry each person's name.

![Consistency Check settings](docs/images/guide/09-settings-consistency.png)

## 1. Set up Fir (once)

**a. Copy the Fir files and check your vLLM environment.** From this folder on your computer:

```bash
rsync -a --delete deploy/fir/ <you>@fir.alliancecan.ca:gradeai-setup/
ssh <you>@fir.alliancecan.ca 'bash -l gradeai-setup/setup-fir.sh'
```

This puts `gradeai-serve.sbatch`, `fir-ctl.sh` and the merge files in `~/gradeai` on Fir, and creates `~/gradeai/gradeai.env`. That file is already set for your project: `models/merged-v2clean`, the `env/model/.venv` vLLM environment (with modules `opencv/4.13 python/3.13 cuda/13.2`) and a 16,384-token context. Edit it on Fir if anything changes. Run the same two commands again whenever you update GradeAI. (Use `rsync` as shown, not `scp -r`: when `gradeai-setup` already exists, `scp -r` puts the new files in `gradeai-setup/fir/` and leaves the old ones in place.)

**b. Merge the adapter into the base model.** vLLM's live LoRA support doesn't reliably cover the linear-attention layers your Qwen3.8 adapter trained, so GradeAI serves a merged copy instead. On Fir:

```bash
M=/project/def-engine14/RedHat-x-IBM-InstructLab-Fall2026/models
sbatch ~/gradeai/merge-lora.sbatch $M/Qwen3.8-27B $M/adapters/stage2_v2clean_2026-11-15 $M/merged-v2clean
```

Submit it from your home folder (Slurm writes the log, `gradeai-merge-<job>.out`, where you submit from). It copies the base model's files and adds the adapter (`lora_alpha / r × B·A`) to exactly the weights it trained, so the merged model keeps the base model's weight names and file layout, which vLLM loads. It prints how many LoRA layers carry trained weights. It needs only NumPy and takes about as long as copying 52 GB. (Don't use `transformers`' `merge_and_unload` + `save_pretrained` for this model: with `transformers` 5.5 it saved the weights as `model.language_model.language_model.language_model.…` and dropped the `mtp.*` tensors, which vLLM rejects.) To merge another adapter, change the last two paths and point `MODEL_PATH` in `~/gradeai/gradeai.env` at the new folder.

The model job asks for one H100, 8 CPUs and 128 GB of memory on `def-engine14`. To change that, edit the top of `~/gradeai/gradeai-serve.sbatch`.

## 2. Set up your computer (once)

You need Node 22.13 or newer and Python 3 (macOS already has it). For scanned or photographed submissions, also install OCR: `brew install tesseract poppler`. Tesseract struggles with handwriting and math, so for handwritten work you can set `GEMINI_API_KEY` in `.env` instead (see [Handwritten OCR with Gemini](#handwritten-ocr-with-gemini-optional)).

```bash
cd app/gradeai
npm install
npm run setup        # asks for your Alliance username, writes .env with a private worker token
npm run build
```

## 3. Grade

```bash
npm start                  # terminal 1: GradeAI at http://localhost:8080
npm run model:connect      # terminal 2: start the model on Fir and connect it. Leave it open.
```

The first time you open `http://localhost:8080`, GradeAI asks you to **create the administrator account**. It starts with the CSC236 settings and two of your training rubrics (`loop_invariant_sum_list` and `psi_divisible_by_6`); upload the rest of `data/rubrics/` under **Rubrics**.

`npm run model:connect` signs in to Fir (approve the MFA prompt), offers to start a model job if none is running (`MODEL_HOURS` in `.env`, default 4 hours), and then waits:

1. **Waiting for a GPU.** Fir schedules the job. Shorter jobs usually start sooner.
2. **Loading.** vLLM reads the 52 GB model into the GPU, which takes a few minutes.
3. **Connected.** The sidebar shows **Model online** with the job number and end time, and waiting files start grading.

When you're done, press Ctrl-C in terminal 2, then free the GPU:

```bash
npm run model:stop
```

Other commands: `npm run model:status` (waiting, loading or ready), `npm run model:log` (the model job's log on Fir) and `npm run model:start -- 8` (submit an 8-hour job without connecting).

**If your laptop sleeps or the Wi-Fi changes**, the worker puts unfinished files back in the queue and pauses. `model:connect` notices, signs in to Fir again and resumes. When the job reaches its time limit, the worker stops taking new files 10 minutes early. Start another job with `npm run model:connect`.

Your Fir sign-in is reused for 12 hours, so the `model:` commands don't ask for MFA every time.

## Handwritten OCR with Gemini (optional)

Without a key, GradeAI reads scanned PDFs and photos on this computer with Tesseract. Tesseract handles typed text well but garbles handwritten proofs and math. To use Google's Gemini API instead, get a key from Google AI Studio and add it to `.env`, then restart GradeAI:

```bash
GEMINI_API_KEY=your-key
```

**Settings → AI Grading Model** shows which OCR engine is in use.

- Gemini transcribes the work with math written in LaTeX. It keeps the student's mistakes and marks unreadable text `[illegible]`.
- PDFs up to 20 MB are sent whole. Larger PDFs, and PDFs Gemini can't finish, are sent one page at a time (the first 12 pages; needs `poppler`).
- Rate limits, server errors and timeouts are retried up to `GEMINI_OCR_MAX_RETRIES` times. If OCR still fails, the submission shows the error and isn't graded. GradeAI doesn't fall back to Tesseract, so text that may be unreliable never gets graded. **Regrade** runs OCR again.
- In the review window, **Compare with document** shows the original next to the transcription, so you can check the transcription before you trust the grade.

**Data handling.** With `GEMINI_API_KEY` set, every scanned or photographed submission is **sent to Google's servers**, including any student names or ID numbers on the page. Typed PDFs and text files are not sent. Tesseract keeps everything on this computer. Check that your course and institution allow this before you use Gemini on real student work. Google's data-use terms depend on your API plan. To stop sending files, remove the key and restart GradeAI.

## How GradeAI talks to the model

GradeAI asks the model exactly the way its training data did, and reads the reply the way the team's evaluation suite does (`src/lib/trained.ts`):

- **System message:** the InstructLab one from every training example (**Settings → AI Grading Model** warns if it's changed).
- **User message:** `Grade the student answer against the question and rubric below…`, then `Question:`, then `Rubric (Total N pts):` with `C1`…`Cn` and their `full` / `partial` / `minimal` / `none` levels, then `General rules:`, then `Student Answer:` and the answer. This is the same text as `tools/rubrics.py`, wrapped at 94 characters, and was checked against a real line of `stage2_v2clean_2026-11-15/train.jsonl`. Unlike `eval/prompt.py`, GradeAI adds no output-format block, because the training prompts have none.
- **Decoding:** temperature 0, at most 2,048 tokens, thinking off, no JSON mode.
- **Reply:** `**Grade:** x / N`, one `- C1 Name: level (points/max). reason` line per criterion, and `Total:`. Points come from each level in the rubric. Like `eval/parse.py`, a criterion that is missing, repeated, at an unknown level or with the wrong points is never counted as 0: the file goes to review with the reason, and a TA picks the level. The model's exact reply is kept under **Model reply** in the review window.

**Rubrics** must be in the training format: one question, criteria with the four levels (full = the criterion's maximum, none = 0, points going down in between), and general rules. Upload your `data/rubrics/*.yaml` files under **Rubrics** (several at once), or write one in the editor. A rubric that isn't in this format can't be used for grading, and the editor says what's missing. **Show what the model sees** prints the exact prompt.

To check GradeAI against your repository after either side changes:

```bash
npm run test:trained -- /path/to/RedHat-x-IBM-InstructLab-Fall2026
```

It compares the rendering with `eval/prompt.py`, the reply reader with `eval/parse.py` and the YAML reader with PyYAML (if installed) for every rubric in `data/rubrics/`.

**Review:** a grade goes to review in any of these cases:
- the reply doesn't check out;
- its check runs disagree (below);
- the file was cut to fit (**Max submission length**, 16,000 characters by default);
- the file was read by OCR.

With **Approve the other grades automatically** off (the default), every grade waits for a TA. **Approve N whose check runs agreed** in Submissions signs off the grades with nothing to check.

**Consistency check** (`src/lib/consistency.ts`, **Settings → Consistency Check**):
- **How it works:** the grade you see is the temperature-0 reply. Next to it, the worker sends 5 check runs of the same prompt at temperature 0.3, with seeds 301–305. A criterion is flagged when the check runs don't all give it the same `(level, points)`, which is the strict rule. The lenient rule flags it only when the most common level has 3 or fewer of the runs.
- **Failed runs:** a check run that can't be read is left out. If fewer than 2 runs can be read, the file is flagged "Consistency not checked".
- **Where it comes from:** the team's Group B temperature experiment.
- **The defaults are provisional:** that experiment used `eval/prompt.py` (eval-prompt-v3), whose output-format block GradeAI doesn't send. To measure it on GradeAI's own prompts, see [docs/rerun-flagging-on-app-prompt.md](docs/rerun-flagging-on-app-prompt.md) (`npm run export:prompts`).
- **Cost:** each file costs 6 requests instead of 1. Set check runs to 0 to turn the check off.

## Accounts and roles

GradeAI only opens on this computer, so everyone who uses it uses this computer. You can still make separate accounts (**Settings → Team** creates a one-time sign-in link) so that approvals are recorded under each person's name.

| | TA | Professor | Admin |
|---|---|---|---|
| Upload & grade, approve/override, regrade | ✓ | ✓ | ✓ |
| Create/edit rubrics, course settings, Crowdmark export, delete submissions | | ✓ | ✓ |
| Invite people, change roles, reset passwords, danger zone | | | ✓ |

## Data and backups

Everything is in the `data/` folder: `gradeai.db` (users, rubrics, grades, queue, activity) and `files/` (original uploads). To back it up, stop GradeAI and copy the folder:

```bash
cp -R data ~/gradeai-backup-$(date +%F)
```

`data/` and `.env` are in `.gitignore`. Keep them out of the repo, because they contain student work and your worker token.

**Settings → Danger Zone** deletes one assignment's grades, or all course data, for good.

## Try it without Fir

```bash
npm run mock-model                                  # terminal 2: a fake model that answers in the trained format
set -a; source .env; set +a                         # terminal 3:
GRADEAI_URL=http://127.0.0.1:8080 GRADEAI_WORKER_TOKEN=$WORKER_TOKEN \
  VLLM_URL=http://127.0.0.1:8001/v1 VLLM_API_KEY=local-key MODEL_NAME=mock python3 scripts/gradeai_worker.py
```

On Windows, see [Step 2B](#step-2b-or-try-it-with-the-stand-in-model) for the PowerShell version. The mock answers in the trained format. An answer containing `MALFORMED` gets a reply with a criterion missing. An answer containing `UNSURE` makes the check runs disagree on its first criterion.

`npm run dev` serves the frontend with hot reload, proxying `/api` to `localhost:8080` (run `npm run dev:server` alongside it).

## Troubleshooting

| Symptom | Check |
|---|---|
| `model:connect` says "Couldn't ask Fir about the model job" | Run the Fir setup (step 1a). Check `FIR_USER` in `.env` |
| It waits for a GPU for a long time | Fir is busy. Shorter jobs start sooner: set `MODEL_HOURS=2` in `.env`. Files wait in GradeAI meanwhile |
| "The model job ended before it was ready" | `npm run model:log`. Usually `MODEL_PATH` is wrong or not merged yet, or `MAX_MODEL_LEN` is above the model's limit |
| The log says "CUDA doesn't work on node …", or vLLM fails with "No CUDA GPUs are available" | The job got a Fir node whose GPU can't be used. Nothing to fix on your side: `model:connect` starts a new job by itself (up to 3 times), and later jobs skip that node (`~/gradeai/bad-nodes` on Fir). If it keeps happening, tell support@tech.alliancecan.ca which nodes |
| vLLM fails with "max_num_seqs (…) exceeds available Mamba cache blocks" | Lower `MAX_NUM_SEQS` in `~/gradeai/gradeai.env` on Fir (default 64) below the number in the message |
| vLLM fails with "Following weights were not initialized from checkpoint" | The merged model's weight names don't match the base model's. Merge again with `merge-lora.sbatch` (step 1b) into an empty folder |
| "GradeAI refused the worker" | You ran `npm run setup` after starting GradeAI. Restart `npm start` |
| "Couldn't open the tunnel on port 18000" | Another program uses that port: set `MODEL_TUNNEL_PORT=18001` in `.env` |
| Merge fails with `FileNotFoundError` for `adapter_model.safetensors` | The adapter's files are readable only by their owner. They need to run `setfacl -R -m g:def-engine14:rX <adapter folder>` |
| The model replies with `!!!!` or nonsense | You're serving an unmerged adapter (`LORA_PATH`). Merge it (step 1b) |
| Files fail with "too long for the model's context window" | Lower **Max submission length** in Settings, or raise `MAX_MODEL_LEN` on Fir |
| A grade says "Model output needs checking" | Open it and look at **Model reply**: the model left out a criterion, used the wrong points or added up wrong. Pick the levels by hand |
| "Its rubric isn't in the format the model was trained on" | Open the rubric under **Rubrics**; the editor lists what's missing (usually the question, or a level description) |
| Reading a PDF/Word rubric fails with "structured output refused" | Older vLLM: set `JSON_MODE=guided_json` in `.env`. Or upload the rubric as `.yaml` |
| Scans fail | `brew install tesseract poppler`, then restart GradeAI |
| Scans fail with a Gemini error | The error is on the submission. An invalid key: fix `GEMINI_API_KEY` and restart. Rate limit or timeout: wait, then **Regrade**. Blocked by safety filters: grade it by hand |
| Someone forgot their password | **Settings → Team → Reset password** gives a new sign-in link |

## Configuration reference

This computer (`.env`): `FIR_USER`, `WORKER_TOKEN`, `FIR_HOST` (fir.alliancecan.ca), `PORT` (8080), `MODEL_HOURS` (4), `MODEL_TUNNEL_PORT` (18000), `WORKER_CONCURRENCY` (8), `JSON_MODE` (json_schema, for reading rubric documents only), `ENABLE_THINKING` (false), `DATA_DIR` (./data), `MAX_UPLOAD_MB` (25), `SESSION_DAYS` (14), `WORKER_TIMEOUT_SEC` (90), `TASK_LEASE_SEC` (600), `TASK_MAX_ATTEMPTS` (3), `GEMINI_API_KEY` (unset: Tesseract), `GEMINI_OCR_MODEL` (gemini-flash-latest), `GEMINI_OCR_TIMEOUT_MS` (60000), `GEMINI_OCR_MAX_RETRIES` (3).

Fir (`~/gradeai/gradeai.env`): `MODEL_PATH`, `LORA_PATH`, `VLLM_VENV`, `MODULES`, `MODEL_NAME`, `MAX_MODEL_LEN`, `GPU_MEMORY_UTILIZATION`, `MAX_NUM_SEQS` (64), `VLLM_EXTRA_ARGS`.
