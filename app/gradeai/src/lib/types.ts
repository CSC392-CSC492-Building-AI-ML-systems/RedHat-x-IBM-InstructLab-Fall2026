import type { Consistency, FlagRule } from './consistency'

export type Role = 'professor' | 'ta' | 'admin'
export type View = 'dashboard' | 'grade' | 'rubrics' | 'submissions' | 'crowdmark' | 'settings'

export interface Level {
  label: string
  points: number
  description: string
}

export interface Criterion {
  /** C1, C2, … as in the training rubrics. Defaults to the criterion's position. */
  id?: string
  name: string
  points: number
  description: string
  levels: Level[]
}

export interface Rubric {
  id: string
  name: string
  assignment: string
  version: string
  createdBy: string
  updatedAt: number
  totalPoints: number
  criteria: Criterion[]
  /** The question students answer. The model sees it above the rubric, as in training. */
  question?: string
  /** Numbered "General rules" under the rubric, as in data/rubrics/*.yaml. */
  generalRules?: string[]
  /** Notes for TAs. Not sent to the model: the training prompts have no place for them. */
  instructions?: string
}

export type SubmissionStatus = 'graded' | 'review' | 'pending' | 'error'

export interface CriterionResult {
  name: string
  earned: number
  max: number
  level?: string
  note: string
}

export interface Submission {
  id: string
  student: string
  studentId: string
  email: string
  assignment: string
  rubricId: string
  rubricName: string
  file: string
  fileSize: number
  fileKind: 'text' | 'pdf' | 'scan' | 'image'
  content: string
  score: number | null
  total: number
  aiScore: number | null
  status: SubmissionStatus
  gradedBy: string
  /** Share of criteria on which the consistency check runs agreed, 0–100. Null when not checked. */
  confidence: number | null
  /** The consistency check runs and which criteria they disagreed on. Absent when the check was off. */
  consistency?: Consistency | null
  criteria: CriterionResult[]
  summary: string
  flagReason: string
  similarity?: { with: string; withName: string; percent: number } | null
  submittedAt: number
  gradedAt: number | null
  updatedAt: number
  approvedBy: string | null
  approvedAt: number | null
  overridden: boolean
  error?: string
  uploadedBy: string
  /** Set by the server while the file waits for or is being graded by the model. */
  queueState?: 'ocr' | 'waiting' | 'grading' | null
  batchId?: string
  options?: { flagLow: boolean; detailed: boolean; plagiarism: boolean }
  storedFile?: string
  model?: string
  /** The model's reply exactly as received. */
  modelReply?: string
  /** Problems found in the reply's format (missing criterion, wrong points, total that doesn't add up). */
  formatIssues?: string[]
}

export interface RosterEntry {
  name: string
  email: string
  studentId: string
  utorid: string
}

export interface CourseSettings {
  code: string
  name: string
  term: string
  instructor: string
  enrollment: number
  currentAssignment: string
  threshold: number
  autoApprove: boolean
  requireSignoff: boolean
  plagiarism: boolean
  minutesPerManualGrade: number
  crowdmarkCourse: string
  institution: string
  roster: RosterEntry[]
  /** System prompt sent to the fine-tuned model with every request. */
  systemPrompt: string
  /** Submission text is cut to this many characters to fit the model's context window. */
  maxInputChars: number
  /** Consistency check: extra runs per file that decide whether a grade is flagged. 0 turns it off. */
  checkRuns: number
  /** Sampling temperature of the check runs. The reported grade is always the temperature-0 run. */
  checkTemperature: number
  /** Check run i uses seed checkSeedBase + i, so a regrade samples the same way. */
  checkSeedBase: number
  /** strict: any differing run flags a criterion; lenient: only when the most common level has at most 3 of 5 runs. */
  flagRule: FlagRule
  updatedAt: number
}

export interface ModelStatus {
  online: boolean
  lastSeen: number | null
  model: string | null
  slurmJobId: string | null
  node: string | null
  endsAt: number | null
  waiting: number
  grading: number
}

export interface Member {
  id: string
  name: string
  email: string
  role: Role
  status: 'active' | 'invited'
  lastLogin: number | null
}

export type ActivityType = 'grade' | 'rubric' | 'export' | 'flag' | 'system'

export interface Activity {
  id: string
  type: ActivityType
  title: string
  body: string
  at: number
  by: string
}

export interface ExportRecord {
  id: string
  assignment: string
  count: number
  excluded: number
  at: number
  by: string
  filename: string
}

export interface TeamDoc {
  members: Record<string, Role>
}

export interface Person {
  id: string
  name: string
  email: string | null
  avatarUrl: string | null
  color: string
}
