# tools

Scripts we use to prepare seed files, generate grading data and process the generated data. Run
them from the repository root.

| Script | What it does | When to use it |
| --- | --- | --- |
| **Seeds and rubrics** | | |
| `rubrics.py` | Builds grading seed contexts from the rubric files in `data/rubrics/`, and checks the grading seeds | After editing a rubric or a grading `qna.yaml`, and before data generation |
| `convert_skill_yaml.py` | Converts skill `qna.yaml` files written in the knowledge format (`version: 3`, `questions_and_answers`) to ilab's skill format (`version: 2`) | When a skill file uses the knowledge layout and `ilab` rejects it |
| `extract_seeds.py` | TODO: describe | |
| **Grade-first generation (the final pipeline)** | | |
| `make_grade_first_pipeline.py` | Writes the pipeline folder (`pipelines/grade_first`) that `ilab data generate --pipeline` uses | Once, or when you change its options |
| `ilab_grade_first.py` | Runs `ilab` with the grade-first blocks registered | Started by `jobs/generate_data.sh`; you don't run it by hand |
| `grade_first_blocks.py` | The five InstructLab blocks: references, targets, building the answers, reasons, labels | Imported by the pipeline |
| `grade_first_extras.py` | Scenarios, extra answer styles, more kinds of mistakes, the level check and the drafting-text filter | Imported by the blocks |
| `grade_first_formal.py` | DFA and regular-expression answers, built and graded by code | Imported by the blocks |
| `gen_answers.py` | The original standalone grade-first generator. The blocks reuse its prompts and safe-part tables | Only to reproduce run 4 of the paper |
| **Fixed-rubric pipeline (earlier, teacher-graded)** | | |
| `make_fixed_rubric_pipeline.py` | Writes a copy of ilab's pipeline that keeps each seed's rubric unchanged | Only to reproduce the teacher-graded data sets |
| `filter_skills.py` | Drops teacher-graded rows whose grade is inconsistent or doesn't match the rubric | After a fixed-rubric run |
| `check_regex_grades.py` | Checks the soundness and completeness levels in regex grading data against the real language | To audit teacher-graded regex data |
| **After generation** | | |
| `clean_grade_first.py` | Drops grade-first answers that don't read like a student's; can also drop unconfirmed answers and test answers already in a training set | After a grade-first run, before combining |
| `combine_sdg.py` | Joins the newest generation run of each topic into one knowledge file and one skills file, shuffled with a fixed seed | After `ilab data generate`, before training |
| `data_stats.py` | Counts examples per topic and shows how the grades in a combined set (or one `.jsonl` file) are spread, and flags skew such as too many full marks. Writes `stats.json` | After `combine_sdg.py`, to check a data set before training |

## rubrics.py

Each grading question has one rubric file in `data/rubrics/`, which is the only place to edit it.
The script copies the question and rubric into every seed `context` that uses it, then checks the
seeds. See [`data/rubrics/README.md`](../data/rubrics/README.md) for the rubric format.

```bash
pip install ruamel.yaml
python3 tools/rubrics.py stamp            # show which contexts differ from their rubric file
python3 tools/rubrics.py stamp --write    # update them
python3 tools/rubrics.py validate         # check rubric files and seeds
```

`validate` exits with an error if a seed's level or points don't match its rubric, if the
criterion points don't add up to the grade, if a context has drifted from its rubric file, or if a
file has trailing spaces, a `<|...|>` token or a placeholder `created_by`. It warns about lines
over 120 characters, missing `attribution.txt` files and grades that are all the same.

## convert_skill_yaml.py

Each question/answer pair becomes its own seed example with its context repeated. Trailing spaces
are removed, because ilab's linter rejects them.

```bash
python3 tools/convert_skill_yaml.py taxonomy/compositional_skills/**/qna.yaml           # dry run
python3 tools/convert_skill_yaml.py --write taxonomy/compositional_skills/**/qna.yaml   # rewrite
```

## Grade-first generation

Grade-first generation decides the grade of every answer before the answer is written. Code
chooses the level of every criterion, the teacher writes correct reference answers and rewrites
single parts of them to the chosen level, and code writes the label. The teacher's checks can only
reject a rewrite, never change a label.

**1. Make the pipeline folder** once, in the ilab environment:

```bash
python3 tools/make_grade_first_pipeline.py                                  # writes pipelines/grade_first
python3 tools/make_grade_first_pipeline.py --refs 10 --seed 1               # as for full run v2
python3 tools/make_grade_first_pipeline.py --no-extras --refs 3 --out pipelines/grade_first_plain
```

| Option | Meaning |
| --- | --- |
| `--refs N` | correct reference answers per question (default 5; full run v1 used 5, v2 used 10) |
| `--per-question N` | answers per question; the default `scaled` uses ilab's `--sdg-scale-factor` (13 in v1, 30 in v2) |
| `--seed N` | seed for every random choice and teacher request; use a new seed for each run (v1: 0, v2: 1) |
| `--no-extras` | exactly what `gen_answers.py` makes: no scenarios, extra styles or extra mistakes |
| `--no-level-check` | skip the teacher's level check |
| `--workers N` | parallel requests to the teacher (default 32) |
| `--out DIR` | where to write the folder |

The folder gets a `CUSTOM_BLOCKS` file, which tells `jobs/generate_data.sh` to run ilab through
`ilab_grade_first.py`, the only way to make ilab load our blocks. Pass `--pipeline` as an absolute
path, and use `--batch-size 0`. Don't add `--detached`, because that starts a fresh process
without the blocks.

