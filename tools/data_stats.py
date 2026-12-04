"""Statistics for a combined training set made by tools/combine_sdg.py.

Shows how evenly the data is spread over topics, and how the grades in the grading
examples are distributed, so skew (a topic with too few examples, a skill graded almost
always full marks, one question dominating a skill) is easy to see.

Reads OUT/manifest.json to find the source runs, and works out which topic every example
in OUT/skills_train_msgs.jsonl came from (the combined file doesn't record it).

Reports:
  phase 1 (knowledge_train_msgs): examples per knowledge topic, average lengths
  phase 2 (skills_train_msgs):    examples per topic before and after cleanup, grading vs other
  grading examples, per skill and overall:
    - score as a % of the total: histogram, mean, median, full marks, zero
    - level counts (full / partial / minimal / none), overall and per criterion
    - per question: how many examples, mean score, full marks
    - student answers: unique, empty or very short
    - the seed grades the examples were generated from, for comparison
  flags: likely skew worth a look

Writes everything to OUT/stats.json (or --json PATH) and prints a readable summary.

It also takes a single .jsonl file of phase 2 examples (for example a skills_train_msgs or
node_datasets file straight from ilab). Then each example's topic comes from its
leaf_node_path, and there is no phase 1 and no before/after-cleanup count.

Usage:  python3 tools/data_stats.py data/combined/qwen3-30b-v6 [--json FILE]
        python3 tools/data_stats.py path/to/examples.jsonl --json FILE
"""

import argparse
import collections
import glob
import hashlib
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from combine_sdg import GRADE, GRADED, fix_context, is_grading, turn  # noqa: E402

LEVELS = ("full", "partial", "minimal", "none")
BINS = [f"{lo}-{lo + 9}" for lo in range(0, 100, 10)] + ["100"]


def key(rec):
    return hashlib.sha1(json.dumps(rec.get("messages"), sort_keys=True).encode()).digest()


def field(rec, name):
    """A field from the record itself, or from its metadata JSON string (skills_train_msgs)."""
    if name in rec:
        return rec[name]
    meta = rec.get("metadata")
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except ValueError:
            return None
    return meta.get(name) if isinstance(meta, dict) else None


def short_leaf(path):
    return (path or "").replace("compositional_skills_", "", 1)


LEAF_PARENTS = ("compositional_skills_grounded_grading_csc236_",
                "compositional_skills_grounded_mathematics_proof_structure_",
                "compositional_skills_linguistics_mathematical_notation_",
                "knowledge_computer_science_csc236_")


def topic_from_leaf(leaf):
    """Topic name from a leaf_node_path, named like the folders in data/generated (skill_regex, induction)."""
    if not leaf:
        return "(no leaf_node_path)"
    for parent in LEAF_PARENTS:
        if leaf.startswith(parent):
            rest = leaf[len(parent):]
            return "skill_" + rest if leaf.startswith("compositional_skills") else rest
    return short_leaf(leaf)


def question_of(user):
    q = user.split("Question:", 1)[-1] if "Question:" in user else user
    q = q.split("Rubric", 1)[0]
    return " ".join(q.split())[:110]


def student_of(user):
    return user.split("Student Answer:", 1)[1].strip() if "Student Answer:" in user else ""


def parse_grade(user, ans):
    """(score, out_of, [(criterion, level), ...]) or None."""
    g = GRADE.search(ans)
    if not g:
        return None
    return float(g.group(1)), float(g.group(2)), [(f"C{c}", lv) for c, lv, _ in GRADED.findall(ans)]


