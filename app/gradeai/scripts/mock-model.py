"""A stand-in for vLLM so you can try GradeAI without Fir. It answers in the trained format
(**Grade:** line, one "- C1 Name: level (points/max). reason" line per criterion, Total line)
with made-up levels: every criterion full except the last one, which is partial.

    npm run mock-model          # terminal 1 (python3 scripts/mock-model.py 8001 local-key)
    set -a; source .env; set +a
    GRADEAI_URL=http://127.0.0.1:8080 GRADEAI_WORKER_TOKEN=$WORKER_TOKEN \
      VLLM_URL=http://127.0.0.1:8001/v1 VLLM_API_KEY=local-key MODEL_NAME=mock \
      python3 scripts/gradeai_worker.py

An answer containing the word MALFORMED gets a reply with a criterion missing, to show how
GradeAI flags replies that don't check out. Set MOCK_LOG=path to record every request.

Consistency check runs (temperature > 0, with a seed) give the same levels as the main reply, so a
normal answer passes. An answer containing UNSURE makes the check runs pick a level at random for its
first criterion, drawn from the seed and the answer, so it is flagged the same way every time.
"""
import hashlib
import json
import os
import random
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = sys.argv[2] if len(sys.argv) > 2 else ''
LOG = os.environ.get('MOCK_LOG')
CRIT_RE = re.compile(r'^- (C\d+) (.+?): ([\d.]+) pts\.$')
LEVEL_RE = re.compile(r'^  (full|partial|minimal|none) \(([\d.]+)\):')


def fmt(x):
    return f'{float(x):g}'


def grade(user, temperature=0, seed=None):
    rubric = user.split('\nStudent Answer:\n', 1)[0]
    answer = user.split('\nStudent Answer:\n', 1)[-1]
    crits = []
    for line in rubric.splitlines():
        m = CRIT_RE.match(line)
        if m:
            crits.append({'id': m.group(1), 'name': m.group(2), 'max': m.group(3), 'levels': {}})
            continue
        m = LEVEL_RE.match(line)
        if m and crits:
            crits[-1]['levels'][m.group(1)] = m.group(2)
    picks = [('full' if i < len(crits) - 1 else 'partial') for i in range(len(crits))]
    if temperature and 'UNSURE' in answer and crits:
        rng = random.Random(f"{seed}|{hashlib.sha256(answer.encode()).hexdigest()}")
        picks[0] = rng.choice(['full', 'partial', 'minimal'])
    pts = [c['levels'].get(p, '0') for c, p in zip(crits, picks)]
    total = sum(float(p) for p in pts)
    lines = [f"- {c['id']} {c['name']}: {p} ({fmt(x)}/{fmt(c['max'])}). Mock reason for {c['id']}." for c, p, x in zip(crits, picks, pts)]
    if 'MALFORMED' in answer and len(lines) > 1:
        lines.pop(1)
    out_of = sum(float(c['max']) for c in crits)
    return (f"**Grade:** {fmt(total)} / {fmt(out_of)}\n\n**Feedback:**\n" + '\n'.join(lines) +
            f"\nTotal: {' + '.join(fmt(p) for p in pts)} = {fmt(total)}.")


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _auth(self):
        return not KEY or self.headers.get('Authorization') == f'Bearer {KEY}'

    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if not self._auth():
            return self._send(401, {'error': 'key'})
        if self.path.endswith('/models'):
            return self._send(200, {'data': [{'id': 'gradeai-csc236'}]})
        self._send(404, {})

    def do_POST(self):
        if not self._auth():
            return self._send(401, {'error': 'key'})
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        msgs = body['messages']
        user = msgs[-1]['content']
        if LOG:
            with open(LOG, 'a') as f:
                f.write(json.dumps({'model': body.get('model'), 'has_schema': 'response_format' in body or 'guided_json' in body,
                                    'max_tokens': body.get('max_tokens'), 'temperature': body.get('temperature'), 'seed': body.get('seed'),
                                    'chat_template_kwargs': body.get('chat_template_kwargs'), 'messages': msgs}) + '\n')
        time.sleep(0.3)
        if 'Convert this grading rubric' in user:
            lv = lambda a, b, c: [{'label': 'full', 'points': a, 'description': 'Complete and correct.'},
                                  {'label': 'partial', 'points': b, 'description': 'One step missing.'},
                                  {'label': 'minimal', 'points': c, 'description': 'An attempt only.'},
                                  {'label': 'none', 'points': 0, 'description': 'Missing.'}]
            content = '```json\n' + json.dumps({
                'name': 'A3 Q1 — Context-free grammar', 'assignment': 'Assignment 3',
                'question': 'Give a context-free grammar for {a^n b^n : n >= 0} and prove it is correct. [10 marks]',
                'general_rules': ['Grade each criterion independently.'],
                'criteria': [{'name': 'Grammar', 'points': 4, 'levels': lv(4, 2, 1)}, {'name': 'Proof', 'points': 6, 'levels': lv(6, 3, 1)}],
            }) + '\n```'
        else:
            content = grade(user, float(body.get('temperature') or 0), body.get('seed'))
        self._send(200, {'choices': [{'message': {'role': 'assistant', 'content': content}, 'finish_reason': 'stop'}]})


ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
