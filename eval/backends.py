"""Send evaluation prompts to a model.

VLLMBackend talks to the vLLM server started by jobs/serve_model.sh, or by eval/jobs with the
fine-tuned LoRA, through its OpenAI-compatible API. The base and fine-tuned models differ only in
the served model name: the same Decoding goes with every request, and the messages are passed on
as given (eval/prompt.py builds them).

Each request is sent once. A request that fails is recorded as a failure, never retried, because a
retry can return a different answer. The model's reply is kept verbatim: nothing is stripped or
repaired here. Saved replies are re-scored without a model by `run_eval.py --rescore`.

ClaudeCodeBackend sends the same messages to Claude Sonnet through the Claude Code CLI (`claude -p`),
on the logged-in Claude account, as a reference point next to the base and fine-tuned models. It is
not a controlled comparison: Claude Code sets its own temperature, thinking and output limit, so
replies can differ between runs.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
import urllib.request
from dataclasses import asdict, dataclass, field

from eval import prompt

# The names the models are served under. qwen3.8-27b is set in jobs/serve_model.sh; gradeai-ft is
# the --lora-modules name the eval job gives the adapter.
SERVED_MODELS = {"base": "qwen3.8-27b", "fine_tuned": "gradeai-ft"}
# Reference models, run through the Claude Code CLI instead of vLLM.
API_MODELS = {"sonnet": "claude-sonnet-5-5"}
MODEL_CHOICES = sorted({**SERVED_MODELS, **API_MODELS})


class BackendError(Exception):
    pass


@dataclass(frozen=True)
class Decoding:
    """Settings sent with every request, the same for both models."""
    temperature: float = 0.0       # 0 always picks the most likely token, so a rerun gives the same answer
    top_p: float = 1.0
    max_tokens: int = 2048
    seed: int = 0
    enable_thinking: bool = False  # the training answers have no thinking (training/compare_adapter.py)

    def __post_init__(self):
        if self.temperature < 0:
            raise BackendError("temperature must be >= 0")
        if not 0 < self.top_p <= 1:
            raise BackendError("top_p must be in (0, 1]")
        if self.max_tokens <= 0:
            raise BackendError("max_tokens must be positive")

    def to_dict(self) -> dict:
        return asdict(self)

    def request_kwargs(self) -> dict:
        return {"temperature": self.temperature, "top_p": self.top_p, "max_tokens": self.max_tokens,
                "seed": self.seed,
                "extra_body": {"chat_template_kwargs": {"enable_thinking": self.enable_thinking}}}


DEFAULT_DECODING = Decoding()


@dataclass
class Generation:
    """One model reply, as saved in raw_outputs.jsonl."""
    test_id: str
    prompt_sha256: str
    text: str | None                  # the reply verbatim; None if there was none
    error: str | None = None          # set when the request failed
    finish_reason: str | None = None  # "length" means the reply hit max_tokens
    reasoning: str | None = None      # thinking text, if the server returned it separately
    served_model: str | None = None   # the model name the server reported
    usage: dict | None = None
    latency_s: float | None = None
    extra: dict = field(default_factory=dict)

    def to_record(self) -> dict:
        return asdict(self)

    @classmethod
    def from_record(cls, record: dict) -> "Generation":
        known = {k: record[k] for k in cls.__dataclass_fields__ if k in record}
        return cls(**known)


def served_model_for(model: str, override: str | None = None) -> str:
    known = {**SERVED_MODELS, **API_MODELS}
    if model not in known:
        raise BackendError(f"unknown model {model!r}; choose from {MODEL_CHOICES}")
    return override or known[model]


class VLLMBackend:
    name = "vllm"

    def __init__(self, endpoint: str, served_model: str, decoding: Decoding = DEFAULT_DECODING,
                 client=None, timeout: float = 600.0):
        self.endpoint = endpoint.rstrip("/")
        self.served_model = served_model
        self.decoding = decoding
        self.timeout = timeout
        self.client = client if client is not None else self._make_client()

    def _make_client(self):
        try:
            from openai import OpenAI
        except ImportError as exc:
            raise BackendError("VLLMBackend needs the openai package, which env/model has. "
                               "Run inside env/model.") from exc
        # max_retries=0: the SDK would otherwise resend a failed request on its own.
        return OpenAI(base_url=self.endpoint, api_key="EMPTY", max_retries=0, timeout=self.timeout)

    def describe(self) -> dict:
        return {"backend": self.name, "endpoint": self.endpoint, "served_model": self.served_model,
                "decoding": self.decoding.to_dict(), "retries": 0, "timeout_s": self.timeout}

    def recorded_decoding(self) -> dict:
        """The decoding settings as actually sent, for the run config."""
        return self.decoding.to_dict()

    def generate(self, test_id: str, messages: list[dict]) -> Generation:
        prompt_sha256 = prompt.messages_sha256(messages)
        start = time.monotonic()
        try:
            response = self.client.chat.completions.create(
                model=self.served_model, messages=messages, **self.decoding.request_kwargs())
        except Exception as exc:  # noqa: BLE001 - every failure is recorded, none is retried
            return Generation(test_id, prompt_sha256, text=None, error=f"{type(exc).__name__}: {exc}",
                              latency_s=time.monotonic() - start)
        latency = time.monotonic() - start
        try:
            choice = response.choices[0]
            message = choice.message
        except (AttributeError, IndexError, TypeError) as exc:
            return Generation(test_id, prompt_sha256, text=None, error=f"malformed response: {exc}",
                              latency_s=latency)
        usage = getattr(response, "usage", None)
        return Generation(
            test_id, prompt_sha256,
            text=getattr(message, "content", None),
            finish_reason=getattr(choice, "finish_reason", None),
            reasoning=getattr(message, "reasoning_content", None),
            served_model=getattr(response, "model", None),
            usage=({k: getattr(usage, k, None) for k in ("prompt_tokens", "completion_tokens", "total_tokens")}
                   if usage is not None else None),
            latency_s=latency)

    def server_info(self, fetch=None) -> dict:
        """vLLM version and the model names being served, for the run config. Never raises."""
        fetch = fetch or self._fetch_json
        root = self.endpoint.removesuffix("/v1")
        info = {}
        try:
            info["vllm_version"] = fetch(root + "/version").get("version")
        except Exception as exc:  # noqa: BLE001
            info["vllm_version_error"] = f"{type(exc).__name__}: {exc}"
        try:
            info["served_models"] = [m.get("id") for m in fetch(self.endpoint + "/models").get("data", [])]
        except Exception as exc:  # noqa: BLE001
            info["served_models_error"] = f"{type(exc).__name__}: {exc}"
        return info

    def _fetch_json(self, url: str) -> dict:
        with urllib.request.urlopen(url, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))


class ClaudeCodeBackend:
    """A Claude model run through the Claude Code CLI in headless mode (`claude -p`), on the Claude
    account the CLI is logged in to. Uses that account's Claude Code usage, not a separate API key.

    Each case is one fresh `claude -p` call from an empty temporary folder, with:
      --system-prompt   the eval's system message, replacing Claude Code's own system prompt
      --tools ""        no tools, so the model can't read files (the test set holds the labels)
      --setting-sources "" and --strict-mcp-config   no user/project settings, plugins or MCP servers
      --no-session-persistence --output-format json
    The user message goes in on stdin, unchanged. ANTHROPIC_API_KEY is removed from the child's
    environment so the CLI uses the logged-in account rather than API billing.

    Claude Code sets temperature, thinking and max_tokens itself, so they can't match the vLLM runs.
    """
    name = "claude_code"

    def __init__(self, served_model: str, decoding: Decoding = DEFAULT_DECODING, runner=None,
                 timeout: float = 600.0, executable: str = "claude"):
        if (decoding.temperature, decoding.top_p, decoding.seed, decoding.max_tokens) != (
                DEFAULT_DECODING.temperature, DEFAULT_DECODING.top_p, DEFAULT_DECODING.seed,
                DEFAULT_DECODING.max_tokens):
            raise BackendError("Claude Code sets its own temperature, top_p, seed and max_tokens; "
                               "leave them at their defaults")
        if decoding.enable_thinking:
            raise BackendError("enable_thinking can't be set for a Claude Code run")
        self.served_model = served_model
        self.decoding = decoding
        self.timeout = timeout
        self.executable = executable
        self.runner = runner if runner is not None else subprocess.run

    def describe(self) -> dict:
        return {"backend": self.name, "served_model": self.served_model, "executable": self.executable,
                "decoding": self.recorded_decoding(), "retries": 0, "timeout_s": self.timeout,
                "flags": self.flags("<system message>")}

    def recorded_decoding(self) -> dict:
        return {"temperature": None, "top_p": None, "seed": None, "max_tokens": None,
                "thinking": "Claude Code default",
                "note": "set by Claude Code, not by this suite; not deterministic"}

    @staticmethod
    def split_system(messages: list[dict]) -> tuple[str | None, list[dict]]:
        """System messages must come first; they become --system-prompt."""
        system, rest = [], []
        for m in messages:
            if m["role"] == "system":
                if rest:
                    raise BackendError("a system message after a user or assistant message can't be sent")
                system.append(m["content"])
            else:
                rest.append(m)
        return ("\n\n".join(system) if system else None), rest

    def flags(self, system: str | None) -> list[str]:
        argv = [self.executable, "-p", "--model", self.served_model, "--output-format", "json",
                "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"]
        if system is not None:
            argv += ["--system-prompt", system]
        return argv

    @staticmethod
    def child_env() -> dict:
        env = dict(os.environ)
        for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"):
            env.pop(key, None)
        return env

    def generate(self, test_id: str, messages: list[dict]) -> Generation:
        prompt_sha256 = prompt.messages_sha256(messages)
        system, rest = self.split_system(messages)
        if [m["role"] for m in rest] != ["user"]:
            raise BackendError("a Claude Code run sends one user message per case")
        start = time.monotonic()
        try:
            with tempfile.TemporaryDirectory(prefix="gradeai-claude-") as cwd:
                proc = self.runner(self.flags(system), input=rest[0]["content"], capture_output=True, text=True,
                                   timeout=self.timeout, cwd=cwd, env=self.child_env())
        except Exception as exc:  # noqa: BLE001 - every failure is recorded, none is retried
            return Generation(test_id, prompt_sha256, text=None, error=f"{type(exc).__name__}: {exc}",
                              latency_s=time.monotonic() - start)
        latency = time.monotonic() - start
        try:
            out = json.loads(proc.stdout)
            if not isinstance(out, dict):
                raise ValueError("not a JSON object")
        except ValueError as exc:
            detail = (proc.stderr or proc.stdout or "").strip()[:500]
            return Generation(test_id, prompt_sha256, text=None, latency_s=latency,
                              error=f"claude exited {proc.returncode}, unreadable output ({exc}): {detail}")
        usage = out.get("usage") or {}
        models = list((out.get("modelUsage") or {}).keys())
        extra = {k: out.get(k) for k in ("subtype", "is_error", "stop_reason", "num_turns", "total_cost_usd",
                                         "duration_ms", "session_id") if k in out}
        extra["model_usage"] = out.get("modelUsage")
        failed = proc.returncode != 0 or out.get("is_error") or out.get("subtype") not in (None, "success")
        text = out.get("result")
        stop = out.get("stop_reason")
        prompt_tokens = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens",
                                                         "cache_read_input_tokens")) if usage else None
        completion_tokens = usage.get("output_tokens") if usage else None
        return Generation(
            test_id, prompt_sha256,
            text=None if failed else text,
            error=(f"claude exited {proc.returncode} ({out.get('subtype')}): {str(text)[:500]}" if failed else None),
            finish_reason={"max_tokens": "length", "end_turn": "stop"}.get(stop, stop),
            served_model=models[0] if len(models) == 1 else (",".join(models) or None),
            usage=({"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens,
                    "total_tokens": (prompt_tokens + completion_tokens
                                     if prompt_tokens is not None and completion_tokens is not None else None)}
                   if usage else None),
            latency_s=latency, extra=extra)

    def server_info(self, fetch=None) -> dict:
        """Checks that the claude CLI runs and is logged in to a Claude account (no model call, no
        usage), so a run with no login stops before any case is sent. Never raises."""
        info = {"cli": self.executable}
        try:
            proc = self.runner([self.executable, "--version"], capture_output=True, text=True, timeout=60,
                               env=self.child_env())
            if proc.returncode != 0:
                raise BackendError(f"`claude --version` exited {proc.returncode}: {(proc.stderr or '').strip()[:200]}")
            info["claude_code_version"] = proc.stdout.strip()
            proc = self.runner([self.executable, "auth", "status"], capture_output=True, text=True, timeout=60,
                               env=self.child_env())
            status = json.loads(proc.stdout)
            info["auth_method"] = status.get("authMethod")
            if not status.get("loggedIn"):
                raise BackendError("the claude CLI is not logged in; run `claude auth login` in a terminal")
            info["served_models"] = [self.served_model]
        except Exception as exc:  # noqa: BLE001
            info["served_models_error"] = f"{type(exc).__name__}: {exc}"
        return info


def make_api_backend(model: str, decoding: Decoding = DEFAULT_DECODING, served_model: str | None = None,
                     runner=None) -> ClaudeCodeBackend:
    if model not in API_MODELS:
        raise BackendError(f"{model!r} is not a Claude Code model; choose from {sorted(API_MODELS)}")
    return ClaudeCodeBackend(served_model_for(model, served_model), decoding, runner=runner)


def make_backend(model: str, endpoint: str, decoding: Decoding = DEFAULT_DECODING,
                 served_model: str | None = None, client=None) -> VLLMBackend:
    """A VLLMBackend for "base" or "fine_tuned". Only the served model name differs between them."""
    if model in API_MODELS:
        raise BackendError(f"{model!r} is reached through its API, not vLLM; use make_api_backend")
    name = served_model_for(model, served_model)
    if model == "fine_tuned" and name == SERVED_MODELS["base"]:
        raise BackendError(f"the fine-tuned model can't be served as {name!r}, the base model's name")
    return VLLMBackend(endpoint, name, decoding, client=client)
