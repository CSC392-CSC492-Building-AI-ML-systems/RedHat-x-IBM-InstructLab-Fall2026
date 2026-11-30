/**
 * A small YAML reader for rubric files like data/rubrics/*.yaml: block mappings and sequences,
 * literal (|) and folded (>) block scalars with chomping, single- and double-quoted strings,
 * plain scalars (also over several lines), simple flow collections ([a, b] / {k: v}), comments.
 * Not supported: anchors, aliases, tags, complex keys, multiple documents.
 * scripts/test-trained.mjs compares it with PyYAML on real rubric files.
 */

export class YamlError extends Error {}

interface Line { idx: number; ind: number; text: string }

const isSeqLine = (c: string) => c === '-' || c.startsWith('- ') || c.startsWith('-\t')
const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s'"#[\]{},&*!|>%@`][^\n]*?)\s*:(?:\s+(.*)|)$/

function indentOf(s: string) {
  let n = 0
  while (n < s.length && s[n] === ' ') n++
  return n
}

/** Text before a comment (" #" or a leading "#") in an unquoted value. */
function stripComment(s: string) {
  if (s.startsWith('#')) return ''
  const i = s.search(/\s#/)
  return (i < 0 ? s : s.slice(0, i)).trimEnd()
}

function unquoteKey(k: string) {
  k = k.trim()
  if (k.startsWith('"')) return unescapeDouble(k.slice(1, -1))
  if (k.startsWith("'")) return k.slice(1, -1).replace(/''/g, "'")
  return k
}

function unescapeDouble(s: string) {
  const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', b: '\b', f: '\f', e: '\x1b', ' ': ' ', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029', a: '\x07', v: '\v' }
  return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e: string) => {
    if (e.length > 1) return String.fromCodePoint(parseInt(e.slice(1), 16))
    if (e in map) return map[e]
    throw new YamlError(`unknown escape \\${e}`)
  })
}

function plainValue(s: string): unknown {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null
  if (/^(true|True|TRUE)$/.test(s)) return true
  if (/^(false|False|FALSE)$/.test(s)) return false
  if (/^[-+]?\d+$/.test(s)) return parseInt(s, 10)
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s)) return parseFloat(s)
  return s
}