def bin_of(pct):
    return "100" if pct >= 100 else BINS[min(int(pct // 10), 9)]


def summarize(pcts):
    if not pcts:
        return {}
    return {"mean_pct": round(statistics.mean(pcts), 1),
            "median_pct": round(statistics.median(pcts), 1),
            "stdev_pct": round(statistics.pstdev(pcts), 1),
            "full_marks_pct": round(100 * sum(p >= 100 for p in pcts) / len(pcts), 1),
            "zero_pct": round(100 * sum(p == 0 for p in pcts) / len(pcts), 1),
            "at_least_80_pct": round(100 * sum(p >= 80 for p in pcts) / len(pcts), 1)}


class GradeStats:
    def __init__(self):
        self.pcts, self.scores, self.out_of = [], collections.Counter(), collections.Counter()
        self.levels, self.by_crit = collections.Counter(), collections.defaultdict(collections.Counter)
        self.questions = collections.defaultdict(list)
        self.students, self.short_students = set(), 0
        self.student_chars = []
        self.over_total = 0
        self.seeds = {}  # (question, seed answer text) -> pct

    def add(self, rec):
        user, ans = turn(rec, "user"), turn(rec, "assistant")
        parsed = parse_grade(user, ans)
        if not parsed:
            return
        score, total, crits = parsed
        if total <= 0:
            return
        pct = 100 * score / total
        self.over_total += score > total
        self.pcts.append(pct)
        self.scores[f"{score:g}/{total:g}"] += 1
        self.out_of[f"{total:g}"] += 1
        for c, lv in crits:
            self.levels[lv] += 1
            self.by_crit[c][lv] += 1
        q = question_of(user)
        self.questions[q].append(pct)
        s = student_of(user)
        self.students.add(s)
        self.student_chars.append(len(s))
        self.short_students += len(s) < 20
        seed = field(rec, "seed_response")
        if isinstance(seed, str):
            sp = parse_grade(field(rec, "seed_context") or "", seed)
            if sp and sp[1] > 0:
                self.seeds[(q, seed)] = (100 * sp[0] / sp[1], [lv for _, lv in sp[2]])

    def report(self):
        if not self.pcts:
            return None
        hist = collections.Counter(bin_of(p) for p in self.pcts)
        seed_pcts = [p for p, _ in self.seeds.values()]
        seed_levels = collections.Counter(lv for _, lvs in self.seeds.values() for lv in lvs)
        qs = []
        for q, ps in sorted(self.questions.items(), key=lambda kv: -len(kv[1])):
            qs.append({"question": q, "n": len(ps), "share_pct": round(100 * len(ps) / len(self.pcts), 1),
                       **summarize(ps),
                       "seed_pcts": sorted(round(p, 1) for (sq, _), (p, _) in self.seeds.items() if sq == q)})
        return {
            "n": len(self.pcts), **summarize(self.pcts),
            "histogram_pct": {b: hist.get(b, 0) for b in BINS},
            "out_of": dict(self.out_of),
            "score_counts": dict(sorted(self.scores.items(), key=lambda kv: float(kv[0].split("/")[0]) /
                                        float(kv[0].split("/")[1]))),
            "levels": {lv: self.levels.get(lv, 0) for lv in LEVELS},
            "levels_by_criterion": {c: {lv: cnt.get(lv, 0) for lv in LEVELS}
                                    for c, cnt in sorted(self.by_crit.items(), key=lambda kv: int(kv[0][1:]))},
            "score_over_total": self.over_total,
            "questions": qs,
            "students": {"unique": len(self.students),
                         "empty_or_under_20_chars": self.short_students,
                         "median_chars": int(statistics.median(self.student_chars))},
            "seeds": {"n": len(self.seeds), **({f"seed_{k}": v for k, v in summarize(seed_pcts).items()}
                                                  if seed_pcts else {}),
                      "pcts": sorted(round(p, 1) for p in seed_pcts),
                      "levels": {lv: seed_levels.get(lv, 0) for lv in LEVELS}},
        }


def load(path, fix):
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                rec = json.loads(line)
                if fix:
                    fix_context(rec)
                yield rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("combined", help="folder written by combine_sdg.py (has manifest.json), or one .jsonl file")
    ap.add_argument("--json", help="where to write the stats (default: COMBINED/stats.json, "
                                   "or FILE_stats.json next to a .jsonl file)")
    a = ap.parse_args()

    if os.path.isfile(a.combined):
        manifest, skills_path = None, a.combined
    elif os.path.isfile(os.path.join(a.combined, "manifest.json")):
        manifest = json.load(open(os.path.join(a.combined, "manifest.json"), encoding="utf-8"))
        skills_path = os.path.join(a.combined, "skills_train_msgs.jsonl")
    else:
        found = sorted(glob.glob(os.path.join(a.combined, "**", "*.jsonl"), recursive=True))
        print(f"{a.combined} has no manifest.json, so it isn't a folder made by combine_sdg.py.\n"
              "Combine it first, or pass one .jsonl file instead. JSONL files in it:", file=sys.stderr)
        for f in found[:30]:
            print(f"  {f}", file=sys.stderr)
        if len(found) > 30:
            print(f"  ... and {len(found) - 30} more", file=sys.stderr)
        sys.exit(1)
    root = manifest["root"] if manifest else None
    fix = manifest["options"].get("fix_repeated_context", False) if manifest else True

    # ---- which topic every phase-2 example came from
    origin, raw, raw_per_leaf = {}, collections.Counter(), collections.Counter()
    leaves_per_topic = collections.defaultdict(set)
    phase1 = {}
    for topic, files in (manifest["sources"].items() if manifest else []):
        for rel, n in files.items():
            path = os.path.join(root, rel)
            name = os.path.basename(rel)
            if name.startswith("knowledge_train_msgs"):
                users, answers, count = 0, 0, 0
                for rec in load(path, False):
                    users += len(turn(rec, "user"))
                    answers += len(turn(rec, "assistant"))
                    count += 1
                phase1[topic] = {"n": count, "avg_user_chars": users // max(count, 1),
                                 "avg_assistant_chars": answers // max(count, 1)}
                continue
            raw[topic] += n
            for rec in load(path, fix):
                origin.setdefault(key(rec), topic)
                leaf = field(rec, "leaf_node_path")
                if leaf and leaf.startswith("compositional_skills"):
                    leaves_per_topic[topic].add(leaf)
                    raw_per_leaf[(topic, leaf)] += 1
        print(f"read {topic}", file=sys.stderr)

    # A run folder with several skills in it is reported per skill.
    def label_for(topic, leaf):
        leaves = leaves_per_topic.get(topic, ())
        if len(leaves) <= 1 or not leaf:
            return topic
        prefix = os.path.commonprefix(sorted(leaves))
        prefix = prefix[:prefix.rfind("_") + 1]
        return "skill_" + leaf[len(prefix):]

    for (topic, leaf), n in raw_per_leaf.items():
        if len(leaves_per_topic[topic]) > 1:
            raw[label_for(topic, leaf)] += n
            raw[topic] -= n

    # ---- phase 2
    per = collections.defaultdict(lambda: {"kept": 0, "grading": 0, "other": 0, "user": 0, "answer": 0})
    grades = collections.defaultdict(GradeStats)
    overall = GradeStats()
    unattributed = 0
    leaf_of_label, knowledge_labels = {}, set()
    with open(skills_path, encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            rec = json.loads(line)
            leaf = field(rec, "leaf_node_path")
            if manifest:
                topic = origin.get(key(rec))
                if topic is None:
                    unattributed += 1
                    topic = "(unattributed)"
                label = label_for(topic, leaf)
            else:
                fix_context(rec)   # raw ilab output repeats the rubric after the student answer
                label = topic_from_leaf(leaf)
                if leaf and leaf.startswith("knowledge"):
                    knowledge_labels.add(label)
            if leaf and leaf.startswith("compositional_skills"):
                leaf_of_label[label] = short_leaf(leaf)
            p = per[label]
            p["kept"] += 1
            p["user"] += len(turn(rec, "user"))
            p["answer"] += len(turn(rec, "assistant"))
            if is_grading(rec):
                p["grading"] += 1
                grades[label].add(rec)
                overall.add(rec)
            else:
                p["other"] += 1

    topics = {}
    for label in sorted(per):
        p = per[label]
        r = raw.get(label)
        topics[label] = {
            "kind": ("knowledge run (knowledge Q&A mix)" if label in phase1 or label in knowledge_labels
                     else "skill run"),
            "leaf": leaf_of_label.get(label),
            "raw": r, "kept": p["kept"],
            "removed_pct": round(100 * (r - p["kept"]) / r, 1) if r else None,
            "share_of_phase2_pct": None,
            "grading": p["grading"], "other": p["other"],
            "avg_user_chars": p["user"] // p["kept"], "avg_assistant_chars": p["answer"] // p["kept"],
            "grades": grades[label].report() if label in grades else None,
        }
    total2 = sum(t["kept"] for t in topics.values())
    for t in topics.values():
        t["share_of_phase2_pct"] = round(100 * t["kept"] / total2, 1)
    total1 = sum(t["n"] for t in phase1.values())
    for t in phase1.values():
        t["share_pct"] = round(100 * t["n"] / total1, 1) if total1 else 0

    # ---- flags
    flags = []
    if phase1:
        big = max(phase1.items(), key=lambda kv: kv[1]["n"])
        small = min(phase1.items(), key=lambda kv: kv[1]["n"])
        if small[1]["n"] and big[1]["n"] / small[1]["n"] >= 3:
            flags.append(f"phase 1: {big[0]} has {big[1]['n'] / small[1]['n']:.1f}x the examples of "
                         f"{small[0]} ({big[1]['share_pct']}% vs {small[1]['share_pct']}%)")
    gtopics = {k: v for k, v in topics.items() if v["grades"]}
    if gtopics:
        counts = [v["grading"] for v in gtopics.values()]
        if min(counts) and max(counts) / min(counts) >= 2:
            lo = min(gtopics, key=lambda k: gtopics[k]["grading"])
            hi = max(gtopics, key=lambda k: gtopics[k]["grading"])
            flags.append(f"grading: {hi} has {gtopics[hi]['grading']} examples, {lo} only {gtopics[lo]['grading']}")
    for k, v in gtopics.items():
        g = v["grades"]
        if g["full_marks_pct"] >= 40:
            flags.append(f"{k}: {g['full_marks_pct']}% of grades are full marks")
        if g["mean_pct"] >= 80:
            flags.append(f"{k}: mean grade {g['mean_pct']}% (lenient, or answers too easy?)")
        if g["questions"] and g["questions"][0]["share_pct"] >= 50 and len(g["questions"]) > 1:
            flags.append(f"{k}: one question is {g['questions'][0]['share_pct']}% of its examples")
        if g["students"]["empty_or_under_20_chars"]:
            flags.append(f"{k}: {g['students']['empty_or_under_20_chars']} empty or very short student answers")
        if v["removed_pct"] and v["removed_pct"] >= 50:
            flags.append(f"{k}: cleanup removed {v['removed_pct']}% of its examples")
        s = g["seeds"]
        if s.get("seed_mean_pct") is not None and g["mean_pct"] - s["seed_mean_pct"] >= 15:
            flags.append(f"{k}: generated mean {g['mean_pct']}% vs seed mean {s['seed_mean_pct']}%")

    stats = {"dataset": os.path.abspath(a.combined), "root": root,
             "phase1": {"total": total1, "topics": phase1},
             "phase2": {"total": total2, "unattributed": unattributed, "topics": topics},
             "grading_overall": overall.report(), "flags": flags}
    out = a.json or (os.path.join(a.combined, "stats.json") if manifest
                     else os.path.splitext(a.combined)[0] + "_stats.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(stats, fh, indent=2)

    # ---- readable summary
    if manifest:
        print(f"\nPHASE 1 knowledge_train_msgs: {total1} examples")
    for k, v in sorted(phase1.items(), key=lambda kv: -kv[1]["n"]):
        print(f"  {k[:32]:32s} {v['n']:6d}  {v['share_pct']:5.1f}%")
    print(f"\nPHASE 2 skills_train_msgs: {total2} examples"
          + (f"  ({unattributed} not matched to a source)" if unattributed else ""))
    print(f"  {'topic':32s} {'raw':>5s} {'kept':>5s} {'removed':>8s} {'share':>6s} {'grading':>8s} {'other':>6s}")
    for k, v in sorted(topics.items(), key=lambda kv: -kv[1]["kept"]):
        rm = f"{v['removed_pct']:.0f}%" if v["removed_pct"] is not None else "-"
        raw_n = f"{v['raw']:d}" if v["raw"] is not None else "-"
        print(f"  {k[:32]:32s} {raw_n:>5s} {v['kept']:5d} {rm:>8s} {v['share_of_phase2_pct']:5.1f}% "
              f"{v['grading']:8d} {v['other']:6d}")
    print("\nGRADES (score as % of total)")
    print(f"  {'skill':32s} {'n':>5s} {'mean':>5s} {'median':>6s} {'full':>5s} {'zero':>5s} {'>=80':>5s}"
          f" {'qs':>3s} {'seed mean':>9s}")
    rows = sorted(gtopics.items()) + ([("ALL", {"grades": stats["grading_overall"]})]
                                      if stats["grading_overall"] else [])
    for k, v in rows:
        g = v["grades"]
        sm = g["seeds"].get("seed_mean_pct")
        print(f"  {k[:32]:32s} {g['n']:5d} {g['mean_pct']:5.0f} {g['median_pct']:6.0f} {g['full_marks_pct']:4.0f}%"
              f" {g['zero_pct']:4.0f}% {g['at_least_80_pct']:4.0f}% {len(g['questions']):3d}"
              f" {('%.0f' % sm) if sm is not None else '-':>9s}")
    if stats["grading_overall"]:
        h = stats["grading_overall"]["histogram_pct"]
        top = max(h.values()) or 1
        print("\n  all grading examples, histogram:")
        for b in BINS:
            print(f"    {b:>6s}% {h[b]:5d} {'#' * round(40 * h[b] / top)}")
        lv = stats["grading_overall"]["levels"]
        tot = sum(lv.values()) or 1
        print("  criterion levels: " + ", ".join(f"{k} {100 * n / tot:.0f}%" for k, n in lv.items()))
    print("\nFLAGS" if flags else "\nno flags")
    for f in flags:
        print(f"  - {f}")
    print(f"\nwrote {out}")


if __name__ == "__main__":
    main()
