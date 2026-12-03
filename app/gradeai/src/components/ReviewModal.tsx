import { useEffect, useState } from 'react'
import { personName, useApp, usePeople, usePerms } from '../context'
import type { CriterionResult, Submission } from '../lib/types'
import { confColor, fmtScore, longDate, relTime, scoreColor } from '../lib/format'
import { hasLatexMath } from '../lib/latex'
import { Bar, Button, Confirm, Label, Modal, Notice, Spinner, StatusBadge } from './ui'
import DocumentViewer from './DocumentViewer'
import LatexExtract from './LatexExtract'
import { criterionId, LEVELS, levelOf } from '../lib/trained'

type FileViewMode = 'split' | 'original' | 'text'
type ExtractFormat = 'latex' | 'raw'

export default function ReviewModal({ id, onClose }: { id: string | null; onClose: () => void }) {
  const app = useApp()
  const { submissions, rubrics, me, saveSubmission, deleteSubmission, getContent, notify, logActivity, role, regrade: queueRegrade, model } = app
  const perms = usePerms()
  const sub = submissions.find(s => s.id === id) ?? null
  const [tab, setTab] = useState<'feedback' | 'file' | 'reply'>('feedback')
  const [fileView, setFileView] = useState<FileViewMode>('split')
  const [extractFormat, setExtractFormat] = useState<ExtractFormat>('latex')
  const [splitFeedback, setSplitFeedback] = useState(false)
  const [splitPaneTab, setSplitPaneTab] = useState<'original' | 'text'>('original')
  const [draft, setDraft] = useState<Submission | null>(null)
  const [content, setContent] = useState<string | null>(null)
  const [busy, setBusy] = useState<'' | 'save' | 'regrade'>('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [regradeRubricId, setRegradeRubricId] = useState('')
  const people = usePeople(sub ? [sub.approvedBy ?? '', sub.uploadedBy, sub.gradedBy !== 'AI' ? sub.gradedBy : ''] : [])

  useEffect(() => {
    setDraft(sub ? structuredClone(sub) : null)
    setTab('feedback')
    setFileView('split')
    setExtractFormat(
      sub && (sub.fileKind === 'scan' || sub.fileKind === 'image' || /\.(tex|md)$/i.test(sub.file))
        ? 'latex'
        : 'raw',
    )
    setSplitFeedback(false)
    setSplitPaneTab('original')
    setContent(null)
    setRegradeRubricId(sub?.rubricId ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  // keep draft in sync with live changes when the user hasn't edited
  useEffect(() => {
    if (sub && draft && sub.updatedAt !== draft.updatedAt && !dirty(sub, draft)) setDraft(structuredClone(sub))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub?.updatedAt])

  useEffect(() => {
    const needsText = tab === 'file' || (tab === 'feedback' && splitFeedback && splitPaneTab === 'text')
    if (needsText && content === null && id) {
      getContent(id)
        .then(txt => {
          setContent(txt)
          if (txt && hasLatexMath(txt)) setExtractFormat('latex')
        })
        .catch(() => setContent(''))
    }
  }, [tab, splitFeedback, splitPaneTab, content, id, getContent])

  if (!id || !sub || !draft) return null

  const editable = perms.canApprove && (role !== 'ta' || sub.status !== 'graded' || !sub.approvedBy || sub.approvedBy === me.id)
  const rubric = rubrics.find(r => r.id === sub.rubricId)
  const draftScore = draft.criteria.length ? draft.criteria.reduce((a, c) => a + (Number(c.earned) || 0), 0) : draft.score
  const isDirty = dirty(sub, draft)
  const hasVisualFile = Boolean(sub.storedFile && (sub.fileKind === 'image' || sub.fileKind === 'scan' || sub.fileKind === 'pdf'))
  const isSplit = hasVisualFile && ((tab === 'feedback' && splitFeedback) || (tab === 'file' && fileView === 'split'))
  const modalWidth = isSplit ? 1180 : hasVisualFile && tab === 'file' ? 920 : 760

  /** The rubric criterion a result belongs to (by name, then by position), for choosing a level. */
  const rubricCrit = (c: CriterionResult, i: number) => rubric?.criteria.find(rc => rc.name === c.name) ?? rubric?.criteria[i]

  function setCrit(i: number, p: Partial<CriterionResult>) {
    setDraft(d => d && ({ ...d, criteria: d.criteria.map((c, j) => (j === i ? { ...c, ...p } : c)) }))
  }

  async function save(approve: boolean) {
    if (!draft || !sub) return
    setBusy('save')
    try {
      const score = draft.criteria.length ? Math.round(draftScore! * 10) / 10 : draft.score
      const overridden = sub.aiScore !== null && score !== sub.aiScore
      const next: Submission = {
        ...draft,
        score,
        overridden: overridden || draft.overridden,
        gradedBy: overridden ? me.id : draft.gradedBy,
        status: approve ? 'graded' : draft.status,
        flagReason: approve ? '' : draft.flagReason,
        approvedBy: approve ? me.id : draft.approvedBy,
        approvedAt: approve ? Date.now() : draft.approvedAt,
      }
      await saveSubmission(next)
      if (overridden && score !== sub.score) {
        await logActivity('grade', 'Score overridden', `${sub.student} — ${sub.assignment}: ${fmtScore(sub.score)} → ${fmtScore(score)}/${sub.total}.`)
      }
      notify(approve ? `Grade approved for ${sub.student}.` : 'Changes saved.')
      if (approve) onClose()
    } catch { /* toast shown */ } finally {
      setBusy('')
    }
  }

  async function regrade() {
    if (!sub) return
    setBusy('regrade')
    try {
      const switching = !!regradeRubricId && regradeRubricId !== sub.rubricId
      await queueRegrade(sub.id, switching ? regradeRubricId : undefined)
      const withRubric = switching ? ` with ${rubrics.find(r => r.id === regradeRubricId)?.name ?? 'the new rubric'}` : ''
      notify(model.online ? `${sub.student} is back in the queue — the model will regrade it${withRubric} now.` : `${sub.student} is queued. It will be regraded${withRubric} when the Fir model comes online.`)
      onClose()
    } catch { /* toast shown */ } finally {
      setBusy('')
    }
  }

  const input = 'w-full px-3 py-2 text-sm rounded outline-none'
  const inputStyle = { background: 'var(--muted)', color: 'var(--foreground)', border: '1px solid var(--border)' }

  function renderFormatToggle() {
    if (!content) return null
    return (
      <div className="flex items-center gap-1" role="group" aria-label="Extract display format">
        {([
          ['latex', 'LaTeX'],
          ['raw', 'Raw'],
        ] as const).map(([fmt, label]) => (
          <button
            key={fmt}
            type="button"
            aria-pressed={extractFormat === fmt}
            onClick={() => setExtractFormat(fmt)}
            className="px-2 py-0.5 text-[10px] rounded transition-opacity hover:opacity-85"
            style={
              extractFormat === fmt
                ? { background: 'var(--primary)', color: 'var(--primary-foreground)' }
                : { background: 'var(--secondary)', color: 'var(--muted-foreground)', border: '1px solid var(--border)' }
            }
          >
            {label}
          </button>
        ))}
      </div>
    )
  }

  function renderTextPane(maxHeightClass = 'max-h-[520px]', showHeader = true) {
    if (content === null) {
      return <div className="flex items-center gap-2 text-xs py-6" style={{ color: 'var(--muted-foreground)' }}><Spinner size={12} /> Loading…</div>
    }
    if (content) {
      return (
        <div className="flex flex-col gap-2 min-w-0">
          {showHeader && (
            <div className="flex items-center justify-between gap-2">
              <Label>{sub!.fileKind === 'pdf' ? 'Extracted text' : sub!.fileKind === 'text' ? 'Submission text' : 'OCR transcription'}</Label>
              {renderFormatToggle()}
            </div>
          )}
          {extractFormat === 'latex' ? (
            <LatexExtract content={content} className={maxHeightClass} />
          ) : (
            <pre className={`submission text-[11px] leading-relaxed whitespace-pre-wrap break-words rounded p-4 ${maxHeightClass} overflow-auto`} style={{ background: 'var(--secondary)', color: 'var(--foreground)', border: '1px solid var(--border)' }}>
              {content}
            </pre>
          )}
        </div>
      )
    }
    return (
      <div className="rounded p-4 text-xs leading-relaxed" style={{ background: 'var(--secondary)', color: 'var(--muted-foreground)', border: '1px solid var(--border)' }}>
        {sub!.queueState === 'ocr'
          ? 'GradeAI is still reading this scan.'
          : hasVisualFile
            ? 'No readable text was extracted from this file.'
            : 'No readable text was found in this file. Download the original to look at it.'}
      </div>
    )
  }

  function renderDocumentPane(maxHeight = 520) {
    return (
      <DocumentViewer
        submissionId={sub!.id}
        fileName={sub!.file}
        fileKind={sub!.fileKind}
        storedFile={sub!.storedFile}
        queueState={sub!.queueState}
        maxHeight={maxHeight}
      />
    )
  }

  const check = sub.consistency
  /** The check runs' grades for criterion i, e.g. "partial 2 · partial 2 · full 3". */
  function checkLine(i: number) {
    if (!check?.runs.length) return null
    const rc = rubric?.criteria[i]
    const id = criterionId(rc ?? { name: '', points: 0, description: '', levels: [] }, i)
    const disagree = check.disagreeing.includes(id)
    const unchecked = check.unchecked.includes(id)
    return (
      <div className="mono text-[10px] mb-2" style={{ color: disagree ? '#b45309' : 'var(--muted-foreground)' }}>
        Check runs: {check.runs.map(r => (r[i] ? `${r[i]!.level} ${fmtScore(r[i]!.points)}` : '—')).join(' · ')}
        {disagree ? ' — runs disagree' : unchecked ? ' — too few readable runs to check' : ''}
      </div>
    )
  }

  const feedbackForm = (
    <div className="flex flex-col gap-3">
      {draft.criteria.length === 0 && <div className="text-xs" style={{ color: 'var(--muted-foreground)' }}>This file hasn't been graded yet.</div>}
      {draft.criteria.map((c, i) => (
        <div key={i} className="rounded p-3" style={{ background: 'var(--secondary)' }}>
          <div className="flex items-center justify-between mb-2 gap-3">
            <span className="text-xs" style={{ color: 'var(--foreground)' }}>
              {c.name}{c.level ? <span className="mono text-[10px] ml-2" style={{ color: 'var(--muted-foreground)' }}>{c.level}</span> : null}
            </span>
            {editable ? (
              <span className="flex items-center gap-2 mono text-xs">
                {(() => {
                  const rc = rubricCrit(c, i)
                  if (!rc || !LEVELS.every(n => levelOf(rc, n))) return null
                  const current = (LEVELS as readonly string[]).includes(c.level ?? '') && levelOf(rc, c.level as (typeof LEVELS)[number])?.points === c.earned ? c.level! : ''
                  return (
                    <>
                      <label className="sr-only" htmlFor={`lvl-${i}`}>{c.name} level</label>
                      <select
                        id={`lvl-${i}`}
                        value={current}
                        onChange={e => { const l = levelOf(rc, e.target.value as (typeof LEVELS)[number]); if (l) setCrit(i, { level: e.target.value, earned: l.points }) }}
                        className="px-1.5 py-1 rounded outline-none"
                        style={inputStyle}
                      >
                        {!current && <option value="">{c.level === 'Not assessed' ? 'Not assessed' : 'custom'}</option>}
                        {LEVELS.map(n => <option key={n} value={n}>{n} ({levelOf(rc, n)!.points})</option>)}
                      </select>
                    </>
                  )
                })()}
                <label className="sr-only" htmlFor={`crit-${i}`}>{c.name} points</label>
                <input
                  id={`crit-${i}`}
                  type="number"
                  min={0}
                  max={c.max}
                  step={0.5}
                  value={c.earned}
                  onChange={e => {
                    const earned = Math.max(0, Math.min(c.max, Number(e.target.value)))
                    const rc = rubricCrit(c, i)
                    const match = rc && LEVELS.find(n => levelOf(rc, n)?.points === earned)
                    setCrit(i, { earned, level: match ?? 'custom' })
                  }}
                  className="w-14 px-2 py-1 rounded text-right outline-none"
                  style={inputStyle}
                />
                <span style={{ color: 'var(--muted-foreground)' }}>/{c.max}</span>
              </span>
            ) : (
              <span className="mono text-xs" style={{ color: c.earned === c.max ? '#22c55e' : 'var(--foreground)' }}>{fmtScore(c.earned)}/{c.max}</span>
            )}
          </div>
          {checkLine(i)}
          {editable ? (
            <textarea
              aria-label={`${c.name} feedback`}
              value={c.note}
              rows={2}
              onChange={e => setCrit(i, { note: e.target.value })}
              className="w-full text-xs leading-relaxed rounded px-2 py-1.5 outline-none resize-y"
              style={inputStyle}
            />
          ) : (
            <p className="text-xs leading-relaxed" style={{ color: 'var(--muted-foreground)' }}>{c.note}</p>
          )}
        </div>
      ))}
      {(draft.summary || editable) && draft.criteria.length > 0 && (
        <div>
          <Label className="mb-1">Overall feedback</Label>
          {editable ? (
            <textarea aria-label="Overall feedback" value={draft.summary} rows={3} onChange={e => setDraft({ ...draft, summary: e.target.value })} className="w-full text-xs leading-relaxed rounded px-3 py-2 outline-none resize-y" style={inputStyle} />
          ) : (
            <p className="text-xs leading-relaxed" style={{ color: 'var(--foreground)' }}>{draft.summary}</p>
          )}
        </div>
      )}
      {editable && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-2">
          <div>
            <label htmlFor="rv-name" className="mono text-[10px] uppercase tracking-widest block mb-1" style={{ color: 'var(--muted-foreground)' }}>Student</label>
            <input id="rv-name" type="text" value={draft.student} onChange={e => setDraft({ ...draft, student: e.target.value })} className={input} style={inputStyle} />
          </div>
          <div>
            <label htmlFor="rv-id" className="mono text-[10px] uppercase tracking-widest block mb-1" style={{ color: 'var(--muted-foreground)' }}>Student ID</label>
            <input id="rv-id" type="text" value={draft.studentId} onChange={e => setDraft({ ...draft, studentId: e.target.value })} className={input} style={inputStyle} />
          </div>
          <div>
            <label htmlFor="rv-email" className="mono text-[10px] uppercase tracking-widest block mb-1" style={{ color: 'var(--muted-foreground)' }}>Email</label>
            <input id="rv-email" type="text" value={draft.email} onChange={e => setDraft({ ...draft, email: e.target.value })} className={input} style={inputStyle} />
          </div>
        </div>
      )}
    </div>
  )

  return (
    <>
      <Modal
        open
        onClose={onClose}
        width={modalWidth}
        title={<span className="flex items-center gap-3">{sub.student} <StatusBadge status={sub.status} /></span>}
        sub={`${sub.file} · ${sub.assignment} · ${sub.rubricName}`}
        footer={
          <>
            {perms.canEditRubrics && <Button kind="danger" size="sm" className="mr-auto" onClick={() => setConfirmDelete(true)}>Delete</Button>}
            {sub.storedFile && (
              <a href={`/api/files/${encodeURIComponent(sub.id)}`} download={sub.file} className="px-3 py-1.5 text-xs rounded inline-flex items-center hover:opacity-80" style={{ background: 'var(--secondary)', color: 'var(--foreground)', border: '1px solid var(--border)' }}>
                Download original
              </a>
            )}
            {editable && rubrics.length > 0 && !(sub.status === 'pending' && sub.queueState === 'grading') && (
              <>
                <label className="sr-only" htmlFor="rv-regrade-rubric">Rubric to grade with</label>
                <select
                  id="rv-regrade-rubric"
                  value={regradeRubricId}
                  onChange={e => setRegradeRubricId(e.target.value)}
                  title="Rubric to grade with"
                  className="text-xs rounded px-2 py-1.5 outline-none max-w-[14rem]"
                  style={inputStyle}
                >
                  {!rubric && <option value="">Choose a rubric…</option>}
                  {rubrics.map(r => <option key={r.id} value={r.id}>{r.name} ({r.totalPoints} pts)</option>)}
                </select>
                <Button kind="secondary" size="sm" onClick={regrade} disabled={!!busy || !regradeRubricId}>
                  {busy === 'regrade' ? <><Spinner size={12} /> Queuing…</>
                    : regradeRubricId && regradeRubricId !== sub.rubricId ? 'Regrade with this rubric'
                    : sub.status === 'pending' ? 'Queue again' : 'Regrade'}
                </Button>
              </>
            )}
            {editable && isDirty && <Button kind="secondary" size="sm" onClick={() => save(false)} disabled={!!busy}>Save changes</Button>}
            {editable && sub.status !== 'graded' && draft.criteria.length > 0 && (
              <Button size="sm" onClick={() => save(true)} disabled={!!busy}>{isDirty ? 'Save & approve' : 'Approve Grade'}</Button>
            )}
            {!editable && <Button kind="secondary" size="sm" onClick={onClose}>Close</Button>}
          </>
        }
      >
        {sub.flagReason && <Notice className="mb-4">⚠ {sub.flagReason}</Notice>}
        {sub.error && sub.status === 'pending' && <Notice kind="error" className="mb-4">{sub.error}</Notice>}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
          <div className="rounded p-3" style={{ background: 'var(--secondary)' }}>
            <Label className="mb-1">Score</Label>
            <div className="text-2xl" style={{ color: draftScore !== null ? scoreColor(draftScore, sub.total) : 'var(--muted-foreground)' }}>
              {fmtScore(draftScore)}<span className="text-sm" style={{ color: 'var(--muted-foreground)' }}>/{sub.total}</span>
            </div>
            {sub.overridden && sub.aiScore !== null && <div className="mono text-[10px] mt-1" style={{ color: 'var(--muted-foreground)' }}>AI gave {fmtScore(sub.aiScore)}</div>}
          </div>
          <div className="rounded p-3" style={{ background: 'var(--secondary)' }}>
            <Label className="mb-2">Model reply</Label>
            {sub.modelReply === undefined ? <span className="mono text-xs" style={{ color: 'var(--muted-foreground)' }}>—</span>
              : sub.formatIssues?.length ? <span className="mono text-xs" style={{ color: '#f59e0b' }}>⚠ {sub.formatIssues.length} problem{sub.formatIssues.length === 1 ? '' : 's'}</span>
              : <span className="mono text-xs" style={{ color: '#22c55e' }}>✓ Checks out</span>}
            {check?.requested ? (
              <div className="mt-2">
                <div className="mono text-[10px] mb-1" style={{ color: 'var(--muted-foreground)' }}>
                  Check runs: {check.readable}/{check.requested} read · T={check.temperature} · {check.rule}
                </div>
                {sub.confidence !== null ? (
                  <div className="flex items-center gap-3" title="Share of criteria on which the check runs agreed">
                    <Bar value={sub.confidence} color={confColor(sub.confidence)} height={6} />
                    <span className="mono text-sm" style={{ color: confColor(sub.confidence) }}>{sub.confidence}%</span>
                  </div>
                ) : <span className="mono text-xs" style={{ color: '#f59e0b' }}>Not checked</span>}
              </div>
            ) : null}
          </div>
          <div className="rounded p-3" style={{ background: 'var(--secondary)' }}>
            <Label className="mb-1">History</Label>
            <div className="mono text-[10px] leading-relaxed" style={{ color: 'var(--muted-foreground)' }}>
              {sub.gradedAt ? `Graded ${relTime(sub.gradedAt)}` : `Uploaded ${longDate(sub.submittedAt)}`}
              {sub.approvedBy && <><br />Approved by {sub.approvedBy === me.id ? 'you' : personName(people, sub.approvedBy)}</>}
              {sub.overridden && sub.gradedBy !== 'AI' && <><br />Overridden by {sub.gradedBy === me.id ? 'you' : personName(people, sub.gradedBy)}</>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mb-4 border-b" style={{ borderColor: 'var(--border)' }}>
          <div className="flex gap-1" role="tablist">
            {(sub.modelReply ? (['feedback', 'file', 'reply'] as const) : (['feedback', 'file'] as const)).map(t => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                onClick={() => setTab(t)}
                className="pb-2 px-3 text-xs"
                style={{ color: tab === t ? 'var(--primary)' : 'var(--muted-foreground)', borderBottom: tab === t ? '2px solid var(--primary)' : '2px solid transparent', marginBottom: -1 }}
              >
                {t === 'feedback' ? 'Feedback' : t === 'file' ? 'Submission' : 'Model reply'}
              </button>
            ))}
          </div>

          {hasVisualFile && tab === 'feedback' && (
            <button
              type="button"
              aria-pressed={splitFeedback}
              onClick={() => setSplitFeedback(s => !s)}
              className="mb-1.5 px-2.5 py-1 text-[11px] rounded transition-opacity hover:opacity-85"
              style={
                splitFeedback
                  ? { background: 'var(--primary)', color: 'var(--primary-foreground)', border: '1px solid var(--primary)' }
                  : { background: 'var(--secondary)', color: 'var(--foreground)', border: '1px solid var(--border)' }
              }
            >
              {splitFeedback ? 'Hide document' : 'Compare with document'}
            </button>
          )}

          {hasVisualFile && tab === 'file' && (
            <div className="flex items-center gap-1 mb-1.5" role="group" aria-label="Submission view mode">
              {([
                ['split', 'Side-by-side'],
                ['original', 'Original'],
                ['text', 'OCR / Text'],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={fileView === mode}
                  onClick={() => setFileView(mode)}
                  className="px-2.5 py-1 text-[11px] rounded transition-opacity hover:opacity-85"
                  style={
                    fileView === mode
                      ? { background: 'var(--primary)', color: 'var(--primary-foreground)', border: '1px solid var(--primary)' }
                      : { background: 'var(--secondary)', color: 'var(--muted-foreground)', border: '1px solid var(--border)' }
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {tab === 'feedback' ? (
          splitFeedback && hasVisualFile ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
              <div className="lg:sticky lg:top-0 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <Label>Source document</Label>
                  <div className="flex items-center gap-1">
                    {splitPaneTab === 'text' && renderFormatToggle()}
                    {(['original', 'text'] as const).map(m => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={splitPaneTab === m}
                        onClick={() => setSplitPaneTab(m)}
                        className="px-2 py-0.5 text-[10px] rounded"
                        style={
                          splitPaneTab === m
                            ? { background: 'var(--primary)', color: 'var(--primary-foreground)' }
                            : { background: 'var(--secondary)', color: 'var(--muted-foreground)', border: '1px solid var(--border)' }
                        }
                      >
                        {m === 'original' ? 'Original' : 'OCR text'}
                      </button>
                    ))}
                  </div>
                </div>
                {splitPaneTab === 'original' ? renderDocumentPane(540) : renderTextPane('max-h-[540px]', false)}
              </div>
              <div>{feedbackForm}</div>
            </div>
          ) : (
            feedbackForm
          )
        ) : tab === 'reply' ? (
          <div>
            {sub.formatIssues && sub.formatIssues.length > 0 && <Notice className="mb-3">The reply didn't fully match the trained format: {sub.formatIssues.join('; ')}.</Notice>}
            <pre className="mono text-[11px] leading-relaxed whitespace-pre-wrap break-words rounded p-4 max-h-[420px] overflow-auto" style={{ background: 'var(--secondary)', color: 'var(--foreground)' }}>{sub.modelReply}</pre>
            <div className="mono text-[10px] mt-2" style={{ color: 'var(--muted-foreground)' }}>Exactly what {sub.model ?? 'the model'} wrote. GradeAI takes each criterion's points from its level in the rubric.</div>
          </div>
        ) : hasVisualFile ? (
          fileView === 'split' ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
              <div className="flex flex-col gap-2 min-w-0">
                <Label>Original document</Label>
                {renderDocumentPane(520)}
              </div>
              <div className="flex flex-col gap-2 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <Label>{sub.fileKind === 'pdf' ? 'Extracted text' : 'OCR transcription'}</Label>
                  {renderFormatToggle()}
                </div>
                {renderTextPane('max-h-[568px]', false)}
              </div>
            </div>
          ) : fileView === 'original' ? (
            renderDocumentPane(560)
          ) : (
            renderTextPane('max-h-[520px]')
          )
        ) : (
          <div className="flex flex-col gap-3">
            {sub.fileKind !== 'text' && !sub.storedFile && (
              <Notice kind="info">The original {sub.fileKind} file is not stored in GradeAI.</Notice>
            )}
            {renderTextPane('max-h-[420px]')}
          </div>
        )}
      </Modal>
      <Confirm
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        danger
        title="Delete this submission?"
        body={`${sub.student}'s ${sub.file} and its grade will be removed for everyone. This can't be undone.`}
        confirmLabel="Delete submission"
        onConfirm={async () => { await deleteSubmission(sub.id).catch(() => undefined); notify('Submission deleted.'); onClose() }}
      />
    </>
  )
}

function dirty(a: Submission, b: Submission) {
  return a.student !== b.student || a.studentId !== b.studentId || a.email !== b.email || a.summary !== b.summary ||
    JSON.stringify(a.criteria.map(c => [c.earned, c.note, c.level])) !== JSON.stringify(b.criteria.map(c => [c.earned, c.note, c.level]))
}