class Parser {
  lines: string[]
  i = 0
  constructor(text: string) {
    this.lines = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '').split('\n')
    if (this.lines.some(l => /^\t/.test(l))) throw new YamlError('tabs are not allowed for indentation')
  }

  /** The next line with content, skipping blank lines, comments and a leading "---". */
  peek(): Line | null {
    for (let k = this.i; k < this.lines.length; k++) {
      const raw = this.lines[k]
      const t = raw.trim()
      if (!t || t.startsWith('#') || t === '---') continue
      if (t === '...') return null
      const ind = indentOf(raw)
      return { idx: k, ind, text: raw.slice(ind) }
    }
    return null
  }

  document(): unknown {
    const p = this.peek()
    if (!p) return null
    const v = this.node(p.ind, -1)
    const rest = this.peek()
    if (rest) throw new YamlError(`unexpected content on line ${rest.idx + 1}`)
    return v
  }

  node(_ind: number, parent: number): unknown {
    const p = this.peek()
    if (!p) return null
    if (isSeqLine(p.text)) return this.seq(p.ind)
    if (KEY_RE.test(p.text) && !/^[|>]/.test(p.text)) return this.map(p.ind)
    this.i = p.idx + 1
    return this.inline(p.text, parent)
  }

  map(ind: number): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (let p = this.peek(); p && p.ind === ind && !isSeqLine(p.text); p = this.peek()) {
      const m = p.text.match(KEY_RE)
      if (!m) throw new YamlError(`expected "key: value" on line ${p.idx + 1}`)
      const key = unquoteKey(m[1])
      const rest = m[2] ?? ''
      this.i = p.idx + 1
      let value: unknown
      if (!stripComment(rest)) {
        const n = this.peek()
        if (n && n.ind > ind) value = this.node(n.ind, ind)
        else if (n && n.ind === ind && isSeqLine(n.text)) value = this.seq(ind)
        else value = null
      } else {
        value = this.inline(rest, ind)
      }
      out[key] = value
      const n = this.peek()
      if (n && n.ind > ind) throw new YamlError(`unexpected indentation on line ${n.idx + 1}`)
    }
    return out
  }

  seq(ind: number): unknown[] {
    const out: unknown[] = []
    for (let p = this.peek(); p && p.ind === ind && isSeqLine(p.text); p = this.peek()) {
      const after = p.text.slice(1)
      const item = after.trimStart()
      if (!stripComment(item)) {
        this.i = p.idx + 1
        const n = this.peek()
        out.push(n && n.ind > ind ? this.node(n.ind, ind) : null)
        continue
      }
      const col = ind + 1 + (after.length - item.length)
      if (isSeqLine(item) || (KEY_RE.test(item) && !/^[|>]/.test(item))) {
        // "- key: value" starts a mapping (or "- - x" a sequence) whose column is the item's.
        this.lines[p.idx] = ' '.repeat(col) + item
        out.push(isSeqLine(item) ? this.seq(col) : this.map(col))
      } else {
        this.i = p.idx + 1
        out.push(this.inline(item, ind))
      }
    }
    return out
  }

  /** A value written after "key:" or "- ". `parent` is the indentation its continuation lines must exceed. */
  inline(text: string, parent: number): unknown {
    const t = text.trimStart()
    if (t.startsWith('|') || t.startsWith('>')) return this.block(t, parent)
    if (t.startsWith('"')) return this.quoted(t, '"')
    if (t.startsWith("'")) return this.quoted(t, "'")
    if (t.startsWith('[') || t.startsWith('{')) return this.flow(t)
    let value = stripComment(t)
    let blanks = 0
    let multi = false
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i]
      const s = raw.trim()
      if (!s) { blanks++; this.i++; continue }
      if (indentOf(raw) <= parent || s.startsWith('#')) break
      value += blanks ? '\n'.repeat(blanks) : ' '
      value += stripComment(s)
      blanks = 0
      multi = true
      this.i++
    }
    return multi ? value : plainValue(value)
  }

  block(header: string, parent: number): string {
    const h = stripComment(header)
    const style = h[0]
    const chomp = h.includes('-') ? 'strip' : h.includes('+') ? 'keep' : 'clip'
    const explicit = h.match(/[1-9]/)
    const content: string[] = []
    let blockInd = explicit ? Math.max(parent, 0) + Number(explicit[0]) : -1
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i]
      if (!raw.trim()) { content.push(raw); this.i++; continue }
      const ind = indentOf(raw)
      if (blockInd < 0) {
        if (ind <= parent) break
        blockInd = ind
      }
      if (ind < blockInd) break
      content.push(raw)
      this.i++
    }
    // Trailing blank lines: kept only for "keep" chomping, and given back to the document otherwise.
    let trailing = 0
    while (content.length && !content[content.length - 1].trim()) { content.pop(); trailing++ }
    const body = content.map(l => (l.trim() ? l.slice(Math.max(blockInd, 0)) : l.length > blockInd ? l.slice(blockInd) : ''))
    let text: string
    if (style === '|') {
      text = body.join('\n')
    } else {
      text = ''
      const more = (l: string) => /^[ \t]/.test(l)
      body.forEach((line, k) => {
        if (k === 0) { text = line; return }
        const prev = body[k - 1]
        if (line === '') { text += '\n'; return }
        if (prev === '') text += line
        else if (more(line) || more(prev)) text += '\n' + line
        else text += ' ' + line
      })
    }
    if (!body.length) return chomp === 'keep' ? '\n'.repeat(trailing) : ''
    if (chomp === 'strip') return text
    if (chomp === 'keep') return text + '\n' + '\n'.repeat(trailing)
    return text + '\n'
  }

  quoted(first: string, q: '"' | "'"): string {
    let buf = first.slice(1)
    const closing = () => {
      for (let k = 0; k < buf.length; k++) {
        if (q === '"' && buf[k] === '\\') { k++; continue }
        if (buf[k] === q) {
          if (q === "'" && buf[k + 1] === "'") { k++; continue }
          return k
        }
      }
      return -1
    }
    let end = closing()
    while (end < 0) {
      if (this.i >= this.lines.length) throw new YamlError('unterminated quoted string')
      const next = this.lines[this.i++].trim()
      buf = buf.replace(/[ \t]+$/, '') + (next ? (buf.endsWith('\n') ? '' : ' ') + next : '\n')
      end = closing()
    }
    const rest = buf.slice(end + 1).trim()
    if (rest && !rest.startsWith('#')) throw new YamlError(`unexpected text after a quoted string: ${rest}`)
    const inner = buf.slice(0, end)
    return q === '"' ? unescapeDouble(inner) : inner.replace(/''/g, "'")
  }

  flow(first: string): unknown {
    let buf = first
    const balanced = () => {
      let depth = 0, inQ: string | null = null
      for (let k = 0; k < buf.length; k++) {
        const ch = buf[k]
        if (inQ) { if (ch === '\\' && inQ === '"') k++; else if (ch === inQ) inQ = null; continue }
        if (ch === '"' || ch === "'") inQ = ch
        else if (ch === '[' || ch === '{') depth++
        else if (ch === ']' || ch === '}') { depth--; if (depth === 0) return k }
      }
      return -1
    }
    let end = balanced()
    while (end < 0) {
      if (this.i >= this.lines.length) throw new YamlError('unterminated flow collection')
      buf += ' ' + this.lines[this.i++].trim()
      end = balanced()
    }
    let k = 0
    const src = buf.slice(0, end + 1)
    const ws = () => { while (k < src.length && /\s/.test(src[k])) k++ }
    const scalar = (stops: string): unknown => {
      ws()
      if (src[k] === '"' || src[k] === "'") {
        const q = src[k++]
        let s = ''
        while (k < src.length) {
          if (q === '"' && src[k] === '\\') { s += src[k] + src[k + 1]; k += 2; continue }
          if (src[k] === q) { if (q === "'" && src[k + 1] === "'") { s += "''"; k += 2; continue } k++; break }
          s += src[k++]
        }
        return q === '"' ? unescapeDouble(s) : s.replace(/''/g, "'")
      }
      let s = ''
      while (k < src.length && !stops.includes(src[k]) && !(src[k] === ':' && /\s/.test(src[k + 1] ?? ' ') && stops.includes('}'))) s += src[k++]
      return plainValue(s.trim())
    }
    const value = (): unknown => {
      ws()
      if (src[k] === '[') {
        k++
        const arr: unknown[] = []
        for (;;) {
          ws()
          if (src[k] === ']') { k++; return arr }
          arr.push(value())
          ws()
          if (src[k] === ',') k++
        }
      }
      if (src[k] === '{') {
        k++
        const obj: Record<string, unknown> = {}
        for (;;) {
          ws()
          if (src[k] === '}') { k++; return obj }
          const key = String(scalar(',}:'))
          ws()
          if (src[k] === ':') { k++; obj[key] = value() } else obj[key] = null
          ws()
          if (src[k] === ',') k++
        }
      }
      return scalar(',]}')
    }
    const out = value()
    const after = buf.slice(end + 1).trim()
    if (after && !after.startsWith('#')) throw new YamlError(`unexpected text after a flow collection: ${after}`)
    return out
  }
}

export function parseYaml(text: string): unknown {
  return new Parser(text).document()
}
