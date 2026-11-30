"""Tests for eval/import_grader.py, on fake gradeai-grader transcripts shaped like Claude Code's."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from eval import backends, compare, dataset, import_grader, prompt, run_eval
from eval.tests import test_set_guard
from eval.tests.fixtures import FakeServer, MiniDatasetTest, mid, no_server_info, quiet, read_json, render_grade, with_levels

setUpModule, tearDownModule = test_set_guard()

SONNET = "claude-sonnet-5-5"


def write_transcript(folder: Path, agent_id: str, user: str, system: str, reply: str | None,
                     agent_type="gradeai-grader", tools=("SubagentHandback",), called=None, model=SONNET,
                     snapshot_tools=None):
    """One subagent's files, as Claude Code saves them (only the fields the importer reads)."""
    called = ["SubagentHandback"] if called is None else called
    blocks = [{"type": "tool_use", "name": name,
               "input": {"message": reply} if name == "SubagentHandback" else {"file_path": "x"}} for name in called]
    lines = [
        {"type": "user", "timestamp": "2026-11-27T23:00:00.000Z", "message": {"role": "user", "content": user}},
        {"type": "attachment", "attachment": {"type": "memory", "content": "..."}},
        {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": [system, "hand-back notes"]}},
        *([{"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": [system],
                                                 "tools": list(snapshot_tools)}}] if snapshot_tools is not None else []),
        {"type": "assistant", "timestamp": "2026-11-27T23:00:04.500Z",
         "message": {"role": "assistant", "model": model, "content": blocks,
                     "usage": {"input_tokens": 2, "cache_creation_input_tokens": 4900, "cache_read_input_tokens": 1200,
                               "output_tokens": 400}}},
    ]
    path = folder / f"agent-{agent_id}.jsonl"
    path.write_text("\n".join(json.dumps(l, ensure_ascii=False) for l in lines) + "\n", encoding="utf-8")
    path.with_suffix(".meta.json").write_text(json.dumps({"agentType": agent_type, "model": model, "finished": True}))
    if tools is not None:
        path.with_suffix(".prefix.json").write_text(json.dumps({"v": 1, "state": {
            "toolNames": list(tools), "effortValue": "medium", "thinkingMode": "on"}}))
    return path


