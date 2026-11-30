"""Turn gradeai-grader subagent transcripts into a normal run folder, so compare.py can use them.

The Claude reference grades can be made inside a Claude Code session, with no API key and no CLI
login: the session spawns the `gradeai-grader` subagent (~/.claude/agents/gradeai-grader.md: model
sonnet, no tools, the eval's system message as its system prompt) once per case, pasting the case's
user message exactly as its prompt. Claude Code saves every subagent's conversation under

    ~/.claude/projects/<project>/<session id>/subagents/agent-*.jsonl   (+ .meta.json, .prefix.json)

This script reads those files and writes a run folder like run_eval.py does (config.json,
prompts.jsonl, raw_outputs.jsonl, parsed.jsonl, metrics.json, summary.md), with model role "sonnet":

    python eval/import_grader.py --transcripts ~/.claude/projects/<project>/<session id>/subagents \\
        --out ~/scratch/gradeai-eval/runs
    python eval/import_grader.py --transcripts <dir> --check      # what is graded and missing; writes nothing

Nothing is retyped: the reply is the text the grader handed back, read from its transcript. Each
transcript is checked before it is used:
  - its agent type is gradeai-grader, and it had no tool but the hand-back one (from .prefix.json, or
    the transcript's prompt snapshot when that file is missing) and called no other;
  - its prompt equals the built user message of one selected case, byte for byte (that is how the
    case is found), and its system prompt starts with the eval's exact system message;
  - no case was graded twice (each request is sent once; move a duplicate out to choose).
Transcripts of other subagents, or with a prompt that matches no case, are skipped and listed.
Every selected case needs a grade, or nothing is written.

It is a reference point, not a controlled comparison: Claude Code adds its own context (the hand-back
instructions, the project's memory index, git status, the date) and sets its own decoding
(effort, adaptive thinking; no temperature 0 or seed). compare.py shows it with --reference.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path

if __package__ in (None, ""):  # run as `python eval/import_grader.py`
    sys.path[0] = str(Path(__file__).resolve().parent.parent)

from eval import backends, dataset, metrics, prompt, run_eval  # noqa: E402

AGENT_TYPE = "gradeai-grader"
HANDBACK = "SubagentHandback"
MODEL_ROLE = "sonnet"


class GraderImportError(Exception):
    pass


def _timestamp(value) -> dt.datetime | None:
    try:
        return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def read_transcript(path: Path) -> dict:
    """What one subagent transcript holds that matters here. Raises GraderImportError if unreadable."""
    try:
        lines = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
        meta = json.loads(path.with_suffix(".meta.json").read_text(encoding="utf-8"))
        prefix_path = path.with_suffix(".prefix.json")
        prefix = json.loads(prefix_path.read_text(encoding="utf-8")).get("state", {}) if prefix_path.exists() else {}
    except (OSError, ValueError) as exc:
        raise GraderImportError(f"{path.name}: can't read the transcript ({exc})") from None
    users = [l for l in lines if l.get("type") == "user"]
    assistants = [l for l in lines if l.get("type") == "assistant"]
    first = users[0]["message"].get("content") if users else None
    snapshots = [l["attachment"] for l in lines if l.get("type") == "attachment"
                 and isinstance(l.get("attachment"), dict) and l["attachment"].get("type") == "prompt_snapshot"]
    system = next((s.get("systemPrompt") for s in snapshots), None)
    # The tool list: from .prefix.json, or else from the transcript's own prompt snapshot (Claude Code
    # does not always write .prefix.json; where both exist they agree).
    tools, tools_from = prefix.get("toolNames"), "prefix.json"
    if tools is None:
        listed = next((s["tools"] for s in snapshots if isinstance(s.get("tools"), list)), None)
        tools = [t.get("name") if isinstance(t, dict) else t for t in listed] if listed is not None else None
        tools_from = "prompt_snapshot" if tools is not None else None
    reply, called, models, usage = None, [], set(), {"prompt_tokens": 0, "completion_tokens": 0}
    for a in assistants:
        message = a.get("message") or {}
        if message.get("model"):
            models.add(message["model"])
        u = message.get("usage") or {}
        usage["prompt_tokens"] += sum(u.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens",
                                                               "cache_read_input_tokens"))
        usage["completion_tokens"] += u.get("output_tokens") or 0
        for block in message.get("content") or []:
            if block.get("type") == "tool_use":
                called.append(block.get("name"))
                if block.get("name") == HANDBACK:
                    reply = (block.get("input") or {}).get("message")
    usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
    start = _timestamp(users[0].get("timestamp")) if users else None
    end = _timestamp(assistants[-1].get("timestamp")) if assistants else None
    return {"file": path.name, "agent_type": meta.get("agentType"), "model": meta.get("model"),
            "models": sorted(models), "finished": meta.get("finished"), "tools": tools, "tools_from": tools_from,
            "effort": prefix.get("effortValue"), "thinking": prefix.get("thinkingMode"),
            "prompt": first if isinstance(first, str) else None, "system": system, "reply": reply,
            "called": called, "usage": usage if assistants else None,
            "latency_s": (end - start).total_seconds() if start and end else None}


def transcript_problems(t: dict, system_message: str | None) -> list[str]:
    """Why a grader transcript can't be used (empty if it can)."""
    problems = []
    if t["tools"] is None:
        problems.append("no saved tool list (.prefix.json or prompt snapshot), so it can't be shown to have had no tools")
    elif set(t["tools"]) - {HANDBACK}:
        problems.append(f"it had tools {sorted(set(t['tools']) - {HANDBACK})}")
    if set(t["called"]) - {HANDBACK}:
        problems.append(f"it called {sorted(set(t['called']) - {HANDBACK})}")
    if system_message is not None and not (t["system"] and t["system"][0] == system_message):
        problems.append("its system prompt does not start with the eval's system message")
    if len(t["models"]) > 1:
        problems.append(f"it ran on more than one model {t['models']}")
    return problems


