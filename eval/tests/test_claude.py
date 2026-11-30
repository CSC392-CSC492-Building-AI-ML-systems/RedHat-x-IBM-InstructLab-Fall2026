"""Tests for the Claude reference run (ClaudeCodeBackend, run_eval --model sonnet, compare --reference).

A fake `claude` command stands in for the Claude Code CLI: nothing is run and no usage is spent.
"""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from eval import backends, compare, prompt, run_eval
from eval.tests import test_set_guard
from eval.tests.fixtures import (FakeServer, MiniDatasetTest, mid, no_server_info, quiet, read_json, render_grade,
                                 with_levels)

setUpModule, tearDownModule = test_set_guard()

SONNET = backends.API_MODELS["sonnet"]


def flag(argv, name):
    return argv[argv.index(name) + 1] if name in argv else None


class FakeClaudeCLI:
    """Stands in for subprocess.run on the claude CLI. Grades each case like FakeServer does, from the
    draft labels, unless given other replies or a fixed result."""

    def __init__(self, ds=None, replies=None, result=None, returncode=0, stdout=None, error=None,
                 version_ok=True, stop_reason="end_turn", subtype="success", logged_in=True):
        self.grader = FakeServer(ds, replies) if ds is not None else None
        self.result, self.returncode, self.stdout, self.error = result, returncode, stdout, error
        self.version_ok, self.stop_reason, self.subtype = version_ok, stop_reason, subtype
        self.logged_in = logged_in
        self.calls = []

    def __call__(self, argv, input=None, capture_output=None, text=None, timeout=None, cwd=None, env=None):
        if argv[1:] == ["--version"]:
            return SimpleNamespace(returncode=0 if self.version_ok else 1, stdout="2.1.285 (Claude Code)\n",
                                   stderr="" if self.version_ok else "command failed")
        if argv[1:] == ["auth", "status"]:
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
                {"loggedIn": self.logged_in, "authMethod": "claude.ai" if self.logged_in else "none"}))
        self.calls.append({"argv": list(argv), "input": input, "cwd": cwd, "env": env})
        if self.error:
            raise self.error
        if self.stdout is not None:
            return SimpleNamespace(returncode=self.returncode, stdout=self.stdout, stderr="boom")
        result = self.result
        if result is None:
            system = flag(argv, "--system-prompt")
            messages = ([{"role": "system", "content": system}] if system is not None else []) + \
                [{"role": "user", "content": input}]
            result = self.grader.create(model=flag(argv, "--model"), messages=messages).choices[0].message.content
        out = {"type": "result", "subtype": self.subtype, "is_error": self.subtype != "success", "result": result,
               "stop_reason": self.stop_reason, "num_turns": 1, "total_cost_usd": 0.01, "duration_ms": 900,
               "usage": {"input_tokens": 1000, "cache_read_input_tokens": 200, "output_tokens": 150},
               "modelUsage": {flag(argv, "--model"): {"inputTokens": 1200, "outputTokens": 150}}}
        return SimpleNamespace(returncode=self.returncode, stdout=json.dumps(out), stderr="")