@mock.patch.object(backends.VLLMBackend, "server_info", no_server_info)
class ImportGraderTest(MiniDatasetTest):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.records = prompt.build_prompts(cls.ds)

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.subagents = self.tmp / "session" / "subagents"
        self.subagents.mkdir(parents=True)
        self.out = self.tmp / "runs"

    def tearDown(self):
        self._tmp.cleanup()

    def grade_all(self, replies=None, skip=()):
        replies = replies or {}
        for n, r in enumerate(self.records):
            if r["test_id"] in skip:
                continue
            system, user = (m["content"] for m in r["messages"])
            write_transcript(self.subagents, f"a{n:04d}", user, system,
                             replies.get(r["test_id"], render_grade(self.cases[r["test_id"]])))

    def importer(self, *extra):
        return quiet(import_grader.main, ["--transcripts", str(self.subagents), *self.dataset_args,
                                          "--n-boot", "0", *extra])

    def imported_run(self):
        runs = sorted(self.out.glob("*_sonnet*"))
        return runs[-1] if runs else None

    def test_full_import_makes_a_complete_run(self):
        self.grade_all()
        write_transcript(self.subagents, "zzcheck", "Reply with the single word OK.", "sys", "OK")   # skipped
        write_transcript(self.subagents, "zzother", self.records[0]["messages"][1]["content"], "sys", "x",
                         agent_type="general-purpose")                                                # ignored
        self.assertEqual(self.importer("--out", str(self.out)), 0)
        run_dir = self.imported_run()
        config = read_json(run_dir / "config.json")
        self.assertEqual(config["status"], "complete")
        self.assertEqual(config["model"]["role"], "sonnet")
        self.assertEqual(config["model"]["served_model"], SONNET)
        self.assertEqual(config["decoding"]["effort"], "medium")
        self.assertEqual(run_eval.read_jsonl(run_dir / "prompts.jsonl"), self.records)
        raw = run_eval.read_replies(run_dir / "raw_outputs.jsonl")
        self.assertEqual([g.test_id for g in raw], [r["test_id"] for r in self.records])
        self.assertEqual(raw[0].usage, {"prompt_tokens": 6102, "completion_tokens": 400, "total_tokens": 6502})
        self.assertEqual(raw[0].latency_s, 4.5)
        self.assertTrue(any("skipped" in w for w in config["warnings"]))
        m = read_json(run_dir / "metrics.json")
        self.assertEqual(m["criterion"]["strict_exact_agreement"]["value"], 1.0)
        # the imported run re-scores like any other
        self.assertTrue(quiet(run_eval.rescore, run_dir).exists())

    def test_check_writes_nothing_and_missing_cases_refused(self):
        self.grade_all(skip={self.records[2]["test_id"]})
        self.assertEqual(self.importer("--check"), 0)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.importer("--out", str(self.out)), 1)
        self.assertIsNone(self.imported_run())

    def test_unusable_transcripts_refused(self):
        r = self.records[0]
        system, user = (m["content"] for m in r["messages"])
        cases = {
            "had tools": dict(tools=("SubagentHandback", "Read")),
            "called": dict(called=["Read", "SubagentHandback"]),
            "no saved tool list": dict(tools=None),
            "had tools ['Bash']": dict(tools=None, snapshot_tools=("SubagentHandback", "Bash")),
            "system prompt": dict(system="something else"),
        }
        for problem, kwargs in cases.items():
            with self.subTest(problem):
                for p in self.subagents.glob("*"):
                    p.unlink()
                self.grade_all(skip={r["test_id"]})
                kw = {"system": system, **kwargs}
                write_transcript(self.subagents, "bad", user, kw.pop("system"), render_grade(self.cases[r["test_id"]]), **kw)
                c = import_grader.collect([self.subagents], self.records)
                self.assertEqual(len(c["refused"]), 1)
                self.assertIn(problem, c["refused"][0])
                self.assertIn(r["test_id"], c["missing"])
                self.assertEqual(self.importer("--out", str(self.out)), 1)

    def test_tool_list_from_prompt_snapshot(self):
        self.grade_all(skip={self.records[0]["test_id"]})
        r = self.records[0]
        write_transcript(self.subagents, "snap", r["messages"][1]["content"], r["messages"][0]["content"],
                         render_grade(self.cases[r["test_id"]]), tools=None, snapshot_tools=("SubagentHandback",))
        c = import_grader.collect([self.subagents], self.records)
        self.assertEqual((c["missing"], c["refused"]), ([], []))
        self.assertEqual(c["found"][r["test_id"]]["tools_from"], "prompt_snapshot")

    def test_saved_dataset_path_falls_back_to_repo_copy(self):
        real = dataset.REPO / "test_set" / "groupB_v4_101.json"
        info = {"path": "/project/elsewhere/test_set/groupB_v4_101.json", "sha256": dataset.sha256_file(real)}
        self.assertEqual(run_eval.saved_dataset_path(info), str(real))
        self.assertEqual(run_eval.saved_dataset_path({**info, "sha256": "0" * 64}), info["path"])  # hash differs
        self.assertEqual(run_eval.saved_dataset_path({"path": str(real), "sha256": "x"}), str(real))

    def test_duplicates_refused(self):
        self.grade_all()
        r = self.records[1]
        write_transcript(self.subagents, "again", r["messages"][1]["content"], r["messages"][0]["content"], "retry")
        c = import_grader.collect([self.subagents], self.records)
        self.assertIn(r["test_id"], c["duplicates"])
        self.assertEqual(self.importer("--out", str(self.out)), 1)

    def test_missing_reply_recorded_as_failure(self):
        self.grade_all(replies={self.records[0]["test_id"]: None})
        self.assertEqual(self.importer("--out", str(self.out)), 0)
        raw = run_eval.read_replies(self.imported_run() / "raw_outputs.jsonl")
        self.assertEqual((raw[0].text, raw[0].error), (None, "the grader handed back no reply"))

    def test_compare_uses_imported_run_as_reference(self):
        adapter = self.tmp / "adapter"
        adapter.mkdir()
        (adapter / "settings.yaml").write_text("base_model: models/Qwen3.8-27B\n", encoding="utf-8")
        common = ["--out", str(self.out), *self.dataset_args, "--n-boot", "0", "--endpoint", "http://fake:8000/v1"]
        quiet(run_eval.main, ["--model", "base", "--base-model", "models/Qwen3.8-27B", *common], client=FakeServer(self.ds))
        quiet(run_eval.main, ["--model", "fine_tuned", "--adapter", str(adapter), *common], client=FakeServer(self.ds))
        base_dir, ft_dir = sorted(self.out.glob("*_base*"))[-1], sorted(self.out.glob("*_fine_tuned*"))[-1]
        wrong = mid("alpha_01_ans02")
        g = self.cases[wrong]["draft_ground_truth"]["criteria"][0]
        changed = with_levels(self.cases[wrong], {g["criterion_id"]: "minimal" if g["level"] == "full" else "full"})
        self.grade_all(replies={wrong: render_grade(self.cases[wrong], changed)})
        self.assertEqual(self.importer("--out", str(self.out)), 0)
        r = compare.compare(base_dir, ft_dir, n_boot=50, seed=0, reference_dir=self.imported_run())
        agree = r["reference"]["vs_base"]["strict_exact_agreement"]
        self.assertEqual(agree["base"], 1.0)
        self.assertLess(agree["reference"], 1.0)
        self.assertIn("## Reference model", compare.render(r))


if __name__ == "__main__":
    unittest.main()
