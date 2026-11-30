#!/usr/bin/env python3
"""Check that GradeAI asks the model and reads its replies exactly like the training repository.

    npm run test:trained -- /path/to/RedHat-x-IBM-InstructLab-Fall2026

For every data/rubrics/*.yaml it compares, byte for byte:
  * GradeAI's YAML reader with PyYAML (skipped if PyYAML is not installed),
  * GradeAI's rendering of question + rubric with eval/prompt.py's copy of tools/rubrics.py,
and for a set of generated replies, GradeAI's reply parser with eval/parse.py (status, levels,
points, issues). Exit code 1 on any difference.
"""
import importlib.util
import json
import os
import random
import subprocess
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, '..', 'dist-server', 'trained-cli.mjs')


def load_eval(repo):
    """eval/prompt.py's rendering functions and eval/parse.py, without importing eval.dataset."""
    src = open(os.path.join(repo, 'eval', 'prompt.py'), encoding='utf-8').read()
    start = src.index('# ---------------------------------------------------------------- copied from tools/rubrics.py')
    end = src.index('# ---------------------------------------------------------------- evaluation prompt')
    render = types.ModuleType('render')
    exec('import re\nimport textwrap\n' + src[start:end], render.__dict__)
    spec = importlib.util.spec_from_file_location('repo_eval_parse', os.path.join(repo, 'eval', 'parse.py'))
    parse = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = parse
    spec.loader.exec_module(parse)
    return render, parse


class Cli:
    def __init__(self):
        self.p = subprocess.Popen(['node', CLI], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8')

    def __call__(self, **req):
        self.p.stdin.write(json.dumps(req) + '\n')
        self.p.stdin.flush()
        return json.loads(self.p.stdout.readline())


def replies_for(r, rng):
    """Replies in the trained format, plus broken ones, for one rubric."""
    crits = r['criteria']
    levels = ['full', 'partial', 'minimal', 'none']

    def line(c, lv, pts=None, mx=None):
        pts = c['levels'][lv]['points'] if pts is None else pts
        return f"- {c['id']} {c['criterion']}: {lv} ({pts:g}/{(c['max'] if mx is None else mx):g}). Reason for {c['id']}."

    def reply(picks, grade=None, total=None, lines=None, extra=''):
        pts = [c['levels'][lv]['points'] for c, lv in zip(crits, picks)]
        s = sum(pts)
        g = s if grade is None else grade
        body = lines if lines is not None else [line(c, lv) for c, lv in zip(crits, picks)]
        t = f"Total: {' + '.join(f'{p:g}' for p in pts)} = {s if total is None else total:g}."
        return f"**Grade:** {g:g} / {sum(c['max'] for c in crits):g}\n\n**Feedback:**\n" + '\n'.join(body) + f"\n{t}{extra}"

    out = []
    for _ in range(4):
        out.append(reply([rng.choice(levels) for _ in crits]))
    full = ['full'] * len(crits)
    out.append(reply(full))
    out.append('<think>\nhmm\n</think>\n\n' + reply(full))
    out.append(reply(full, grade=0))                                       # Grade disagrees
    out.append(reply(full, total=1))                                       # Total disagrees
    out.append(reply(full, lines=[line(c, 'full') for c in crits[:-1]]))   # a criterion missing
    out.append(reply(full, lines=[line(c, 'full') for c in crits] + [line(crits[0], 'none')]))  # duplicate
    out.append(reply(full, lines=[line(crits[0], 'full', pts=crits[0]['max'] - 0.5)] + [line(c, 'full') for c in crits[1:]]))
    out.append(reply(full, lines=[line(crits[0], 'excellent', pts=crits[0]['max'])] + [line(c, 'full') for c in crits[1:]]))
    out.append(reply(full, lines=[f"- {crits[0]['id']} {crits[0]['criterion']}: full, 3 points"] + [line(c, 'full') for c in crits[1:]]))
    out.append(reply(full, lines=[line(c, 'full') for c in crits] + ['- C9 Extra: full (1/1). x']))
    out.append(reply(full, extra='\nThe answer is fine.\n  continued reason'))
    out.append('I cannot grade this.')
    out.append('')
    return out


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', '..')
    render, parse = load_eval(repo)
    try:
        import yaml
    except ImportError:
        yaml = None
        print('PyYAML not installed: the YAML reader is checked only through the rendered prompts.')
    cli = Cli()
    rng = random.Random(236)
    folder = os.path.join(repo, 'data', 'rubrics')
    files = sorted(f for f in os.listdir(folder) if f.endswith('.yaml'))
    fails = 0
    replies_checked = 0
    for name in files:
        text = open(os.path.join(folder, name), encoding='utf-8').read()
        mine = cli(op='yaml', text=text)
        if 'error' in mine:
            print(f'FAIL {name}: GradeAI could not read it: {mine["error"]}'); fails += 1; continue
        source = mine['value']
        if yaml is not None:
            ref = yaml.safe_load(text)
            if json.dumps(ref, sort_keys=True) != json.dumps(source, sort_keys=True):
                print(f'FAIL {name}: YAML differs from PyYAML'); fails += 1
                source = ref
        expected = render.render_context(source)
        got = cli(op='render', source=source)
        if 'error' in got or got['context'] != expected:
            print(f'FAIL {name}: rendered prompt differs from eval/prompt.py')
            if 'error' not in got:
                for k, (a, b) in enumerate(zip(expected.splitlines(), got['context'].splitlines())):
                    if a != b:
                        print(f'   line {k + 1}\n   repo:    {a!r}\n   gradeai: {b!r}'); break
            fails += 1
        elif got['problems']:
            print(f'FAIL {name}: GradeAI reports format problems: {got["problems"]}'); fails += 1
        if not got.get('user', '').startswith(expected + '\n\nStudent Answer:\n'):
            print(f'FAIL {name}: the Student Answer layout differs'); fails += 1
        for reply in replies_for(source, rng):
            ref = parse.parse_text(reply, source['criteria'])
            res = cli(op='parse', source=source, reply=reply)
            want = {'status': ref.case_status, 'total': ref.total,
                    'criteria': [(c.criterion_id, c.status, c.level, c.score) for c in ref.criteria],
                    'issues': len(ref.issues)}
            have = {'status': res['status'], 'total': res['total'] if res['status'] == 'ok' else None,
                    'criteria': [(c['id'], c['status'], c['level'], c['points']) for c in res['criteria']],
                    'issues': len(res['issues'])}
            if json.loads(json.dumps(want)) != json.loads(json.dumps(have)):
                print(f'FAIL {name}: reply parsed differently\n   reply: {reply[:160]!r}\n   repo:    {want}\n   gradeai: {have}')
                fails += 1
            replies_checked += 1
    print(f'{len(files)} rubrics, {replies_checked} replies checked: {"all match" if not fails else f"{fails} differences"}.')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