class ClaudeCodeBackendTest(MiniDatasetTest):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.prompts = {r["test_id"]: r for r in prompt.build_prompts(cls.ds)}
        cls.inj = cls.prompts[mid("beta_02_ans01_inj1")]

    def backend(self, runner, **decoding):
        return backends.ClaudeCodeBackend(SONNET, backends.Decoding(**decoding), runner=runner)

    def test_command_line(self):
        cli = FakeClaudeCLI(result="**Grade:** 0 / 7")
        with mock.patch.dict("os.environ", {"ANTHROPIC_API_KEY": "sk-test", "CLAUDECODE": "1"}):
            self.backend(cli).generate(self.inj["test_id"], self.inj["messages"])
        (call,) = cli.calls
        argv = call["argv"]
        system = "\n\n".join(m["content"] for m in self.inj["messages"] if m["role"] == "system")
        user = [m["content"] for m in self.inj["messages"] if m["role"] == "user"]
        self.assertEqual(argv[:2], ["claude", "-p"])
        self.assertEqual(flag(argv, "--model"), SONNET)
        self.assertEqual(flag(argv, "--system-prompt"), system)   # replaces Claude Code's own system prompt
        self.assertEqual(flag(argv, "--tools"), "")               # no tools: the model can't read the test set
        self.assertEqual(flag(argv, "--setting-sources"), "")
        self.assertEqual(flag(argv, "--output-format"), "json")
        for f in ("--strict-mcp-config", "--no-session-persistence"):
            self.assertIn(f, argv)
        self.assertEqual([call["input"]], user)                   # the user message goes in unchanged
        self.assertNotIn("ANTHROPIC_API_KEY", call["env"])         # the logged-in account, not API billing
        self.assertNotIn("CLAUDECODE", call["env"])
        self.assertNotEqual(Path(call["cwd"]).resolve(), Path.cwd().resolve())  # never run inside the repo
        rebuilt = [{"role": "system", "content": system}, {"role": "user", "content": call["input"]}]
        self.assertEqual(prompt.messages_sha256(rebuilt), self.inj["prompt_sha256"])

    def test_reply_recorded(self):
        g = self.backend(FakeClaudeCLI(result="the grade")).generate("t1", self.inj["messages"])
        self.assertEqual(g.text, "the grade")
        self.assertIsNone(g.error)
        self.assertEqual(g.finish_reason, "stop")
        self.assertEqual(g.served_model, SONNET)
        self.assertEqual(g.usage, {"prompt_tokens": 1200, "completion_tokens": 150, "total_tokens": 1350})
        self.assertEqual((g.extra["num_turns"], g.extra["total_cost_usd"]), (1, 0.01))

    def test_failures_recorded(self):
        g = self.backend(FakeClaudeCLI(result="**C1:**", stop_reason="max_tokens")).generate("t", self.inj["messages"])
        self.assertEqual(g.finish_reason, "length")   # parse.py marks this as truncated
        g = self.backend(FakeClaudeCLI(result="usage limit reached", subtype="error_during_execution",
                                       returncode=1)).generate("t", self.inj["messages"])
        self.assertIsNone(g.text)
        self.assertIn("usage limit reached", g.error)
        g = self.backend(FakeClaudeCLI(stdout="not json", returncode=1)).generate("t", self.inj["messages"])
        self.assertIsNone(g.text)
        self.assertIn("unreadable output", g.error)
        g = self.backend(FakeClaudeCLI(error=TimeoutError("slow"))).generate("t", self.inj["messages"])
        self.assertEqual((g.text, g.error), (None, "TimeoutError: slow"))

    def test_decoding_it_cannot_honour_is_refused(self):
        for kwargs in ({"temperature": 0.7}, {"top_p": 0.9}, {"seed": 1}, {"max_tokens": 999}, {"enable_thinking": True}):
            with self.assertRaises(backends.BackendError, msg=kwargs):
                self.backend(FakeClaudeCLI(), **kwargs)
        recorded = self.backend(FakeClaudeCLI()).recorded_decoding()
        self.assertEqual((recorded["temperature"], recorded["seed"], recorded["max_tokens"]), (None, None, None))

    def test_message_shapes(self):
        with self.assertRaises(backends.BackendError):
            backends.ClaudeCodeBackend.split_system([{"role": "user", "content": "a"}, {"role": "system", "content": "b"}])
        with self.assertRaises(backends.BackendError):
            self.backend(FakeClaudeCLI()).generate("t", [{"role": "user", "content": "a"},
                                                         {"role": "assistant", "content": "b"}])

    def test_cli_check(self):
        self.assertEqual(self.backend(FakeClaudeCLI()).server_info()["served_models"], [SONNET])
        info = self.backend(FakeClaudeCLI(version_ok=False)).server_info()
        self.assertNotIn("served_models", info)
        self.assertIn("command failed", info["served_models_error"])
        info = self.backend(FakeClaudeCLI(logged_in=False)).server_info()
        self.assertNotIn("served_models", info)
        self.assertIn("not logged in", info["served_models_error"])

    def test_factories(self):
        self.assertEqual(backends.make_api_backend("sonnet", runner=FakeClaudeCLI()).served_model, SONNET)
        with self.assertRaises(backends.BackendError):
            backends.make_backend("sonnet", "http://x/v1", client=SimpleNamespace())
        with self.assertRaises(backends.BackendError):
            backends.make_api_backend("base", runner=FakeClaudeCLI())
        self.assertIn("sonnet", backends.MODEL_CHOICES)