def collect(dirs: list[Path], records: list[dict]) -> dict:
    """Match grader transcripts to the selected cases' prompts."""
    by_user = {}
    for r in records:
        roles = [m["role"] for m in r["messages"]]
        if roles != ["system", "user"]:
            raise GraderImportError(f"{r['test_id']}: expected a system and a user message, got {roles}")
        by_user.setdefault(r["messages"][1]["content"], []).append(r)
    found, skipped, refused = {}, [], []
    files = sorted(p for d in dirs for p in Path(d).expanduser().glob("agent-*.jsonl"))
    for path in files:
        t = read_transcript(path)
        if t["agent_type"] != AGENT_TYPE:
            continue
        matches = by_user.get(t["prompt"]) or []
        if not matches:
            skipped.append(f"{t['file']}: its prompt matches no selected case")
            continue
        if len(matches) > 1:
            raise GraderImportError(f"{t['file']}: its prompt matches {len(matches)} cases; can't tell which")
        r = matches[0]
        problems = transcript_problems(t, r["messages"][0]["content"])
        if problems:
            refused.append(f"{t['file']} ({r['test_id']}): " + "; ".join(problems))
            continue
        found.setdefault(r["test_id"], []).append(t)
    duplicates = {tid: [t["file"] for t in ts] for tid, ts in found.items() if len(ts) > 1}
    missing = [r["test_id"] for r in records if r["test_id"] not in found]
    return {"found": {tid: ts[0] for tid, ts in found.items()}, "duplicates": duplicates, "missing": missing,
            "skipped": skipped, "refused": refused, "files": len(files)}


def generation(record: dict, t: dict) -> backends.Generation:
    return backends.Generation(
        record["test_id"], record["prompt_sha256"], text=t["reply"],
        error=None if t["reply"] is not None else "the grader handed back no reply",
        finish_reason="stop" if t["reply"] is not None else None,
        served_model=t["models"][0] if t["models"] else t["model"], usage=t["usage"], latency_s=t["latency_s"],
        extra={"transcript": t["file"], "effort": t["effort"], "thinking": t["thinking"], "tools": t["tools"],
               "tools_from": t["tools_from"]})


def report_lines(c: dict, n_cases: int) -> list[str]:
    lines = [f"{c['files']} subagent transcript(s) read; {len(c['found'])} of {n_cases} cases graded"]
    lines += [f"  missing: {len(c['missing'])} case(s), e.g. {c['missing'][:5]}"] if c["missing"] else []
    lines += [f"  graded twice: {tid} in {files}" for tid, files in c["duplicates"].items()]
    lines += [f"  refused: {x}" for x in c["refused"]]
    lines += [f"  skipped: {x}" for x in c["skipped"]]
    return lines


