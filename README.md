# GradeAI

GradeAI is a grading assistant for university proof courses. A small language model, running locally, grades student proofs against the course rubric, explains the score for each part, and flags grades it is unsure about for a TA to check. Student work never leaves the machine. The model is fine-tuned with InstructLab.

Red Hat × IBM InstructLab project, Fall 2026.

## Repository layout

| Folder | Contents | Milestone |
| --- | --- | --- |
| `env/` | Python environments | M1 |
| `jobs/` | Scripts for running work on the cluster | M1, M6, M7 |
| `data/rubrics/` | Grading rubrics | M1 |
| `taxonomy/` | InstructLab taxonomy | M3 |
| `data/` | Synthetic training data | M4 |
| `test_set/` | Test set | M5 |
| `training/` | Fine-tuning settings | M6 |
| `eval/` | Evaluation code | M7 |
| `results/` | Evaluation results | M7 |
| `app/` | GradeAI grading app | M8 |
| `docs/` | Setup guide and decisions | — |

## Not in git

Model files, generated data and Python environments are too large for git. They're stored on the cluster.

## Privacy disclaimer
A central theme in this project is data privacy and local ownership. However, one may find that the web app included in `app/gradeai` has an option to run OCR through Gemini, which is an external LLM. 

This was an intentional shortcut. The app is a minimal prototype UI built to showcase the model we fine-tuned and the findings of our investigation. Using Gemini for OCR was a shortcut that let us build an efficient prototype. This approach allowed for better scans of mathematical notation than the default Tesseract OCR, resulting in a more accurate test of our core model.

A production version of this project would not need Gemini. The Qwen3.8-27B model we already use is a vision-language model, so the same deployment could transcribe handwritten scans of mathematical notation. No student data would leave the institution's infrastructure.

For what it's worth, the Gemini API in use is on the paid billing tier. Google's Terms of Service guarantees that Google will not use data input through this API for training, although Google may still store the data.

## Walkthrough: grading a batch, start to finish

The app is in [`app/gradeai/`](app/gradeai/); its [README](app/gradeai/README.md) has the Fir details, troubleshooting and configuration.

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

When you're done, press Ctrl-C in terminal 2, then run `npm run model:stop` to free the GPU. Running `model:connect` again reconnects to a running job with no wait. To see why a job ended, use `npm run model:why`, or check [Troubleshooting](app/gradeai/README.md#troubleshooting).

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

![First-run setup screen](app/gradeai/docs/images/guide/01-setup.png)

The Dashboard shows the grades waiting for review, and **Model online** at the bottom of the sidebar.

![Dashboard](app/gradeai/docs/images/guide/02-dashboard.png)

### Step 4. Pick a rubric

A rubric covers one question, in the training format:
- the question;
- criteria C1, C2, …, each with `full` / `partial` / `minimal` / `none` levels;
- general rules.

Two come preloaded. Upload more from `data/rubrics/*.yaml` under **Rubrics**. A PDF or Word rubric also works while the model is connected. The editor lists anything missing, and **Show what the model sees** prints the exact prompt.

![Rubrics page](app/gradeai/docs/images/guide/03-rubrics.png)

### Step 5. Upload a batch

On **Grade Batch**:
1. Pick the rubric.
2. Drop in the files: `.txt`, `.pdf`, `.docx`, `.tex`, `.py`, scans, photos, or a `.zip`. Use one student per file; the name comes from the file name.
3. Press **Start Grading**.

If some files look like answers to a different question, GradeAI warns you and can grade each with its matching rubric. Scans go through [OCR](app/gradeai/README.md#handwritten-ocr-with-gemini-optional) first.

![Grade Batch page](app/gradeai/docs/images/guide/04-grade-batch.png)

Each file gets its grade at temperature 0 plus 5 check runs at temperature 0.3. On Fir, expect about a minute per file, with several files graded at a time.

### Step 6. Review

Every grade waits in **Submissions** for a TA. The **Model reply** column shows two marks per file:

| Mark | Meaning |
|---|---|
| `✓ ok` / `⚠ check` | The reply was (or wasn't) in the trained format and added up |
| `runs =` / `runs ≠ C1` | The 5 check runs agreed on every criterion, or disagreed on C1, so look there first |

![Submissions list](app/gradeai/docs/images/guide/05-submissions.png)

- **Approve N whose check runs agreed** signs off every grade with nothing to check.
- For the rest, **View Full Feedback** shows the flag, each criterion's level and reason, and the check runs' levels. Change a level if needed, then press **Approve Grade**.
- The **Submission** tab shows the file, or a scan beside its OCR text. **Model reply** shows exactly what the model wrote.
- Professors can tick rows and press **Delete N**.

![Review window with check runs](app/gradeai/docs/images/guide/06-review-check-runs.png)

![Model reply tab](app/gradeai/docs/images/guide/07-review-model-reply.png)

![Selecting submissions to delete](app/gradeai/docs/images/guide/08-submissions-selected.png)

Check runs are set in **Settings → Consistency Check**. Setting them to 0 turns the check off.

![Consistency Check settings](app/gradeai/docs/images/guide/09-settings-consistency.png)

### Step 7. Export to Crowdmark

On **Crowdmark**, press **Export for Crowdmark**. The CSV has one row per student, one column per criterion, the total, and optionally the feedback. Grades still in review are left out. Upload a class roster in **Settings** so students match Crowdmark.

![Crowdmark export page](app/gradeai/docs/images/guide/10-crowdmark.png)
