// bb-plugin-github-prs — types and schemas shared by server.ts and app.tsx.
import { z } from "zod";

/** Realtime channel: payload { key } (a PR state key) or {} for the list. */
export const CHANGED = "ghpr-changed";

/** GitHub reaction content values accepted by the REST reactions API. */
export const REACTIONS = ["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"] as const;
export type Reaction = (typeof REACTIONS)[number];
export const REACTION_EMOJI: Record<Reaction, string> = {
  "+1": "👍",
  "-1": "👎",
  laugh: "😄",
  confused: "😕",
  heart: "❤️",
  hooray: "🎉",
  rocket: "🚀",
  eyes: "👀",
};

export const prRefSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
});
export type PrRef = z.infer<typeof prRefSchema>;
export const prKey = (ref: PrRef) => `${ref.owner}/${ref.repo}#${ref.number}`;

// ---- risk: how carefully a PR needs reviewing ----
export const RISK_LEVELS = ["low", "med", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export const riskSchema = z.object({
  status: z.enum(["running", "done", "failed"]),
  level: z.enum(RISK_LEVELS).nullable(),
  /** Why, as short bullets. */
  reasons: z.array(z.string()).default([]),
  /** Where a reviewer should look hardest. */
  focus: z.array(z.string()).default([]),
  /** The head commit it was assessed at; a new push makes it stale. */
  headSha: z.string(),
  assessedAt: z.string().nullable(),
  threadId: z.string().nullable(),
  error: z.string().nullable().default(null),
  model: z.object({ providerId: z.string(), model: z.string(), reasoningLevel: z.string() }).nullable().default(null),
});
export type Risk = z.infer<typeof riskSchema>;
/** A risk tag the author put in the title, e.g. "[med-risk] Fix…". */
export const TITLE_RISK_RE = /^\s*\[(low|med|medium|high)[- ]risk\]\s*/i;
export function titleRisk(title: string): RiskLevel | null {
  const m = TITLE_RISK_RE.exec(title);
  if (m === null) return null;
  const v = m[1].toLowerCase();
  return v === "medium" ? "med" : (v as RiskLevel);
}

export const prSummarySchema = z.object({
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  /** author = your PR; reviewer = your review was requested. */
  role: z.enum(["author", "reviewer"]).default("author"),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  createdAt: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  reviewDecision: z.string().nullable(),
  checksState: z.string().nullable(),
  unresolvedThreads: z.number(),
  commentCount: z.number(),
  /** Your latest review on someone else's PR (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED), or null. */
  myReviewState: z.string().nullable().default(null),
  /** Your review is currently requested on it. */
  reviewRequested: z.boolean().default(false),
  /** Head commit sha. */
  headSha: z.string().default(""),
  /** The plugin's risk assessment (merged in by the list). */
  risk: riskSchema.nullable().default(null),
});
export type PrSummary = z.infer<typeof prSummarySchema>;

export const reactionGroupSchema = z.object({
  content: z.enum(REACTIONS),
  count: z.number(),
  viewerReacted: z.boolean(),
});
export type ReactionGroup = z.infer<typeof reactionGroupSchema>;

export const reviewCommentSchema = z.object({
  /** REST (database) id — used for replies and reactions. */
  id: z.number(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
  reactions: z.array(reactionGroupSchema),
});
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const reviewThreadSchema = z.object({
  /** GraphQL node id — used for resolveReviewThread and as the item key. */
  id: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  path: z.string(),
  line: z.number().nullable(),
  diffHunk: z.string(),
  comments: z.array(reviewCommentSchema),
});
export type ReviewThread = z.infer<typeof reviewThreadSchema>;

export const issueCommentSchema = z.object({
  id: z.number(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
  reactions: z.array(reactionGroupSchema),
});
export type IssueComment = z.infer<typeof issueCommentSchema>;

export const reviewSchema = z.object({
  author: z.string(),
  state: z.string(),
  body: z.string(),
  submittedAt: z.string().nullable(),
  url: z.string(),
});
export type Review = z.infer<typeof reviewSchema>;

export const prFileSchema = z.object({
  path: z.string(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  /** Unified patch for this one file; null for binary or very large files. */
  patch: z.string().nullable(),
});
export type PrFile = z.infer<typeof prFileSchema>;

export const checkSchema = z.object({
  name: z.string(),
  status: z.string(),
  url: z.string().nullable(),
});
export type Check = z.infer<typeof checkSchema>;

// ---- plugin-local state per comment thread / item ----

export const TRIAGES = ["pending", "address", "wont-fix", "done"] as const;
export type Triage = (typeof TRIAGES)[number];

/** An inline note on a proposed fix, on the patched (new) side of one file. */
export const fixNoteSchema = z.object({
  path: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  note: z.string(),
});
export type FixNote = z.infer<typeof fixNoteSchema>;

export const fixSchema = z.object({
  status: z.enum(["pending", "ready", "failed", "applied"]),
  summary: z.string(),
  patch: z.string(),
  /** Per-file inline notes explaining each change; empty on older fixes. */
  notes: z.array(fixNoteSchema).default([]),
  error: z.string().nullable(),
  threadId: z.string().nullable(),
  /** When it was applied to the PR workspace (or, without one, the checkout). */
  appliedAt: z.string().nullable(),
  /** When the workspace holding it was pushed to the PR branch. */
  pushedAt: z.string().nullable().default(null),
  /** Set when a ready fix no longer applies to the PR workspace (another applied fix changed its files): why. */
  conflict: z.string().nullable().default(null),
  /** You accepted the proposal; "Apply accepted fixes" applies every accepted one together. */
  acceptedAt: z.string().nullable().default(null),
  /**
   * Where an applied fix's change sits in git, from the workspace's files:
   * changed locally (unstaged), staged, committed (not pushed). Pushed is pushedAt.
   */
  stage: z.enum(["unstaged", "staged", "committed"]).nullable().default(null),
});
export type Fix = z.infer<typeof fixSchema>;

/** An AI read of a review comment on your PR: how much it matters and where to look. */
export const assessmentSchema = z.object({
  priority: z.enum(["critical", "high", "medium", "low"]),
  severity: z.enum(["bug", "question", "nit"]),
  /** One-line summary of what the reviewer wants. */
  title: z.string(),
  /** What's being asked, whether the reviewer is right, and what to do (markdown). */
  explanation: z.string(),
  /** agree = reviewer is right; partly; disagree = the code is fine as is. */
  verdict: z.enum(["agree", "partly", "disagree"]),
  refs: z
    .array(z.object({ path: z.string(), startLine: z.number(), endLine: z.number(), note: z.string() }))
    .default([]),
});
export type Assessment = z.infer<typeof assessmentSchema>;

export const analysisStateSchema = z.object({
  status: z.enum(["idle", "running", "done", "failed"]),
  threadId: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type AnalysisState = z.infer<typeof analysisStateSchema>;
export const emptyAnalysis = (): AnalysisState => ({ status: "idle", threadId: null, finishedAt: null, error: null });

export const itemStateSchema = z.object({
  triage: z.enum(TRIAGES),
  draft: z.string().nullable(),
  draftStatus: z.enum(["pending", "ready", "failed"]).nullable(),
  draftThreadId: z.string().nullable(),
  /** Persistent per-comment discussion thread (right pane), reused across opens. */
  discussThreadId: z.string().nullable().default(null),
  assessment: assessmentSchema.nullable().default(null),
  fix: fixSchema.nullable(),
  postedAt: z.string().nullable(),
});
export type ItemState = z.infer<typeof itemStateSchema>;

export const emptyItem = (): ItemState => ({
  triage: "pending",
  draft: null,
  draftStatus: null,
  draftThreadId: null,
  discussThreadId: null,
  assessment: null,
  fix: null,
  postedAt: null,
});

// ---- worker model: which provider/model/reasoning a worker ran on ----

export const runModelSchema = z.object({
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
});
export type RunModel = z.infer<typeof runModelSchema>;

/** The model selection workers spawn with; null = BB's default for new threads. */
export const workerModelSchema = z.object({
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  serviceTier: z.string().optional(),
});
export type WorkerModel = z.infer<typeof workerModelSchema>;

// ---- reviewer side: findings from a plugin-run review round ----

export const SEVERITIES = ["bug", "question", "nit"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Impact if the finding is real; drives sort order. */
export const PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_RANK: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** confirmed = verified against the code; plausible = could not be fully verified. */
export const CONFIDENCES = ["confirmed", "plausible"] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/** A code location relevant to a finding, on the PR head side. */
export const findingRefSchema = z.object({
  path: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  /** Why this location matters for the finding (shown inline, like a review comment). */
  note: z.string(),
});
export type FindingRef = z.infer<typeof findingRefSchema>;

export const findingSchema = z.object({
  id: z.string(),
  path: z.string(),
  /** Line on the PR head side; null = whole-PR / not line-anchored. */
  line: z.number().nullable(),
  severity: z.enum(SEVERITIES),
  priority: z.enum(PRIORITIES).default("medium"),
  confidence: z.enum(CONFIDENCES).default("confirmed"),
  /** Concrete inputs/state that make it go wrong. */
  scenario: z.string().nullable().default(null),
  /** The issue location first, then related context; empty on older findings. */
  refs: z.array(findingRefSchema).default([]),
  title: z.string(),
  /** Explanation of the finding, for you (markdown). */
  body: z.string(),
  status: z.enum(["open", "posted", "dismissed"]),
  /** The follow-up check of a finding the review couldn't confirm. */
  verification: z
    .object({ verdict: z.enum(["confirmed", "refuted", "uncertain"]), evidence: z.string(), at: z.string() })
    .nullable()
    .default(null),
  postedAt: z.string().nullable(),
  /** The proposed fix, for you and the comment (markdown); null on older findings. */
  fix: z.string().nullable().default(null),
  /**
   * Exact replacement for consecutive head-side lines, when the fix is that
   * local — posted as a GitHub suggestion the author applies in one click.
   */
  suggestion: z
    .object({ path: z.string(), startLine: z.number(), endLine: z.number(), replacement: z.string() })
    .nullable()
    .default(null),
  /** Where the comment attaches when posted; null = the best inline location among refs. */
  target: z.object({ path: z.string(), startLine: z.number(), endLine: z.number() }).nullable().default(null),
  /** The GitHub comment this finding was posted as, so it can be edited or moved. */
  posted: z
    .object({
      id: z.number(),
      kind: z.enum(["review", "issue"]),
      url: z.string(),
      path: z.string(),
      startLine: z.number(),
      endLine: z.number(),
      mode: z.enum(["inline", "file", "link"]),
      body: z.string(),
    })
    .nullable()
    .default(null),
});
export type Finding = z.infer<typeof findingSchema>;

export const reviewStateSchema = z.object({
  status: z.enum(["idle", "running", "done", "failed"]),
  round: z.number(),
  threadId: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  findings: z.array(findingSchema),
  /** Model the latest round ran on (null for rounds started before this was recorded). */
  model: runModelSchema.nullable().default(null),
  /** A worker is filling in "where to look" locations for findings that lack them. */
  locating: z.boolean().default(false),
  locateThreadId: z.string().nullable().default(null),
  /** A worker is proposing fixes for findings that lack one. */
  suggesting: z.boolean().default(false),
  /** A worker is checking the findings the review couldn't confirm. */
  verifying: z.boolean().default(false),
  verifyThreadId: z.string().nullable().default(null),
  suggestThreadId: z.string().nullable().default(null),
});
export type ReviewState = z.infer<typeof reviewStateSchema>;

export const emptyReview = (): ReviewState => ({
  status: "idle",
  round: 0,
  threadId: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  findings: [],
  model: null,
  locating: false,
  locateThreadId: null,
  suggesting: false,
  suggestThreadId: null,
  verifying: false,
  verifyThreadId: null,
});

// ---- walkthrough: ground-up guided tour of the PR ----

export const walkSectionSchema = z.object({
  path: z.string(),
  /** added = part of this PR's change (rendered as a colored diff); context = pre-existing code (rendered plain). */
  kind: z.enum(["added", "context"]),
  /** added: a unified diff hunk; context: plain source text. */
  code: z.string(),
  /** First line number of a context section in its file. */
  startLine: z.number().nullable(),
});
export type WalkSection = z.infer<typeof walkSectionSchema>;

export const walkStepSchema = z.object({
  title: z.string(),
  /** Markdown explanation of this step. */
  body: z.string(),
  /** One-sentence key idea of the slide. */
  takeaway: z.string().nullable().default(null),
  /** Optional mermaid diagram (source, no fence) drawn under the body. */
  diagram: z.string().nullable().default(null),
  sections: z.array(walkSectionSchema),
});
export type WalkStep = z.infer<typeof walkStepSchema>;

export const walkthroughSchema = z.object({
  status: z.enum(["idle", "running", "done", "failed"]),
  threadId: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  title: z.string().nullable(),
  steps: z.array(walkStepSchema),
  model: runModelSchema.nullable().default(null),
});
export type Walkthrough = z.infer<typeof walkthroughSchema>;

export const emptyWalkthrough = (): Walkthrough => ({
  status: "idle",
  threadId: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  title: null,
  steps: [],
  model: null,
});

export const checkoutSchema = z.object({
  path: z.string(),
  branch: z.string().nullable(),
  dirty: z.boolean(),
  onPrBranch: z.boolean(),
});
export type Checkout = z.infer<typeof checkoutSchema>;

/**
 * A throwaway detached worktree of the PR head, refetched before every worker
 * run so workers read the PR as it is on GitHub rather than whatever branch the
 * user's own checkout happens to be on.
 */
export const reviewWorktreeSchema = z.object({
  path: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headSha: z.string(),
  refreshedAt: z.string(),
  /** origin/<head> as last fetched. */
  upstreamSha: z.string().default(""),
  /** `git status --porcelain` lines: changes applied here and not yet pushed. */
  changes: z.array(z.string()).default([]),
  /** Local commits not on origin/<head> (a push that failed, say). */
  ahead: z.number().default(0),
  /** The PR head moved on GitHub past what the local changes sit on. */
  behind: z.boolean().default(false),
  /** Commits on origin/<base> the workspace doesn't have yet ("Update from base" merges them). */
  baseBehind: z.number().default(0),
  /** A merge (from base or the PR head) is in progress in the workspace. */
  merging: z.boolean().default(false),
  /** Paths still unmerged in that merge. */
  conflicts: z.array(z.string()).default([]),
  /** Hash of the dependency lockfiles last downloaded for (go.sum), so unchanged deps aren't refetched. */
  depsHash: z.string().default(""),
  /** Why the last dependency download failed, if it did. */
  depsError: z.string().nullable().default(null),
});
export type ReviewWorktree = z.infer<typeof reviewWorktreeSchema>;

// ---- validation of the workspace's local changes (re-review, tests) ----
export const VALIDATION_KINDS = ["review", "tests"] as const;
export type ValidationKind = (typeof VALIDATION_KINDS)[number];
export const validationCheckSchema = z.object({
  name: z.string(),
  command: z.string(),
  status: z.enum(["pass", "fail", "skipped"]),
  /** Relevant output: failures, or why it was skipped. */
  output: z.string().default(""),
});
export type ValidationCheck = z.infer<typeof validationCheckSchema>;
export const validationFindingSchema = z.object({
  path: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  severity: z.enum(["blocker", "issue", "nit"]),
  note: z.string(),
});
export type ValidationFinding = z.infer<typeof validationFindingSchema>;
export const validationRunSchema = z.object({
  kind: z.enum(VALIDATION_KINDS),
  status: z.enum(["running", "done", "failed"]),
  threadId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Fingerprint of the workspace (HEAD + local diff) the run checked; differs once the code changes. */
  fingerprint: z.string(),
  verdict: z.enum(["pass", "warn", "fail"]).nullable(),
  summary: z.string(),
  checks: z.array(validationCheckSchema).default([]),
  findings: z.array(validationFindingSchema).default([]),
  error: z.string().nullable(),
  model: runModelSchema.nullable().default(null),
});
export type ValidationRun = z.infer<typeof validationRunSchema>;
export const validationStateSchema = z.object({
  review: validationRunSchema.nullable().default(null),
  tests: validationRunSchema.nullable().default(null),
});
export type ValidationState = z.infer<typeof validationStateSchema>;

/** One run that applies every accepted fix to the workspace together, merging overlaps. */
export const integrationSchema = z.object({
  status: z.enum(["running", "done", "failed"]),
  threadId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Items in the order they were applied. */
  items: z.array(z.string()),
  results: z
    .array(z.object({ item: z.string(), status: z.enum(["applied", "merged", "partial", "skipped"]), note: z.string() }))
    .default([]),
  summary: z.string(),
  error: z.string().nullable(),
  /** Start a re-review and the build & tests once it lands. */
  validateAfter: z.boolean(),
  model: runModelSchema.nullable().default(null),
});
export type Integration = z.infer<typeof integrationSchema>;

export const prDetailSchema = z.object({
  summary: prSummarySchema,
  body: z.string(),
  author: z.string(),
  state: z.string(),
  checks: z.array(checkSchema),
  files: z.array(prFileSchema),
  threads: z.array(reviewThreadSchema),
  issueComments: z.array(issueCommentSchema),
  reviews: z.array(reviewSchema),
  items: z.record(z.string(), itemStateSchema),
  review: reviewStateSchema,
  walkthrough: walkthroughSchema,
  /** The "Analyze comments" worker for review comments on this PR. */
  analysis: analysisStateSchema.default(emptyAnalysis()),
  checkout: checkoutSchema.nullable(),
  worktree: reviewWorktreeSchema.nullable().default(null),
  fetchedAt: z.string(),
});
export type PrDetail = z.infer<typeof prDetailSchema>;

// ---- where a posted review comment lands ----

export interface CodeLocation {
  path: string;
  startLine: number;
  endLine: number;
}

/**
 * inline = a (multi-line) review comment on those lines; file = a file-level
 * review comment (file is in the diff, lines are not); link = a PR comment with
 * a permalink, because the file is not part of this PR's diff.
 */
export interface CommentTarget extends CodeLocation {
  mode: "inline" | "file" | "link";
}

/** Head-side [first, last] line of each hunk in a unified patch — the lines GitHub accepts comments on. */
export function hunkRanges(patch: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) out.push([start, start + count - 1]);
  }
  return out;
}

export function commentTarget(files: Array<{ path: string; patch: string | null }>, loc: CodeLocation): CommentTarget {
  const file = files.find((f) => f.path === loc.path);
  if (file === undefined) return { ...loc, mode: "link" };
  if (file.patch === null) return { ...loc, mode: "file" };
  const ranges = hunkRanges(file.patch);
  // Prefer the hunk holding the last line (GitHub anchors a comment on its last line).
  const overlap =
    ranges.find(([a, b]) => loc.endLine >= a && loc.endLine <= b) ??
    ranges.find(([a, b]) => loc.startLine <= b && loc.endLine >= a);
  if (overlap === undefined) return { ...loc, mode: "file" };
  return {
    path: loc.path,
    startLine: Math.max(loc.startLine, overlap[0]),
    endLine: Math.min(loc.endLine, overlap[1]),
    mode: "inline",
  };
}

export function describeTarget(t: CommentTarget): string {
  const lines = t.startLine === t.endLine ? `line ${t.startLine}` : `lines ${t.startLine}–${t.endLine}`;
  if (t.mode === "inline") return `inline on ${t.path} ${lines}`;
  if (t.mode === "file") return `on ${t.path} (file comment — ${lines} aren't in the diff; links to them)`;
  return `as a PR comment linking ${t.path} ${lines} (file isn't in this PR's diff)`;
}