def run(args) -> Path | None:
    ds = run_eval.load_dataset(args.group, args.dataset, args.expected_sha256)
    selection = dataset.select(ds, test_types=args.test_type, topics=args.topic, question_ids=args.question_id)
    dataset.require_selected(ds, selection)
    wanted = {i.test_id for i in selection.items}
    records = [r for r in prompt.build_prompts(ds) if r["test_id"] in wanted]
    c = collect([Path(d) for d in args.transcripts], records)
    print("\n".join(report_lines(c, len(records))))
    if args.check:
        return None
    if c["missing"] or c["duplicates"] or c["refused"]:
        raise GraderImportError("not written: every selected case needs exactly one usable grade (see above)")

    out = Path(args.out)
    run_eval.check_out_dir(out)
    out.mkdir(parents=True, exist_ok=True)
    run_dir = run_eval.new_run_dir(out, MODEL_ROLE)
    messages, prompts_file = run_eval.write_prompts(ds, selection, run_dir)
    by_id = {r["test_id"]: r for r in records}
    raw = [generation(by_id[i.test_id], c["found"][i.test_id]) for i in selection.items]
    for g in raw:
        if g.prompt_sha256 != prompt.messages_sha256(messages[g.test_id]):
            raise GraderImportError(f"{g.test_id}: the saved prompt does not match the one graded")
    run_eval.write_jsonl(run_dir / run_eval.RAW, [g.to_record() for g in raw])
    first = next(iter(c["found"].values()))
    served = sorted({g.served_model for g in raw if g.served_model})
    config = {
        "tool": "eval/import_grader.py",
        "created_at": run_eval.now(),
        "status": "complete",
        "status_detail": f"{len(raw)} grader replies imported",
        "provisional": True,
        "labels_note": dataset.labels_note(ds.describe()),
        "dataset": ds.describe(),
        "prompt": prompt.describe(ds),
        "prompts_file": prompts_file,
        "model": {"role": MODEL_ROLE, "served_model": ",".join(served) or None, "base_model": None, "adapter": None},
        "backend": {"backend": "claude_code_subagent", "agent_type": AGENT_TYPE, "retries": 0,
                    "transcript_dirs": [str(Path(d).expanduser()) for d in args.transcripts]},
        "decoding": {"temperature": None, "top_p": None, "seed": None, "max_tokens": None,
                     "effort": first["effort"], "thinking": first["thinking"],
                     "note": "set by Claude Code, not by this suite; not deterministic"},
        "selection": selection.describe(),
        "selection_headline": selection.headline(),
        "metrics_settings": {"n_boot": args.n_boot, "seed": args.boot_seed},
        "code": run_eval.git_info(),
        "environment": run_eval.environment(),
        "warnings": ["a reference run graded by Claude Code subagents: Claude Code adds its own context and "
                     "sets its own decoding, so it can't match the vLLM runs"]
                    + [f"skipped: {x}" for x in c["skipped"]],
        "server": {"claude_code_subagents": True},
        "counts": {"cases_in_run": len(raw), "replies_saved": len(raw),
                   "request_errors": sum(g.error is not None for g in raw)},
        "finished_at": run_eval.now(),
    }
    run_eval.write_json(run_dir / run_eval.CONFIG, config)
    run_eval.write_results(run_dir, config, ds, selection, raw, args.n_boot, args.boot_seed)
    return run_dir


def csv(value: str) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()]


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--transcripts", nargs="+", required=True, help="subagents folder(s) of the grading session(s)")
    p.add_argument("--out", help="folder for run folders (outside the repo)")
    p.add_argument("--check", action="store_true", help="only report what is graded and missing; write nothing")
    p.add_argument("--group", choices=sorted(dataset.GROUPS))
    p.add_argument("--dataset")
    p.add_argument("--expected-sha256")
    p.add_argument("--test-type", type=csv)
    p.add_argument("--topic", type=csv)
    p.add_argument("--question-id", type=csv)
    p.add_argument("--n-boot", type=int, default=metrics.N_BOOT)
    p.add_argument("--boot-seed", type=int, default=metrics.SEED)
    return p


def main(argv=None) -> int:
    args = parser().parse_args(argv)
    try:
        if not args.check and not args.out:
            raise GraderImportError("--out is needed unless --check is given")
        run_dir = run(args)
        if run_dir is not None:
            print(f"complete: wrote {run_dir}")
        return 0
    except (GraderImportError, run_eval.RunError, dataset.DatasetError, metrics.MetricsError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
