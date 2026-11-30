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

The mock answers in the trained format. An answer containing `MALFORMED` gets a reply with a criterion missing. An answer containing `UNSURE` makes the check runs disagree on its first criterion.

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
