# data

The inputs for generating training data, and the guide for running generation.

- `rubrics/`: the 48 grading rubrics, one per question. See [`rubrics/README.md`](rubrics/README.md).
- `sources/`: the course-note sources that the knowledge entries in `taxonomy/knowledge/` point to.
- [`DATA_GENERATION.md`](DATA_GENERATION.md): how to run `ilab data generate` on Fir.

The generated data is too large for git and stays on Fir; the training sets are in the project folder's `data/generated/`. Each grade-first generation run also writes a `grade_first_review/` folder of files for checking its answers by hand.

Part of milestone 4.