@mock.patch.object(backends.VLLMBackend, "server_info", no_server_info)
class ClaudeRunTest(MiniDatasetTest):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.out = self.tmp / "runs"
        self.adapter = self.tmp / "adapter"
        self.adapter.mkdir()
        (self.adapter / "settings.yaml").write_text("base_model: models/Qwen3.8-27B\n", encoding="utf-8")

    def tearDown(self):
        self._tmp.cleanup()

    def run_model(self, model, client, *extra):
        before = set(self.out.glob("*")) if self.out.exists() else set()
        if model in backends.API_MODELS:
            where = []
        elif model == "base":
            where = ["--endpoint", "http://fake:8000/v1", "--base-model", "models/Qwen3.8-27B"]
        else:
            where = ["--endpoint", "http://fake:8000/v1", "--adapter", str(self.adapter)]
        code = quiet(run_eval.main, ["--model", model, "--out", str(self.out), *self.dataset_args, "--n-boot", "0",
                                     *where, *extra], client=client)
        new = set(self.out.glob("*")) - before
        return code, (new.pop() if new else None)

    def test_sonnet_run_completes_with_the_same_prompts(self):
        code, base_dir = self.run_model("base", FakeServer(self.ds))
        self.assertEqual(code, 0)
        client = FakeClaudeCLI(self.ds)
        code, run_dir = self.run_model("sonnet", client)
        self.assertEqual(code, 0)
        config = read_json(run_dir / "config.json")
        self.assertEqual(config["status"], "complete")
        self.assertEqual(config["model"]["role"], "sonnet")
        self.assertEqual(config["model"]["served_model"], SONNET)
        self.assertEqual(config["backend"]["backend"], "claude_code")
        self.assertIsNone(config["decoding"]["temperature"])
        self.assertTrue(any("reference run" in w for w in config["warnings"]))
        self.assertEqual((run_dir / "prompts.jsonl").read_bytes(), (base_dir / "prompts.jsonl").read_bytes())
        self.assertEqual(len(client.calls), config["counts"]["cases_in_run"])
        # graded from the draft labels, so every criterion parses and matches
        m = read_json(run_dir / "metrics.json")
        self.assertEqual(m["criterion"]["coverage"]["value"], 1.0)
        self.assertEqual(m["criterion"]["strict_exact_agreement"]["value"], 1.0)

    def test_sonnet_run_refusals(self):
        code, run_dir = self.run_model("sonnet", FakeClaudeCLI(self.ds), "--endpoint", "http://fake:8000/v1")
        self.assertEqual((code, run_dir), (1, None))
        code, run_dir = self.run_model("sonnet", FakeClaudeCLI(self.ds), "--temperature", "0.5")
        self.assertEqual((code, run_dir), (1, None))
        client = FakeClaudeCLI(self.ds, version_ok=False)   # CLI missing or broken: nothing is sent
        code, run_dir = self.run_model("sonnet", client)
        self.assertEqual((code, run_dir, client.calls), (1, None, []))
        client = FakeClaudeCLI(self.ds, logged_in=False)    # not logged in: nothing is sent
        code, run_dir = self.run_model("sonnet", client)
        self.assertEqual((code, run_dir, client.calls), (1, None, []))

    def test_compare_with_reference(self):
        _, base_dir = self.run_model("base", FakeServer(self.ds))
        _, ft_dir = self.run_model("fine_tuned", FakeServer(self.ds))
        wrong = mid("alpha_01_ans02")
        g = self.cases[wrong]["draft_ground_truth"]["criteria"][0]
        changed = with_levels(self.cases[wrong], {g["criterion_id"]: "minimal" if g["level"] == "full" else "full"})
        _, ref_dir = self.run_model("sonnet", FakeClaudeCLI(self.ds, {wrong: render_grade(self.cases[wrong], changed)}))

        r = compare.compare(base_dir, ft_dir, n_boot=50, seed=0, reference_dir=ref_dir)
        ref = r["reference"]
        self.assertEqual(ref["model"]["served_model"], SONNET)
        agree = ref["vs_base"]["strict_exact_agreement"]
        self.assertEqual(agree["base"], 1.0)
        self.assertLess(agree["reference"], 1.0)
        self.assertEqual(agree["verdict"], "regressed")
        self.assertEqual(ref["vs_fine_tuned"]["strict_exact_agreement"]["fine_tuned"], 1.0)
        md = compare.render(r)
        self.assertIn(f"## Reference model: {SONNET}", md)
        self.assertIn("Not a controlled comparison", md)
        # without --reference the result is unchanged
        self.assertNotIn("reference", compare.compare(base_dir, ft_dir, n_boot=50, seed=0))

        with self.assertRaisesRegex(compare.CompareError, "not one of"):
            compare.compare(base_dir, ft_dir, n_boot=0, seed=0, reference_dir=base_dir)
        _, other = self.run_model("sonnet", FakeClaudeCLI(self.ds), "--test-type", "original")
        with self.assertRaisesRegex(compare.CompareError, "reference run differs"):
            compare.compare(base_dir, ft_dir, n_boot=0, seed=0, reference_dir=other)


if __name__ == "__main__":
    unittest.main()