**2. The level check.** Each rewritten part is checked by the teacher at temperature 0 with two
questions: (A) does the answer still do everything the `full` level asks for, and (B) does the
target level's description fit. A "yes" to A means the mistake isn't there, so the part is
rewritten again (up to four tries) or the answer is dropped. B is advisory: a rewrite that never
gets a "yes" to B is kept and marked *unconfirmed*. (The docstring of
`make_grade_first_pipeline.py` still describes the older blind check, where the teacher regraded
each rewrite without being told the level.)

**3. Review files.** Every run writes one review file per question to `OUT/grade_first_review/`,
with the references, each answer's targets, what was rewritten and why tries were rejected. Read
them after a test run.

**DFAs and regular expressions** (`grade_first_formal.py`) are built and graded by code: DFA
mistakes are made by code and the DFA is graded by the rubric's rules; regex rewrites are tested on
every string up to length 10, and the teacher only decides `partial` versus `minimal` (and grades
an off explanation), without being told the target.

## clean_grade_first.py

Run on the output folder of a grade-first run, or on one run folder inside it:

```bash
python3 tools/clean_grade_first.py OUT --dry-run              # only report what would be dropped
python3 tools/clean_grade_first.py OUT                        # drop drafting text ("Wait, re-check ...")
python3 tools/clean_grade_first.py OUT --drop-scenario larger_c
python3 tools/clean_grade_first.py OUT --drop-unconfirmed     # also drop answers whose level wasn't confirmed
# for a test set: also drop every answer a training set already has word for word
python3 tools/clean_grade_first.py OUT --exclude-answers data/combined/grade_first_v2/skills_train_msgs.jsonl
```

It rewrites `node_datasets_*/compositional_skills_*.jsonl` (what `combine_sdg.py --full-skills`
reads), keeps the originals in `node_datasets_*/original/` and writes `clean_report.json`. Running
it again starts from the originals, so the options of the last run are the ones that apply.

## combine_sdg.py

For each topic folder under ROOT, uses the newest run folder (named like `2026-10-26_123649`) and
writes `OUT/knowledge_train_msgs.jsonl` (phase 1), `OUT/skills_train_msgs.jsonl` (phase 2) and
`OUT/manifest.json`, which lists the source files, settings and what was removed.

```bash
python3 tools/combine_sdg.py ROOT OUT [--full-skills] [--clean-grades] [--dedupe] [--fix-repeated-context]
        [--cap-knowledge-skills N] [--drop-prefix TEXT ...] [--skip name ...] [--seed 42]
```

| Option | Meaning |
| --- | --- |
| `--full-skills` | ilab keeps only 30 examples per skill in `skills_train_msgs`; this reads every generated example from `node_datasets_*` instead. **Always use it for grading data.** |
| `--clean-grades` | drops grading examples with no readable grade, an "out of" that differs from the rubric, a level whose points differ from the rubric, a criterion graded twice or a total that isn't the sum; a prompt that appears several times is kept once if at least 2/3 of its copies agree on the grade, otherwise dropped |
| `--dedupe` | drops exact duplicates, and keeps one example per repeated non-grading prompt |
| `--fix-repeated-context` | removes the second copy of the rubric and question that sdg adds after the student answer in skill examples. It finds the copy by the prompt's first line, so grading contexts should start with a long, fixed first line, as the ones built by `rubrics.py` do |
| `--cap-knowledge-skills N` | knowledge runs also put a large Q&A mix into phase 2; keep at most N per knowledge topic |
| `--drop-prefix TEXT ...` | drops examples whose prompt starts with any of these texts |
| `--skip name ...` | topic folders to leave out |

The grading data of the final adapter (`data/combined/grade_first_v2`) combines full runs v1 and
v2 with `--full-skills --clean-grades --dedupe`.

## data_stats.py

```bash
python3 tools/data_stats.py data/combined/grade_first_v2          # a folder made by combine_sdg.py
python3 tools/data_stats.py path/to/examples.jsonl --json FILE    # one file of phase-2 examples
```

Reports examples per topic (before and after cleanup), and for the grading examples, per skill and
overall: the score histogram, mean, full marks and zero, the level counts per criterion, the
examples per question, short or empty student answers, and the seed grades for comparison. Flags
likely skew (for example "86% of grades are full marks", or a generated mean far above the seeds')
and writes everything to `stats.json`. The grade tables in the paper come from these files. It
imports helpers from `combine_sdg.py`, so keep the two scripts together.

## check_regex_grades.py

```bash
python3 tools/check_regex_grades.py FILE.jsonl [FILE2.jsonl ...] [--show]
```

Matches each example's question to a known language (add new questions to `QUESTIONS`), tests the
student's expression on every string up to length 10, and compares the C1 (soundness) and C2
(completeness) levels with the truth: a sound expression must be `full` on C1, one that matches
every string must be `none`, an unsound one must not be `full`, and likewise for completeness.
This is a lower bound on errors: it can't judge C3 or `partial` versus `minimal`. It also reports
junk answers and totals that don't add up.

## make_fixed_rubric_pipeline.py and filter_skills.py

The earlier teacher-graded data (sets v5 and v6) came from these. `make_fixed_rubric_pipeline.py`
writes a copy of ilab's grounded-skills pipeline that copies each seed's own context instead of
inventing new ones, with options to ask for mostly flawed answers, to add strict-grading rules to
the response prompt, and to skip the judge that discards long answers. `filter_skills.py` then
drops a row for any of 16 reasons, among them a rubric that isn't one of the rubric files, points
that don't match the level, a total that isn't the sum, a self-correction, and (for regular
expressions) a level that disagrees with a test of the expression on every string up to length 8.
It writes a `report.md`. Run either script with `--help` for its options.

The teacher's grades in this data turned out to be too lenient to train on, which is why we moved
to grade-first generation.
