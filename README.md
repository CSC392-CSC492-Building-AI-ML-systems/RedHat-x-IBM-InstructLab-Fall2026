# GradeAI

GradeAI is a grading assistant for university proof courses. A small language model, running locally, grades student proofs against the course rubric, explains the score for each part, and flags grades it is unsure about for a TA to check. Student work never leaves the machine. The model is fine-tuned with InstructLab.

Red Hat × IBM InstructLab project, Fall 2026.

## Repository layout

| Folder | Contents | Milestone |
| --- | --- | --- |
| `env/` | Python environments | M1 |
| `jobs/` | Scripts for running work on the cluster | M1, M6, M7 |
| `rubrics/` | Grading rubrics | M1 |
| `taxonomy/` | InstructLab taxonomy | M3 |
| `data/` | Synthetic training data | M4 |
| `test_set/` | Test set | M5 |
| `training/` | Fine-tuning settings | M6 |
| `eval/` | Evaluation code | M7 |
| `results/` | Evaluation results | M7 |
| `app/` | Prototype interface | M8 |
| `docs/` | Setup guide and decisions | — |

## Not in git

Model files, generated data and Python environments are too large for git. They're stored on the cluster.

## Walkthrough: grading a batch, start to finish

The GradeAI app lives in [`app/gradeai/`](app/gradeai/). Its [README](app/gradeai/README.md) has the full setup, troubleshooting and configuration reference; this walkthrough is the short version.

There are two ways to run GradeAI:

- **A. With our fine-tuned model on Fir.** You need an Alliance account in the `def-engine14` group. This path grades with the real model.
- **B. Only to look around, with a stand-in model.** Nothing to set up on Fir. A small fake model (`app/gradeai/scripts/mock-model.py`) answers in the same format as the real one. For inspecting UI.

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

Do the one-time Fir setup first: [§1 Set up Fir](app/gradeai/README.md#1-set-up-fir-once) copies the job files over and merges the adapter. Then, in `app/gradeai`:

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

![First-run setup screen](app/gradeai/docs/images/guide/01-setup.png)

You land on the **Dashboard**:
- **Pending Review** counts grades waiting for a TA.
- **Model online** at the bottom of the sidebar shows the model is connected.
- **Preview as** shows the app as a professor or TA would see it.

![Dashboard](app/gradeai/docs/images/guide/02-dashboard.png)

### Step 4. Pick or add a rubric

GradeAI grades **one question at a time** against a rubric in the format the model was trained on:
- the question text;
- criteria C1, C2, … each with the four levels `full` / `partial` / `minimal` / `none` and their points;
- a few general rules.

A new course comes with two of the team's training rubrics. To add more, go to **Rubrics → Upload** and choose any of the repository's `data/rubrics/*.yaml` files (several at once), or a PDF or Word rubric (reading those needs the model connected).

**Show what the model sees** prints the exact prompt. A rubric that isn't in the trained format can't be used for grading, and the editor lists what's missing.

![Rubrics page](app/gradeai/docs/images/guide/03-rubrics.png)

### Step 5. Upload a batch

On **Grade Batch**:
1. Pick the rubric on the right.
2. Drop the students' files in the box: `.txt`, `.py`, `.tex`, `.pdf`, `.docx`, scans or photos, or one `.zip` of them all. Each file is one student's answer to that question, and GradeAI takes the student's name from the file name.
3. Press **Start Grading**.

Scans are read by OCR first (Tesseract, or Gemini if `GEMINI_API_KEY` is set; see [Handwritten OCR with Gemini](app/gradeai/README.md#handwritten-ocr-with-gemini-optional)).

![Grade Batch page](app/gradeai/docs/images/guide/04-grade-batch.png)

Each file is graded once at temperature 0 (the grade you see) and 5 more times with a little randomness (the **check runs**). On the real model a file takes a few seconds once the model is loaded.

### Step 6. Review the grades

**Submissions** lists every file of the assignment. The **Model reply** column has two marks per file:

| Mark | Meaning |
|---|---|
| `✓ ok` | The model's reply was in the trained format and added up. |
| `⚠ check` | It wasn't (a criterion missing, wrong points, a wrong total). Open it and pick the levels yourself. |
| `runs =` | The 5 check runs gave every criterion the same level. |
| `runs ≠ C1` | The check runs disagreed on C1, so the model is unsure there. Look at that criterion first. |

![Submissions list](app/gradeai/docs/images/guide/05-submissions.png)

Every grade starts in **Review**: nothing reaches students until a TA approves it. To sign off quickly, use **Approve N whose check runs agreed** (top right). It approves only grades with nothing to look at: the reply checked out, the check runs agreed, and there was no OCR, truncation or plagiarism flag. Open the rest one by one.

**View Full Feedback** opens the review window:
- the flag at the top says why the grade is in review;
- each criterion shows the model's level, its one-sentence reason, and the five check runs' levels;
- change a level with the drop-down (the points follow), or type a score, then press **Approve Grade**.

![Review window with check runs](app/gradeai/docs/images/guide/06-review-check-runs.png)

The **Submission** tab shows the student's file, or the original scan next to its OCR text. **Model reply** shows exactly what the model wrote.

![Model reply tab](app/gradeai/docs/images/guide/07-review-model-reply.png)

To remove files, a professor or administrator ticks them in the list and presses **Delete N**. This deletes the files and their grades for everyone.

![Selecting submissions to delete](app/gradeai/docs/images/guide/08-submissions-selected.png)

### Step 7. Export to Crowdmark

On **Crowdmark**, pick the assignment and press **Export for Crowdmark**. The CSV has:
- one row per student (Name, Email, Student ID);
- one column per criterion, plus the total;
- optionally, the feedback comments.

Grades still in review are left out unless you tick **Include grades still in review**. Upload a class roster under **Settings** so names, emails and IDs match Crowdmark's.

![Crowdmark export page](app/gradeai/docs/images/guide/10-crowdmark.png)

### Settings worth knowing

- **Consistency Check:** the number of check runs (0 turns them off, and makes grading 6× cheaper), their temperature and seeds, and the strict or lenient rule. The defaults come from the team's Group B experiment and are provisional (see [the consistency check](app/gradeai/README.md#how-gradeai-talks-to-the-model)).
- **Review:** **Approve the other grades automatically** skips TA sign-off for grades with no flag. It's off by default.
- **Team:** invite professors and TAs with a one-time sign-in link, so approvals carry each person's name.

![Consistency Check settings](app/gradeai/docs/images/guide/09-settings-consistency.png)
