// bb-plugin-github-prs — backend.
//
// A GitHub PR review workbench. All GitHub access goes through the `gh` CLI
// (its login), read via GraphQL/REST, written via REST mutations. Plugin-local
// review state (triage, reply drafts, proposed fixes) lives in bb.storage.kv
// keyed per PR. Reply drafts and fix patches are produced by hidden worker
// threads (same pattern as the rfcs plugin): the worker reads the local
// checkout and publishes its result with a plugin tool; the panel shows it.
import { execFile } from "node:child_process";
import { mkdir, readdir, rm, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { defineRpcContract, defineCli, cliCommand, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  CHANGED,
  REACTIONS,
  SEVERITIES,
  PRIORITIES,
  PRIORITY_RANK,
  CONFIDENCES,
  emptyItem,
  emptyReview,
  emptyWalkthrough,
  emptyAnalysis,
  analysisStateSchema,
  type AnalysisState,
  commentTarget,
  describeTarget,
  type CodeLocation,
  type CommentTarget,
  workerModelSchema,
  type RunModel,
  type WorkerModel,
  prRefSchema,
  prKey,
  prSummarySchema,
  prDetailSchema,
  itemStateSchema,
  reviewStateSchema,
  walkthroughSchema,
  checkoutSchema,
  type Checkout,
  type ItemState,
  type PrDetail,
  type PrFile,
  type PrRef,
  type PrSummary,
  type ReactionGroup,
  type ReviewState,
  type ReviewThread,
  type ReviewWorktree,
  reviewWorktreeSchema,
  VALIDATION_KINDS,
  type ValidationKind,
  type Risk,
  type RiskLevel,
  RISK_LEVELS,
  riskSchema,
  TITLE_RISK_RE,
  type ValidationState,
  validationStateSchema,
  type Integration,
  integrationSchema,
  type Walkthrough,
} from "./shared";

export const rpcContract = defineRpcContract({
  prs_list: {
    input: z.object({ refresh: z.boolean().default(false) }),
    output: z.object({
      prs: z.array(prSummarySchema),
      /** PR keys you hid from the list. */
      hidden: z.array(z.string()),
      fetchedAt: z.string(),
      syncing: z.boolean(),
      error: z.string().nullable(),
    }),
  },
  pr_get: { input: prRefSchema, output: z.object({ detail: prDetailSchema, syncing: z.boolean() }) },
  risk_get: { input: prRefSchema, output: riskSchema.nullable() },
  risk_start: { input: prRefSchema, output: riskSchema.nullable() },
  risk_tag_title: {
    input: z.object({ ref: prRefSchema, level: z.enum(RISK_LEVELS).nullable() }),
    output: z.object({ title: z.string() }),
  },
  pr_refresh: { input: prRefSchema, output: z.object({ syncing: z.boolean() }) },
  triage_set: {
    input: z.object({ ref: prRefSchema, item: z.string(), triage: z.enum(["pending", "address", "wont-fix", "done"]) }),
    output: itemStateSchema,
  },
  draft_start: {
    input: z.object({ ref: prRefSchema, item: z.string(), guidance: z.string().max(4000).default("") }),
    output: itemStateSchema,
  },
  draft_save: {
    input: z.object({ ref: prRefSchema, item: z.string(), text: z.string().max(60_000) }),
    output: itemStateSchema,
  },
  reply_post: {
    input: z.object({
      ref: prRefSchema,
      item: z.string(),
      body: z.string().min(1).max(60_000),
      /** REST id of the review comment to reply to; null posts an issue comment. */
      replyTo: z.number().nullable(),
      resolve: z.string().nullable().default(null),
    }),
    output: z.object({ url: z.string() }),
  },
  react: {
    input: z.object({
      ref: prRefSchema,
      commentId: z.number(),
      kind: z.enum(["review", "issue"]),
      content: z.enum(REACTIONS),
      on: z.boolean(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  thread_resolve: {
    input: z.object({ ref: prRefSchema, threadId: z.string(), resolved: z.boolean() }),
    output: z.object({ ok: z.literal(true) }),
  },
  fix_start: {
    input: z.object({ ref: prRefSchema, item: z.string(), guidance: z.string().max(4000).default("") }),
    output: itemStateSchema,
  },
  discuss_open: {
    /** create: false only looks up an existing discussion (null when there is none). */
    input: z.object({ ref: prRefSchema, item: z.string(), create: z.boolean().default(true) }),
    output: z.object({ threadId: z.string().nullable() }),
  },
  review_start: {
    input: z.object({ ref: prRefSchema, guidance: z.string().max(4000).default("") }),
    output: reviewStateSchema,
  },
  finding_set: {
    input: z.object({ ref: prRefSchema, findingId: z.string(), status: z.enum(["open", "dismissed"]) }),
    output: reviewStateSchema,
  },
  finding_post: {
    input: z.object({
      ref: prRefSchema,
      findingId: z.string(),
      body: z.string().min(1).max(60_000),
      /** Which of the finding's locations to attach to; default = the best commentable one. */
      target: z.object({ path: z.string(), startLine: z.number(), endLine: z.number() }).nullable().default(null),
    }),
    output: z.object({ url: z.string(), where: z.string() }),
  },
  walkthrough_start: { input: prRefSchema, output: walkthroughSchema },
  verify_start: { input: z.object({ ref: prRefSchema, ids: z.array(z.string()).nullable().default(null) }), output: reviewStateSchema },
  /** ids: just these findings; null = every open finding whose fix has no code yet. */
  suggest_start: { input: z.object({ ref: prRefSchema, ids: z.array(z.string()).nullable().default(null) }), output: reviewStateSchema },
  discuss_sync: { input: z.object({ ref: prRefSchema, item: z.string() }), output: itemStateSchema },
  finding_set_target: {
    input: z.object({
      ref: prRefSchema,
      findingId: z.string(),
      target: z.object({ path: z.string(), startLine: z.number(), endLine: z.number() }).nullable(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  finding_update_posted: {
    input: z.object({
      ref: prRefSchema,
      findingId: z.string(),
      body: z.string().min(1).max(60_000),
      target: z.object({ path: z.string(), startLine: z.number(), endLine: z.number() }).nullable().default(null),
    }),
    output: z.object({ url: z.string(), where: z.string(), moved: z.boolean() }),
  },
  finding_locate: { input: prRefSchema, output: reviewStateSchema },
  comments_analyze: { input: prRefSchema, output: analysisStateSchema },
  fix_annotate: { input: z.object({ ref: prRefSchema, item: z.string() }), output: z.object({ ok: z.literal(true) }) },
  file_at_head: {
    input: z.object({ ref: prRefSchema, path: z.string().min(1) }),
    output: z.object({ content: z.string().nullable(), error: z.string().nullable() }),
  },
  files_at_head: {
    input: z.object({ ref: prRefSchema, paths: z.array(z.string().min(1)).max(80) }),
    output: z.object({ files: z.record(z.string(), z.string().nullable()) }),
  },
  pr_hide: { input: z.object({ ref: prRefSchema, hidden: z.boolean() }), output: z.object({ hidden: z.array(z.string()) }) },
  model_get: {
    input: z.null(),
    output: z.object({ selection: workerModelSchema.nullable(), fallback: workerModelSchema.nullable() }),
  },
  model_set: { input: z.object({ selection: workerModelSchema.nullable() }), output: z.object({ ok: z.literal(true) }) },
  fix_apply: {
    input: z.object({ ref: prRefSchema, item: z.string() }),
    output: z.object({ applied: z.boolean(), detail: z.string() }),
  },
  fix_discard: {
    input: z.object({ ref: prRefSchema, item: z.string() }),
    output: itemStateSchema,
  },
  checkout_get: { input: prRefSchema, output: checkoutSchema.nullable() },
  workspace_get: {
    input: prRefSchema,
    output: z.object({
      workspace: reviewWorktreeSchema.nullable(),
      patch: z.string(),
      /** What is committed locally but not pushed (origin/<head>..HEAD). */
      unpushedPatch: z.string(),
      fingerprint: z.string(),
      validation: validationStateSchema,
      /** Accepted, not-yet-applied fixes in the order they'd be applied. */
      accepted: z.array(z.object({ item: z.string(), title: z.string(), priority: z.string().nullable(), summary: z.string() })),
      /** Applied, unpushed fixes and where each sits in git. */
      applied: z.array(
        z.object({
          item: z.string(),
          title: z.string(),
          stage: z.enum(["unstaged", "staged", "committed"]).nullable(),
          files: z.array(z.string()),
          /** Other applied fixes touching the same files (staging is per file). */
          sharesWith: z.array(z.string()),
        }),
      ),
      staged: z.array(z.string()),
      commitMessage: z.object({ status: z.enum(["running", "ready", "failed"]), message: z.string(), threadId: z.string().nullable() }).nullable(),
      integration: integrationSchema.nullable(),
      /** Why the workspace couldn't be set up or refreshed last time. */
      workspaceError: z.string().nullable(),
      merge: z
        .object({
          from: z.enum(["base", "head"]),
          target: z.string(),
          status: z.enum(["conflicted", "resolving", "resolved", "failed"]),
          threadId: z.string().nullable(),
          summary: z.string(),
          build: z.enum(["pass", "fail", "skipped"]).nullable(),
          error: z.string().nullable(),
        })
        .nullable(),
      /** Other checkouts on the PR branch with changes the PR doesn't have. */
      strays: z.array(z.object({ path: z.string(), changes: z.number(), ahead: z.number(), inWorkspace: z.boolean() })),
    }),
  },
  workspace_stage: {
    /** items: the fixes whose files to (un)stage; null = every change in the workspace. */
    input: z.object({ ref: prRefSchema, items: z.array(z.string()).nullable(), stage: z.boolean() }),
    output: z.object({ ok: z.literal(true) }),
  },
  commit_message_draft: {
    input: prRefSchema,
    output: z.object({ ok: z.literal(true) }),
  },
  workspace_commit: {
    input: z.object({ ref: prRefSchema, message: z.string().min(1).max(2000) }),
    output: z.object({ detail: z.string() }),
  },
  workspace_push: {
    input: prRefSchema,
    output: z.object({ detail: z.string() }),
  },
  fix_accept: {
    input: z.object({ ref: prRefSchema, item: z.string(), accepted: z.boolean() }),
    output: itemStateSchema,
  },
  integrate_start: {
    input: z.object({ ref: prRefSchema, validateAfter: z.boolean() }),
    output: integrationSchema,
  },
  validate_start: {
    input: z.object({ ref: prRefSchema, kind: z.enum(VALIDATION_KINDS) }),
    output: validationStateSchema,
  },
  workspace_discard: { input: prRefSchema, output: z.object({ ok: z.literal(true) }) },
  /** Merge origin/<base> ("base") or origin/<head> ("head") into the workspace. */
  workspace_update: { input: z.object({ ref: prRefSchema, from: z.enum(["base", "head"]) }), output: z.object({ detail: z.string() }) },
  merge_resolve: { input: z.object({ ref: prRefSchema, guidance: z.string().max(4000).default("") }), output: z.object({ ok: z.literal(true) }) },
  merge_commit: { input: prRefSchema, output: z.object({ detail: z.string() }) },
  merge_abort: { input: prRefSchema, output: z.object({ ok: z.literal(true) }) },
  workspace_import: { input: z.object({ ref: prRefSchema, path: z.string().min(1) }), output: z.object({ detail: z.string() }) },
  fix_attach: {
    input: z.object({ ref: prRefSchema, item: z.string(), paths: z.array(z.string().min(1)).max(100), summary: z.string().max(4000).default("") }),
    output: itemStateSchema,
  },
  workspace_files: { input: prRefSchema, output: z.array(z.string()) },
  /** The workspace's worker threads (merge resolution, applying fixes, validation, commit message), for the discussion pane. */
  workspace_runs: {
    input: prRefSchema,
    output: z.array(z.object({ item: z.string(), label: z.string(), threadId: z.string(), status: z.string() })),
  },
});

const LIST_KEY = "prlist";
const LIST_TTL_MS = 60_000;
const stateKey = (ref: PrRef) => `state:${prKey(ref)}`;

interface PrState {
  items: Record<string, ItemState>;
  review?: ReviewState;
  walkthrough?: Walkthrough;
  analysis?: AnalysisState;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, cwd }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() !== "" ? stderr.trim() : error.message));
      else resolve(stdout);
    });
  });
}
const gh = (args: string[]) => run("gh", args);
const git = (cwd: string, args: string[]) => run("git", ["-C", cwd, ...args]);
/** Like run, with a longer timeout (dependency downloads). */
function runLong(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, cwd }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() !== "" ? stderr.trim().split("\n").slice(-6).join("\n") : error.message));
      else resolve(stdout);
    });
  });
}
/** `git diff --no-index /dev/null <path>`: exits 1 when there is a diff, so read stdout regardless. */
function gitDiffNoIndex(cwd: string, path: string): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, "-c", "core.quotepath=off", "diff", "--no-index", "--", "/dev/null", path], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }, (_e, stdout) =>
      resolve(stdout),
    );
  });
}

// ---- GraphQL shapes ----

const gqlReactionGroups = z.array(
  z.object({
    content: z.string(),
    viewerHasReacted: z.boolean(),
    reactors: z.object({ totalCount: z.number() }),
  }),
);

const GQL_TO_REST: Record<string, (typeof REACTIONS)[number]> = {
  THUMBS_UP: "+1",
  THUMBS_DOWN: "-1",
  LAUGH: "laugh",
  HOORAY: "hooray",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
};

function reactions(groups: z.infer<typeof gqlReactionGroups>): ReactionGroup[] {
  return groups
    .map((g) => ({ content: GQL_TO_REST[g.content], count: g.reactors.totalCount, viewerReacted: g.viewerHasReacted }))
    .filter((g): g is ReactionGroup => g.content !== undefined && g.count > 0);
}

const author = z.object({ login: z.string() }).nullable();
const login = (a: z.infer<typeof author>) => a?.login ?? "ghost";

const searchNode = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  createdAt: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string().default(""),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  reviewDecision: z.string().nullable(),
  repository: z.object({ nameWithOwner: z.string() }),
  commits: z.object({
    nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) })),
  }),
  reviewThreads: z.object({ nodes: z.array(z.object({ isResolved: z.boolean() })) }),
  comments: z.object({ totalCount: z.number() }),
  viewerLatestReview: z.object({ state: z.string() }).nullable().optional(),
});

const SEARCH_QUERY = `
query($q: String!) {
  search(query: $q, type: ISSUE, first: 50) {
    nodes {
      ... on PullRequest {
        number title url isDraft updatedAt createdAt headRefName baseRefName headRefOid
        additions deletions changedFiles reviewDecision
        repository { nameWithOwner }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviewThreads(first: 100) { nodes { isResolved } }
        comments { totalCount }
        viewerLatestReview { state }
      }
    }
  }
}`;

const detailNode = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  createdAt: z.string(),
  author,
  headRefName: z.string(),
  baseRefName: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  reviewDecision: z.string().nullable(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          statusCheckRollup: z
            .object({
              state: z.string(),
              contexts: z.object({
                nodes: z.array(
                  z.union([
                    z.object({
                      __typename: z.literal("CheckRun"),
                      name: z.string(),
                      status: z.string(),
                      conclusion: z.string().nullable(),
                      detailsUrl: z.string().nullable(),
                    }),
                    z.object({
                      __typename: z.literal("StatusContext"),
                      context: z.string(),
                      state: z.string(),
                      targetUrl: z.string().nullable(),
                    }),
                    z.object({}).passthrough(),
                  ]),
                ),
              }),
            })
            .nullable(),
        }),
      }),
    ),
  }),
  reviews: z.object({
    nodes: z.array(
      z.object({
        author,
        state: z.string(),
        body: z.string(),
        submittedAt: z.string().nullable(),
        url: z.string(),
      }),
    ),
  }),
  comments: z.object({
    nodes: z.array(
      z.object({
        databaseId: z.number().nullable(),
        author,
        body: z.string(),
        createdAt: z.string(),
        url: z.string(),
        reactionGroups: gqlReactionGroups,
      }),
    ),
  }),
  reviewThreads: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        isResolved: z.boolean(),
        isOutdated: z.boolean(),
        path: z.string(),
        line: z.number().nullable(),
        comments: z.object({
          nodes: z.array(
            z.object({
              databaseId: z.number().nullable(),
              author,
              body: z.string(),
              createdAt: z.string(),
              url: z.string(),
              diffHunk: z.string(),
              reactionGroups: gqlReactionGroups,
            }),
          ),
        }),
      }),
    ),
  }),
});

const DETAIL_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number title body url state isDraft updatedAt createdAt author { login }
      headRefName baseRefName additions deletions changedFiles reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 50) { nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl }
        ... on StatusContext { context state targetUrl }
      } } } } } }
      reviews(first: 50) { nodes { author { login } state body submittedAt url } }
      comments(first: 100) { nodes { databaseId author { login } body createdAt url
        reactionGroups { content viewerHasReacted reactors { totalCount } } } }
      reviewThreads(first: 100) { nodes { id isResolved isOutdated path line
        comments(first: 50) { nodes { databaseId author { login } body createdAt url diffHunk
          reactionGroups { content viewerHasReacted reactors { totalCount } } } } } }
    }
  }
}`;

const restFiles = z.array(
  z.object({
    filename: z.string(),
    status: z.string(),
    additions: z.number(),
    deletions: z.number(),
    patch: z.string().optional(),
  }),
);

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    searchQuery: {
      type: "string",
      label: "PR search query",
      description: "GitHub search query for the PR list.",
      default: "is:open is:pr author:@me archived:false",
    },
    reposDir: {
      type: "string",
      label: "Repos directory",
      description: "Directory whose immediate subdirectories are your local checkouts (matched by origin URL).",
      default: `${process.env.HOME ?? "~"}/repos`,
    },
    replyVoice: {
      type: "string",
      label: "Reply drafting guidance",
      description: "Standing guidance for AI-drafted replies (tone, conventions).",
      default:
        "Direct and specific, one to four sentences, no preamble, no flattery. Technical terms spelled out. Past tense: describe what was done to address the comment (or why it was kept as-is), never promised future work.",
    },
    reviewQuery: {
      type: "string",
      label: "Review-requested search query",
      description:
        "GitHub search query for PRs that need your review (empty disables the section). user-review-requested matches only you personally, not teams you are in.",
      default: "is:open is:pr user-review-requested:@me archived:false",
    },
    keepUntilApproved: {
      type: "boolean",
      label: "Keep PRs you've reviewed",
      description: "Keep open PRs you've reviewed in Needs review (GitHub drops the review request once you submit any review). Ones you've approved are shown separately until they merge or close.",
      default: true,
    },
    autoRisk: {
      type: "boolean",
      label: "Rate PR risk automatically",
      description: "Rate each listed PR low / med / high risk (re-rated on every push), so you know how thorough a review needs to be.",
      default: true,
    },
    autoDiscuss: {
      type: "boolean",
      label: "Start discussions with each review",
      description: "When a review round reports findings, open each finding's discussion thread right away (3 at a time, highest priority first) so its explanation is ready when you look.",
      default: true,
    },
    reviewInstructions: {
      type: "string",
      label: "Review instructions",
      description: "Standing guidance for plugin-run review rounds (what to look for, team conventions).",
      default: "",
    },
  });

  // ---- local state ----
  async function readState(ref: PrRef): Promise<PrState> {
    return (await bb.storage.kv.get<PrState>(stateKey(ref))) ?? { items: {} };
  }
  async function mutateItem(ref: PrRef, item: string, fn: (it: ItemState) => void): Promise<ItemState> {
    const state = await readState(ref);
    const it = state.items[item] ?? emptyItem();
    fn(it);
    state.items[item] = it;
    await bb.storage.kv.set(stateKey(ref), state);
    bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
    return it;
  }
  /** Apply fn to every comment's fix on a PR. */
  async function mutateAllFixes(ref: PrRef, fn: (fix: NonNullable<ItemState["fix"]>) => void): Promise<void> {
    const state = await readState(ref);
    for (const it of Object.values(state.items)) if (it.fix !== null && it.fix !== undefined) fn(it.fix);
    await bb.storage.kv.set(stateKey(ref), state);
    bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
  }
  const realtimePing = (ref: PrRef) => bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
  async function mutateReview<T>(ref: PrRef, fn: (review: ReviewState) => T): Promise<T> {
    const state = await readState(ref);
    const review = state.review ?? emptyReview();
    const result = fn(review);
    state.review = review;
    await bb.storage.kv.set(stateKey(ref), state);
    bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
    return result;
  }
  async function mutateAnalysis<T>(ref: PrRef, fn: (a: AnalysisState) => T): Promise<T> {
    const state = await readState(ref);
    const analysis = state.analysis ?? emptyAnalysis();
    const result = fn(analysis);
    state.analysis = analysis;
    await bb.storage.kv.set(stateKey(ref), state);
    bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
    return result;
  }
  async function mutateWalkthrough<T>(ref: PrRef, fn: (w: Walkthrough) => T): Promise<T> {
    const state = await readState(ref);
    const walkthrough = state.walkthrough ?? emptyWalkthrough();
    const result = fn(walkthrough);
    state.walkthrough = walkthrough;
    await bb.storage.kv.set(stateKey(ref), state);
    bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "state" });
    return result;
  }

  // ---- checkout resolution ----
  let checkoutCache: { at: number; map: Map<string, string> } | null = null;
  async function checkoutMap(): Promise<Map<string, string>> {
    if (checkoutCache !== null && Date.now() - checkoutCache.at < 10 * 60_000) return checkoutCache.map;
    const { reposDir } = await settings.get();
    const map = new Map<string, string>();
    let entries: string[] = [];
    try {
      entries = (await readdir(reposDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (cause) {
      bb.log.warn(`cannot read reposDir ${reposDir}: ${describe(cause)}`);
    }
    // Only primary clones count: a linked worktree (an agent session's ticket
    // worktree, say) shares the origin URL, and picking it would make the plugin
    // read from, or add workspaces off, a checkout someone is working in. With
    // several primary clones, prefer the one named like the repo, then the first
    // by name, so the choice never depends on which git call finished first.
    const found = await Promise.all(
      entries.map(async (name) => {
        const dir = join(reposDir, name);
        try {
          const [gitDir, commonDir] = (await git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])).trim().split("\n");
          if (gitDir !== commonDir) return null;
          const origin = (await git(dir, ["remote", "get-url", "origin"])).trim();
          const m = origin.match(/github\.com[:/]([^/]+)\/([^/\s]+?)(?:\.git)?$/i);
          return m ? { name, dir, repo: m[2].toLowerCase(), key: `${m[1]}/${m[2]}`.toLowerCase() } : null;
        } catch {
          return null; /* not a git repo or no origin */
        }
      }),
    );
    const rank = (c: { name: string; repo: string }) => (c.name.toLowerCase() === c.repo ? 0 : 1);
    for (const c of found
      .filter((c): c is NonNullable<typeof c> => c !== null)
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))) {
      if (!map.has(c.key)) map.set(c.key, c.dir);
    }
    checkoutCache = { at: Date.now(), map };
    return map;
  }
  async function checkoutFor(ref: PrRef, headRefName: string | null): Promise<Checkout | null> {
    const dir = (await checkoutMap()).get(`${ref.owner}/${ref.repo}`.toLowerCase());
    if (dir === undefined) return null;
    let branch: string | null = null;
    let dirty = false;
    try {
      branch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      dirty = (await git(dir, ["status", "--porcelain"])).trim() !== "";
    } catch {
      /* leave nulls */
    }
    return { path: dir, branch, dirty, onPrBranch: headRefName !== null && branch === headRefName };
  }

  // ---- GitHub reads ----
  async function graphql(query: string, vars: Record<string, string | number>): Promise<unknown> {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [k, v] of Object.entries(vars)) {
      args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
    }
    return JSON.parse(await gh(args));
  }

  async function searchPrs(query: string, role: "author" | "reviewer"): Promise<PrSummary[]> {
    const data = await graphql(SEARCH_QUERY, { q: query });
    const nodes = z
      .object({ data: z.object({ search: z.object({ nodes: z.array(z.unknown()) }) }) })
      .parse(data).data.search.nodes;
    const prs: PrSummary[] = [];
    for (const raw of nodes) {
      const parsed = searchNode.safeParse(raw);
      if (!parsed.success) continue;
      const n = parsed.data;
      const [owner, repo] = n.repository.nameWithOwner.split("/");
      prs.push({
        owner,
        repo,
        number: n.number,
        role,
        title: n.title,
        url: n.url,
        isDraft: n.isDraft,
        updatedAt: n.updatedAt,
        createdAt: n.createdAt,
        headRefName: n.headRefName,
        baseRefName: n.baseRefName,
        additions: n.additions,
        deletions: n.deletions,
        changedFiles: n.changedFiles,
        reviewDecision: n.reviewDecision,
        checksState: n.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
        unresolvedThreads: n.reviewThreads.nodes.filter((t) => !t.isResolved).length,
        commentCount: n.comments.totalCount,
        myReviewState: n.viewerLatestReview?.state ?? null,
        reviewRequested: false,
        headSha: n.headRefOid,
        risk: null,
      });
    }
    prs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return prs;
  }

  async function fetchList(): Promise<PrSummary[]> {
    const { searchQuery, reviewQuery, keepUntilApproved } = await settings.get();
    const [mine, requested, reviewed] = await Promise.all([
      searchPrs(searchQuery, "author"),
      reviewQuery.trim() === "" ? Promise.resolve([]) : searchPrs(reviewQuery, "reviewer"),
      // Submitting any review clears GitHub's request, so PRs you commented on or
      // requested changes on would drop off; keep them until you approve.
      keepUntilApproved
        ? searchPrs("is:open is:pr reviewed-by:@me -author:@me archived:false", "reviewer")
        : Promise.resolve([]),
    ]);
    const seen = new Set(mine.map((p) => prKey(p)));
    const toReview = new Map<string, PrSummary>();
    for (const p of requested) toReview.set(prKey(p), { ...p, reviewRequested: true });
    // Approved PRs stay listed (the panel shows them apart) until they merge or close.
    for (const p of reviewed) {
      if (!toReview.has(prKey(p))) toReview.set(prKey(p), p);
    }
    const list = [...toReview.values()].filter((p) => !seen.has(prKey(p)));
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return [...mine, ...list];
  }

  // ---- stale-while-revalidate: cached data is returned instantly; GitHub
  // fetches run in the background and announce themselves over realtime.
  const syncing = new Set<string>(); // "list" or a PR key

  function startListSync(): void {
    if (syncing.has("list")) return;
    syncing.add("list");
    void (async () => {
      try {
        const prs = await fetchList();
        await bb.storage.kv.set(LIST_KEY, { prs, fetchedAt: new Date().toISOString() });
        syncing.delete("list");
        bb.realtime.publish(CHANGED, { kind: "list" });
        pruneDetails(prs);
        prefetchDetails(prs);
      } catch (cause) {
        syncing.delete("list");
        bb.realtime.publish(CHANGED, { kind: "list-error", message: describe(cause) });
      }
    })();
  }

  const HIDDEN_KEY = "hiddenPrs";
  async function readHidden(): Promise<string[]> {
    return (await bb.storage.kv.get<string[]>(HIDDEN_KEY)) ?? [];
  }
  async function setHidden(ref: PrRef, hidden: boolean): Promise<string[]> {
    const key = prKey(ref);
    const cur = new Set(await readHidden());
    if (hidden) cur.add(key);
    else cur.delete(key);
    const list = [...cur].sort();
    await bb.storage.kv.set(HIDDEN_KEY, list);
    bb.realtime.publish(CHANGED, { kind: "list" });
    return list;
  }

  // ---- risk assessment ----
  const riskKey = (ref: PrRef) => `risk:${prKey(ref)}`;
  async function readRisk(ref: PrRef): Promise<Risk | null> {
    const r = await bb.storage.kv.get<Risk>(riskKey(ref));
    return r === undefined ? null : riskSchema.parse(r);
  }
  async function withRisks(prs: PrSummary[]): Promise<PrSummary[]> {
    return Promise.all(prs.map(async (p) => ({ ...p, risk: await readRisk(p) })));
  }
  const RISK_PARALLEL = 2;
  const riskQueue: PrSummary[] = [];
  const riskActive = new Set<string>();
  /** Assess every listed PR whose head has no assessment yet (a new push re-assesses). */
  async function autoAssessRisk(prs: PrSummary[]): Promise<void> {
    const { autoRisk, hiddenPrs } = { ...(await settings.get()), hiddenPrs: await readHidden() };
    if (!autoRisk) return;
    for (const pr of prs) {
      if (pr.headSha === "" || hiddenPrs.includes(prKey(pr))) continue;
      const r = await readRisk(pr);
      if (r !== null && (r.status === "running" || r.headSha === pr.headSha)) continue;
      if (riskActive.has(prKey(pr)) || riskQueue.some((q) => prKey(q) === prKey(pr))) continue;
      riskQueue.push(pr);
    }
    pumpRisk();
  }
  function pumpRisk(): void {
    while (riskActive.size < RISK_PARALLEL && riskQueue.length > 0) {
      const pr = riskQueue.shift()!;
      riskActive.add(prKey(pr));
      void startRisk(pr, pr.headSha).catch((c: unknown) => {
        riskActive.delete(prKey(pr));
        bb.log.warn(`risk ${prKey(pr)}: ${describe(c)}`);
        pumpRisk();
      });
    }
  }
  function riskDone(ref: PrRef): void {
    riskActive.delete(prKey(ref));
    pumpRisk();
  }

  async function startRisk(ref: PrRef, headSha?: string): Promise<Risk | null> {
    const current = await readRisk(ref);
    if (current?.status === "running") return current;
    const detail = await getDetail(ref);
    const s = detail.summary;
    const key = prKey(ref);
    const declared = TITLE_RISK_RE.exec(s.title)?.[1] ?? null;
    const prompt = [
      `Rate how risky GitHub PR ${key} is, so its reviewer knows how thorough to be: "${s.title}" by ${detail.author}, ${s.headRefName} → ${s.baseRefName}, +${s.additions} −${s.deletions} across ${s.changedFiles} file(s).`,
      `Read the diff with \`gh pr diff ${ref.number} --repo ${ref.owner}/${ref.repo}\` (run gh as a standalone command) and the description:\n${detail.body.trim() === "" ? "(no description)" : detail.body.slice(0, 4000)}`,
      declared === null ? null : `The author tagged the title [${declared}-risk]; judge independently and say if you disagree.`,
      `Levels:
- "low": safe to skim — docs, comments, tests only, renames, small isolated changes behind a flag, dependency patch bumps, UI copy; failure would be obvious and cheap.
- "med": normal careful review — ordinary feature or bug-fix logic, new endpoints with tests, refactors that keep behavior, config for non-prod.
- "high": review line by line — database migrations or backfills, auth/permissions/crypto/secrets, data deletion, concurrency/locking/idempotency, money or billing, public API/proto contract changes, prod infra/deploy config, wide refactors with weak tests, anything hard to roll back.
Weigh blast radius and reversibility over size: a 5-line auth change can be high; a 2,000-line generated file is low.`,
      `Publish once with ghpr_set_risk: level; reasons — 2–5 short bullets (each under ~120 chars) naming the concrete thing that drives the rating; focus — 0–4 short bullets on where a reviewer should look hardest (file or function names). Then reply with one line and stop. Never edit files or post to GitHub.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    const threadId = await spawnWorker(`Risk: ${key}`, prompt, { ghprKind: "risk", ghprPr: key });
    const risk: Risk = {
      status: "running",
      level: current?.level ?? null,
      reasons: current?.reasons ?? [],
      focus: current?.focus ?? [],
      headSha: headSha ?? s.headSha ?? "",
      assessedAt: current?.assessedAt ?? null,
      threadId,
      error: null,
      model: await resolveRunModel(threadId),
    };
    await bb.storage.kv.set(riskKey(ref), risk);
    bb.realtime.publish(CHANGED, { kind: "list" });
    realtimePing(ref);
    return risk;
  }

  /** Put (or replace, or remove) a "[low-risk]" style tag at the front of your PR's title on GitHub. */
  async function tagTitle(ref: PrRef, level: RiskLevel | null): Promise<{ title: string }> {
    const detail = await getDetail(ref);
    if (detail.summary.role !== "author") throw new Error("Only your own PRs' titles are tagged.");
    const bare = detail.summary.title.replace(TITLE_RISK_RE, "");
    const title = level === null ? bare : `[${level}-risk] ${bare}`;
    await gh(["api", `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, "--method", "PATCH", "-f", `title=${title}`]);
    startDetailSync(ref);
    startListSync();
    return { title };
  }

  async function listPrs(refresh: boolean) {
    const cached = (await bb.storage.kv.get<{ prs: PrSummary[]; fetchedAt: string }>(LIST_KEY)) ?? null;
    if (cached === null) {
      const prs = await fetchList();
      const result = { prs, fetchedAt: new Date().toISOString() };
      await bb.storage.kv.set(LIST_KEY, result);
      prefetchDetails(prs);
      void autoAssessRisk(prs);
      return { ...result, prs: await withRisks(prs), hidden: await readHidden(), syncing: false, error: null };
    }
    if (refresh || Date.now() - Date.parse(cached.fetchedAt) >= LIST_TTL_MS) startListSync();
    void autoAssessRisk(cached.prs);
    return { ...cached, prs: await withRisks(cached.prs), hidden: await readHidden(), syncing: syncing.has("list"), error: null };
  }

  async function fetchDetail(ref: PrRef): Promise<PrDetail> {
    const [gql, filesRaw] = await Promise.all([
      graphql(DETAIL_QUERY, { owner: ref.owner, repo: ref.repo, number: ref.number }),
      gh(["api", `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files`, "--paginate"]),
    ]);
    const pr = z
      .object({ data: z.object({ repository: z.object({ pullRequest: detailNode }) }) })
      .parse(gql).data.repository.pullRequest;
    // --paginate concatenates JSON arrays: "][", normalize before parsing.
    const files: PrFile[] = restFiles
      .parse(JSON.parse(filesRaw.replace(/\]\s*\[/g, ","))) // one array
      .map((f) => ({
        path: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch ?? null,
      }));
    const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup ?? null;
    const checks =
      rollup?.contexts.nodes.flatMap((c) => {
        if ("name" in c && typeof c.name === "string") {
          const cr = c as { name: string; status: string; conclusion: string | null; detailsUrl: string | null };
          return [{ name: cr.name, status: cr.conclusion ?? cr.status, url: cr.detailsUrl }];
        }
        if ("context" in c && typeof c.context === "string") {
          const sc = c as { context: string; state: string; targetUrl: string | null };
          return [{ name: sc.context, status: sc.state, url: sc.targetUrl }];
        }
        return [];
      }) ?? [];
    const threads: ReviewThread[] = pr.reviewThreads.nodes.map((t) => ({
      id: t.id,
      isResolved: t.isResolved,
      isOutdated: t.isOutdated,
      path: t.path,
      line: t.line,
      diffHunk: t.comments.nodes[0]?.diffHunk ?? "",
      comments: t.comments.nodes.map((c) => ({
        id: c.databaseId ?? 0,
        author: login(c.author),
        body: c.body,
        createdAt: c.createdAt,
        url: c.url,
        reactions: reactions(c.reactionGroups),
      })),
    }));
    const state = await readState(ref);
    const checkout = await checkoutFor(ref, pr.headRefName);
    const listed = (await bb.storage.kv.get<{ prs: PrSummary[] }>(LIST_KEY))?.prs.find(
      (p) => prKey(p) === prKey(ref),
    );
    return {
      summary: {
        owner: ref.owner,
        repo: ref.repo,
        number: pr.number,
        role: listed?.role ?? "author",
        title: pr.title,
        url: pr.url,
        isDraft: pr.isDraft,
        updatedAt: pr.updatedAt,
        createdAt: pr.createdAt,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        additions: pr.additions,
        deletions: pr.deletions,
        changedFiles: pr.changedFiles,
        reviewDecision: pr.reviewDecision,
        checksState: rollup?.state ?? null,
        unresolvedThreads: threads.filter((t) => !t.isResolved).length,
        commentCount: pr.comments.nodes.length,
        myReviewState: listed?.myReviewState ?? null,
        reviewRequested: listed?.reviewRequested ?? false,
        headSha: listed?.headSha ?? "",
        risk: null,
      },
      body: pr.body,
      author: login(pr.author),
      state: pr.state,
      checks,
      files,
      threads,
      issueComments: pr.comments.nodes.map((c) => ({
        id: c.databaseId ?? 0,
        author: login(c.author),
        body: c.body,
        createdAt: c.createdAt,
        url: c.url,
        reactions: reactions(c.reactionGroups),
      })),
      reviews: pr.reviews.nodes
        .filter((r) => !(r.state === "COMMENTED" && r.body === ""))
        .map((r) => ({ author: login(r.author), state: r.state, body: r.body, submittedAt: r.submittedAt, url: r.url })),
      items: state.items,
      review: state.review ?? emptyReview(),
      walkthrough: state.walkthrough ?? emptyWalkthrough(),
      analysis: state.analysis ?? emptyAnalysis(),
      checkout,
      worktree: await readWorktree(ref),
      fetchedAt: new Date().toISOString(),
    };
  }

  // Details are cached in memory and persisted in the plugin database
  // (patches are too big for kv's 256KB cap), so they survive reloads and a
  // previously opened PR renders instantly.
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE IF NOT EXISTS pr_details (key TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS file_cache (key TEXT PRIMARY KEY, content TEXT NOT NULL, cached_at TEXT NOT NULL)`,
  ]);
  const detailCache = new Map<string, PrDetail>();
  const DETAIL_TTL_MS = 60_000;

  // ---- PR workspaces ----
  // Each PR has ONE workspace: a detached worktree of the PR head that every
  // review, walkthrough, discussion, and fix reads, that fixes are generated
  // against and applied into, and that is committed and pushed to the PR
  // branch from the panel. Never the user's own checkout, which may be on
  // another branch. It is added from the matching checkout (shared object
  // store), lives under the plugin's data directory, is moved to the fetched
  // PR head before runs only while it holds no local changes, and is removed
  // when the PR leaves the list.
  const worktreesRoot = join(dirname(db.name), "worktrees");
  const worktreeKey = (ref: PrRef) => `worktree:${prKey(ref)}`;
  function worktreeDir(ref: PrRef): string {
    return join(worktreesRoot, `${ref.owner}--${ref.repo}--${ref.number}`.toLowerCase());
  }

  /** The PR's worktree as it is on disk, without fetching; null when none exists. */
  async function readWorktree(ref: PrRef): Promise<ReviewWorktree | null> {
    const saved = await bb.storage.kv.get<ReviewWorktree>(worktreeKey(ref));
    if (saved === undefined) return null;
    const live = await inspectWorktree(saved.path, saved.headRefName, saved.baseRefName).catch(() => null);
    if (live === null) {
      await bb.storage.kv.delete(worktreeKey(ref));
      return null;
    }
    return { ...saved, ...live };
  }

  /** HEAD, upstream, and local changes of a workspace as they are on disk. */
  async function inspectWorktree(
    dir: string,
    head: string,
    base?: string,
  ): Promise<Pick<ReviewWorktree, "headSha" | "upstreamSha" | "changes" | "ahead" | "behind" | "baseBehind" | "merging" | "conflicts">> {
    const headSha = (await git(dir, ["rev-parse", "HEAD"])).trim();
    const upstreamSha = await git(dir, ["rev-parse", `origin/${head}`]).then((s) => s.trim()).catch(() => "");
    const changes = (await git(dir, ["-c", "core.quotepath=off", "status", "--porcelain"]))
      .split("\n")
      .filter((l) => l.trim() !== "");
    let ahead = 0;
    let behind = false;
    if (upstreamSha !== "") {
      ahead = Number((await git(dir, ["rev-list", "--count", `${upstreamSha}..HEAD`])).trim()) || 0;
      behind = await git(dir, ["merge-base", "--is-ancestor", upstreamSha, "HEAD"]).then(() => false, () => true);
    }
    const baseBehind =
      base === undefined || base === "" ? 0 : Number((await git(dir, ["rev-list", "--count", `HEAD..origin/${base}`]).catch(() => "0")).trim()) || 0;
    const mergeHead = await git(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then((x) => x.trim(), () => "");
    const conflicts =
      mergeHead === ""
        ? []
        : (await git(dir, ["-c", "core.quotepath=off", "diff", "--name-only", "--diff-filter=U"]).catch(() => ""))
            .split("\n")
            .filter((l) => l.trim() !== "");
    return { headSha, upstreamSha, changes, ahead, behind, baseBehind, merging: mergeHead !== "", conflicts };
  }

  /** Where code is patched and applied for a PR: its workspace only, never a checkout under the repos directory. */
  async function codeDirFor(ref: PrRef): Promise<string | null> {
    return (await readWorktree(ref))?.path ?? null;
  }

  const worktreeRefreshes = new Map<string, Promise<ReviewWorktree | null>>();
  /** Why the last workspace refresh failed, per PR; cleared on success. */
  const worktreeErrors = new Map<string, string>();
  /**
   * Fetch the PR head and base from origin and point the PR's worktree at the
   * fetched head, creating it on first use. Concurrent callers for one PR share
   * a refresh. Returns null when there is no local checkout to add the worktree
   * from or git fails (the reason is kept in worktreeErrors). Nothing ever
   * falls back to writing into the checkout.
   */
  function ensureWorktree(ref: PrRef, summary: { headRefName: string; baseRefName: string }): Promise<ReviewWorktree | null> {
    const key = prKey(ref);
    const pending = worktreeRefreshes.get(key);
    if (pending !== undefined) return pending;
    const task = refreshWorktree(ref, summary).finally(() => worktreeRefreshes.delete(key));
    worktreeRefreshes.set(key, task);
    return task;
  }

  /** The PR workspace, refreshed, or an error saying why there is none. Writes go nowhere else. */
  async function requireWorktree(ref: PrRef, summary: { headRefName: string; baseRefName: string }): Promise<ReviewWorktree> {
    const wt = await ensureWorktree(ref, summary);
    if (wt !== null) return wt;
    throw new Error(
      `The PR workspace couldn't be set up (${worktreeErrors.get(prKey(ref)) ?? "unknown error"}). Fixes are only applied in the PR workspace, never in your checkouts; fix the cause and try again.`,
    );
  }

  async function refreshWorktree(ref: PrRef, summary: { headRefName: string; baseRefName: string }): Promise<ReviewWorktree | null> {
    const source = (await checkoutMap()).get(`${ref.owner}/${ref.repo}`.toLowerCase());
    if (source === undefined) {
      worktreeErrors.set(prKey(ref), `No primary clone of ${ref.owner}/${ref.repo} under the repos directory to add the workspace from.`);
      return null;
    }
    const dir = worktreeDir(ref);
    const { headRefName: head, baseRefName: base } = summary;
    try {
      await mkdir(worktreesRoot, { recursive: true });
      await git(source, [
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        `+refs/heads/${head}:refs/remotes/origin/${head}`,
        `+refs/heads/${base}:refs/remotes/origin/${base}`,
      ]);
      // Forget worktree records whose directories are gone (e.g. a deleted data dir).
      await git(source, ["worktree", "prune"]);
      const live = await git(dir, ["rev-parse", "--git-dir"])
        .then(() => true)
        .catch(() => false);
      if (live) {
        // Move to the fetched head — but never over changes the author applied
        // here and hasn't pushed; those stay until pushed or discarded.
        const now = await inspectWorktree(dir, head, base);
        if (now.changes.length === 0 && now.ahead === 0) {
          await git(dir, ["reset", "--quiet", "--hard", `origin/${head}`]);
        }
      } else {
        await rm(dir, { recursive: true, force: true });
        await git(source, ["worktree", "add", "--quiet", "--detach", dir, `origin/${head}`]);
      }
      const previous = await bb.storage.kv.get<ReviewWorktree>(worktreeKey(ref));
      const worktree: ReviewWorktree = {
        path: dir,
        headRefName: head,
        baseRefName: base,
        refreshedAt: new Date().toISOString(),
        ...(await inspectWorktree(dir, head, base)),
        depsHash: previous?.depsHash ?? "",
        depsError: previous?.depsError ?? null,
      };
      Object.assign(worktree, await prefetchDeps(dir, worktree.depsHash));
      await bb.storage.kv.set(worktreeKey(ref), worktree);
      worktreeErrors.delete(prKey(ref));
      return worktree;
    } catch (cause) {
      bb.log.warn(`review worktree for ${prKey(ref)}: ${describe(cause)}`);
      worktreeErrors.set(prKey(ref), describe(cause));
      return null;
    }
  }

  /**
   * Download the workspace's dependencies here, in the plugin server, which has
   * your git/registry credentials (~/.netrc, SSH keys) that sandboxed workers
   * are deliberately denied. Workers then build and test offline from the
   * shared caches. Go modules for now; skipped when go.sum is unchanged.
   */
  async function prefetchDeps(dir: string, lastHash: string): Promise<{ depsHash: string; depsError: string | null }> {
    const { readFile } = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const sum = await readFile(join(dir, "go.sum"), "utf8").catch(() => null);
    const mod = await readFile(join(dir, "go.mod"), "utf8").catch(() => null);
    if (mod === null) return { depsHash: lastHash, depsError: null };
    const hash = createHash("sha1").update(`${mod}\n${sum ?? ""}`).digest("hex").slice(0, 16);
    if (hash === lastHash) return { depsHash: hash, depsError: null };
    try {
      await runLong("go", ["mod", "download"], dir, 5 * 60_000);
      return { depsHash: hash, depsError: null };
    } catch (cause) {
      bb.log.warn(`go mod download in ${dir}: ${describe(cause)}`);
      return { depsHash: "", depsError: describe(cause) };
    }
  }

  /** Remove the worktrees of PRs no longer in the list (merged/closed). */
  async function pruneWorktrees(prs: PrSummary[]): Promise<void> {
    const keep = new Set(prs.map((p) => worktreeDir(p)));
    for (const key of await bb.storage.kv.list("worktree:")) {
      const wt = await bb.storage.kv.get<ReviewWorktree>(key);
      if (wt === undefined) continue;
      if (keep.has(wt.path)) continue;
      try {
        const common = (await git(wt.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
        await git(dirname(common), ["worktree", "remove", "--force", wt.path]);
      } catch {
        await rm(wt.path, { recursive: true, force: true }).catch(() => undefined);
      }
      await bb.storage.kv.delete(key);
    }
  }

  function readCachedDetail(key: string): PrDetail | undefined {
    const hit = detailCache.get(key);
    if (hit !== undefined) return hit;
    try {
      const row = db.prepare("SELECT json FROM pr_details WHERE key = ?").get(key) as { json: string } | undefined;
      if (row === undefined) return undefined;
      const parsed = prDetailSchema.safeParse(JSON.parse(row.json));
      if (!parsed.success) return undefined;
      detailCache.set(key, parsed.data);
      return parsed.data;
    } catch (cause) {
      bb.log.warn(`detail cache read ${key}: ${describe(cause)}`);
      return undefined;
    }
  }

  function writeCachedDetail(key: string, detail: PrDetail): void {
    detailCache.set(key, detail);
    try {
      db.prepare("INSERT OR REPLACE INTO pr_details (key, json, fetched_at) VALUES (?, ?, ?)").run(
        key,
        JSON.stringify(detail),
        detail.fetchedAt,
      );
    } catch (cause) {
      bb.log.warn(`detail cache write ${key}: ${describe(cause)}`);
    }
  }

  function startDetailSync(ref: PrRef): void {
    const key = prKey(ref);
    if (syncing.has(key)) return;
    syncing.add(key);
    void (async () => {
      try {
        const detail = await fetchDetail(ref);
        writeCachedDetail(key, detail);
        syncing.delete(key);
        bb.realtime.publish(CHANGED, { key, kind: "detail" });
      } catch (cause) {
        syncing.delete(key);
        bb.realtime.publish(CHANGED, { key, kind: "error", message: describe(cause) });
      }
    })();
  }

  /** Runs started before models were recorded: resolve once from their worker threads. */
  async function backfillRunModels(ref: PrRef): Promise<void> {
    const state = await readState(ref);
    const r = state.review;
    const w = state.walkthrough;
    if (r !== undefined && (r.model ?? null) === null && r.threadId !== null) {
      const model = await resolveRunModel(r.threadId);
      if (model !== null) await mutateReview(ref, (x) => void (x.model = model));
    }
    if (w !== undefined && (w.model ?? null) === null && w.threadId !== null) {
      const model = await resolveRunModel(w.threadId);
      if (model !== null) await mutateWalkthrough(ref, (x) => void (x.model = model));
    }
  }

  /** Cached detail with current local item state merged in; fetches only when nothing is cached. */
  async function getDetail(ref: PrRef): Promise<PrDetail> {
    const key = prKey(ref);
    await backfillRunModels(ref);
    const cached = readCachedDetail(key);
    if (cached !== undefined) {
      const state = await readState(ref);
      return {
        ...cached,
        items: state.items,
        review: state.review ?? emptyReview(),
        walkthrough: state.walkthrough ?? emptyWalkthrough(),
        analysis: state.analysis ?? emptyAnalysis(),
      };
    }
    const detail = await fetchDetail(ref);
    writeCachedDetail(key, detail);
    return detail;
  }

  /** Drop cached details for PRs no longer in the list (merged/closed). */
  function pruneDetails(prs: PrSummary[]): void {
    const keep = new Set(prs.map((p) => prKey(p)));
    try {
      const rows = db.prepare("SELECT key FROM pr_details").all() as Array<{ key: string }>;
      for (const { key } of rows) {
        if (!keep.has(key)) {
          db.prepare("DELETE FROM pr_details WHERE key = ?").run(key);
          detailCache.delete(key);
        }
      }
    } catch (cause) {
      bb.log.warn(`detail cache prune: ${describe(cause)}`);
    }
    void pruneWorktrees(prs).catch((cause: unknown) => bb.log.warn(`worktree prune: ${describe(cause)}`));
  }

  /** Warm the detail cache for listed PRs so first click is instant. One at a time. */
  let prefetching = false;
  function prefetchDetails(prs: PrSummary[]): void {
    if (prefetching) return;
    prefetching = true;
    void (async () => {
      try {
        for (const pr of prs) {
          const ref = { owner: pr.owner, repo: pr.repo, number: pr.number };
          const cached = readCachedDetail(prKey(ref));
          // Fresh enough, or cached newer than the PR's last activity: skip.
          if (cached !== undefined && Date.parse(cached.fetchedAt) >= Date.parse(pr.updatedAt)) continue;
          try {
            writeCachedDetail(prKey(ref), await fetchDetail(ref));
            bb.realtime.publish(CHANGED, { key: prKey(ref), kind: "detail" });
          } catch (cause) {
            bb.log.warn(`prefetch ${prKey(ref)}: ${describe(cause)}`);
          }
        }
      } finally {
        prefetching = false;
      }
    })();
  }

  // ---- hidden worker threads (draft replies, proposed fixes) ----
  type EnvChoice = Parameters<typeof bb.sdk.threads.spawn>[0]["environment"];

  const WORKER_MODEL_KEY = "workerModel";
  async function readWorkerModel(): Promise<WorkerModel | null> {
    const raw = (await bb.storage.kv.get<unknown>(WORKER_MODEL_KEY)) ?? null;
    const parsed = workerModelSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  /** The provider/model/reasoning a thread actually runs on, as BB resolved it. */
  async function resolveRunModel(threadId: string): Promise<RunModel | null> {
    try {
      const [thread, opts] = await Promise.all([
        bb.sdk.threads.get({ threadId }),
        bb.sdk.threads.defaultExecutionOptions({ threadId }),
      ]);
      if (opts === null) return null;
      return { providerId: thread.providerId, model: opts.model, reasoningLevel: opts.reasoningLevel };
    } catch (cause) {
      bb.log.warn(`resolve model for ${threadId}: ${describe(cause)}`);
      return null;
    }
  }

  /** What a worker would run on with no explicit selection: the first project's defaults. */
  async function fallbackWorkerModel(): Promise<WorkerModel | null> {
    const projects = (await bb.sdk.projects.list({ includePersonal: true }).catch(() => [])) as Array<{ id: string }>;
    for (const p of projects) {
      try {
        const d = await bb.sdk.projects.defaultExecutionOptions({ projectId: p.id });
        if (d !== null) return { providerId: d.providerId, model: d.model, reasoningLevel: d.reasoningLevel, serviceTier: d.serviceTier };
      } catch {
        /* try next */
      }
    }
    return null;
  }

  async function spawnWorker(title: string, prompt: string, metadata: Record<string, string>): Promise<string> {
    // Prefer a project whose checkout contains the repo; fall back to any
    // project / the personal workspace. The prompt always names the absolute
    // repo path, so where the worker runs only affects file access defaults.
    const projects = (await bb.sdk.projects.list({ includePersonal: true }).catch(() => [])) as Array<{
      id: string;
      name?: string;
    }>;
    const candidates: Array<{ projectId: string; environment: EnvChoice }> = [];
    for (const p of projects) {
      candidates.push({ projectId: p.id, environment: { type: "host", workspace: { type: "personal" } } as EnvChoice });
      candidates.push({ projectId: p.id, environment: { type: "project-default" } as EnvChoice });
    }
    let lastError: unknown = new Error("No BB projects available to run a worker thread in.");
    for (const candidate of candidates) {
      try {
        const selection = await readWorkerModel();
        const spawned = await bb.sdk.threads.spawn({
          projectId: candidate.projectId,
          environment: candidate.environment,
          title,
          prompt,
          visibility: "hidden",
          pluginMetadata: metadata,
          ...(selection === null
            ? {}
            : {
                providerId: selection.providerId,
                model: selection.model,
                reasoningLevel: selection.reasoningLevel as never,
                ...(selection.serviceTier === undefined ? {} : { serviceTier: selection.serviceTier }),
              }),
        });
        return spawned.id;
      } catch (cause) {
        lastError = cause;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  function threadContextText(detail: PrDetail, item: string): string {
    if (item.startsWith("f:")) {
      const id = item.slice(2);
      const f = detail.review.findings.find((x) => x.id === id);
      if (f === undefined) throw new Error("Review finding not found on this PR.");
      return [
        `Your own review finding (severity: ${f.severity}) at ${f.path}${f.line === null ? "" : `:${f.line}`}: ${f.title}`,
        f.body,
      ].join("\n\n");
    }
    if (item.startsWith("ic:")) {
      const id = Number(item.slice(3));
      const c = detail.issueComments.find((x) => x.id === id);
      if (c === undefined) throw new Error("Comment not found on this PR.");
      return `Top-level PR comment by ${c.author} (${c.createdAt}):\n${c.body}`;
    }
    const t = detail.threads.find((x) => x.id === item);
    if (t === undefined) throw new Error("Review thread not found on this PR.");
    const chain = t.comments.map((c) => `${c.author} (${c.createdAt}): ${c.body}`).join("\n\n");
    return [
      `Review comment thread on ${t.path}${t.line === null ? "" : ` line ${t.line}`}${t.isOutdated ? " (outdated)" : ""}.`,
      t.diffHunk === "" ? null : `Diff hunk under review:\n\`\`\`\n${t.diffHunk}\n\`\`\``,
      `Thread:\n${chain}`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
  }

  /**
   * Where the worker reads code. With a worktree, that is the PR head; the
   * working checkout is then mentioned only so the worker does not read from
   * it. Without one, the checkout is a read-only fallback.
   */
  function prContextText(detail: PrDetail, worktree: ReviewWorktree | null): string {
    const s = detail.summary;
    const where: string[] = [];
    if (worktree !== null) {
      const local = worktree.changes.length > 0 || worktree.ahead > 0;
      where.push(
        `The PR WORKSPACE is ${JSON.stringify(worktree.path)}: the PR head (${worktree.headRefName} at ${worktree.headSha.slice(0, 12)}, fetched ${worktree.refreshedAt}). It is the ONE copy of this PR's code that every review, discussion, and fix in the PR panel shares — read code there, generate patches against it, and run builds or tests there. Never copy the repo or create another clone, worktree, or scratch copy of it, and never read PR code from anywhere else. The base branch is \`origin/${worktree.baseRefName}\`, so \`git -C ${worktree.path} diff origin/${worktree.baseRefName}...HEAD\` is the PR's pushed diff.` +
          (local
            ? ` It also holds ${worktree.changes.length} changed path(s)${worktree.ahead > 0 ? ` and ${worktree.ahead} local commit(s)` : ""} the author applied from the panel and hasn't pushed yet (\`git -C ${worktree.path} status\`, \`git -C ${worktree.path} diff HEAD\`) — treat them as part of the current code.`
            : "") +
          (worktree.behind ? ` NOTE: the PR head on GitHub has moved past what these local changes sit on (origin/${worktree.headRefName} is ${worktree.upstreamSha.slice(0, 12)}); mention it if it matters.` : "") +
          ` Don't edit files or run git write commands in it unless the author explicitly asks you to in a discussion; patches go through ghpr_publish_fix and the author applies them.` +
          (worktree.depsHash !== ""
            ? ` Its Go dependencies (including private ones, such as generated proto packages from a private registry) are already downloaded into the module cache (\`go env GOMODCACHE\`), so never fetch modules yourself — your sandbox can't reach private registries. Build and test offline: \`GOPROXY=off GOFLAGS=-mod=mod GOCACHE=$TMPDIR/gocache go build ./...\` (same env for go vet / go test). To read a dependency's code or generated types (e.g. proto field names and JSON tags), read it in the module cache; \`go list -m -f '{{.Dir}}' <module>\` prints its directory.`
            : worktree.depsError !== null
              ? ` Downloading its dependencies failed (${worktree.depsError.split("\n")[0]}), so private modules may be missing; say so rather than guessing at their contents.`
              : "") +
          (detail.checkout !== null
            ? ` Other repos (e.g. API proto sources) are cloned next to it under ${JSON.stringify(dirname(detail.checkout.path))}; they may be behind, so for the exact version this PR builds against prefer the module cache.`
            : ""),
      );
    }
    if (detail.checkout !== null) {
      const c = detail.checkout;
      if (worktree === null) {
        where.push(
          `The repo is checked out locally at ${JSON.stringify(c.path)} (currently on branch ${c.branch ?? "?"}; the PR branch is ${s.headRefName}). The PR head could not be fetched into a separate worktree, so read code there (read only: never edit it or run git write commands in it), but for any file that may differ from the PR trust \`gh pr diff\` and \`gh api repos/${s.owner}/${s.repo}/contents/<path>?ref=${s.headRefName} -H "Accept: application/vnd.github.raw"\` over the files on disk.`,
        );
      } else {
        where.push(
          `The user's own working checkout at ${JSON.stringify(c.path)} is on branch ${c.branch ?? "?"}; it may be behind the PR or on another branch, so do not read PR code from it.`,
        );
      }
    }
    if (where.length === 0) {
      where.push("No local checkout was found for this repo; work from the diff context given here and `gh` reads only.");
    }
    return [
      `PR: ${prKey(s)} — ${s.title} (${s.headRefName} -> ${s.baseRefName})`,
      `PR description:\n${detail.body === "" ? "(none)" : detail.body.slice(0, 4000)}`,
      ...where,
    ].join("\n\n");
  }

  async function startDraft(ref: PrRef, item: string, guidance: string): Promise<ItemState> {
    const detail = await getDetail(ref);
    const worktree = await ensureWorktree(ref, detail.summary);
    const { replyVoice } = await settings.get();
    const key = prKey(ref);
    const prompt = [
      `You are drafting the PR author's reply to a review comment on GitHub PR ${key}.`,
      prContextText(detail, worktree),
      threadContextText(detail, item),
      guidance.trim() === "" ? null : `Guidance from the author: ${guidance.trim()}`,
      `Voice: ${replyVoice}`,
      `Decide whether the reviewer is right by reading the actual code. Write the reply in PAST TENSE, as the author posts it after addressing the comment: if the comment was right, state briefly what was right about it and what was done to address it ("Good catch — added the nil check before the dereference."); if it is a question, answer it precisely; if you disagree, say what the comment missed and that it was kept as-is, with evidence. Never promise future work ("will fix", "going to"). Then publish the reply with the ghpr_publish_draft tool (item ${JSON.stringify(item)}), reply here with one line, and stop. The author reads the draft in the PR panel, edits it, and posts it themself — never post to GitHub.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    const threadId = await spawnWorker(`Draft reply: ${key}`, prompt, {
      ghprKind: "draft",
      ghprPr: key,
      ghprItem: item,
    });
    return mutateItem(ref, item, (it) => {
      it.draftStatus = "pending";
      it.draftThreadId = threadId;
    });
  }

  async function startFix(ref: PrRef, item: string, guidance: string): Promise<ItemState> {
    const detail = await getDetail(ref);
    if (detail.checkout === null) {
      throw new Error(`No local checkout for ${ref.owner}/${ref.repo} under the configured repos directory.`);
    }
    const worktree = await requireWorktree(ref, detail.summary);
    const key = prKey(ref);
    const codeDir = worktree.path;
    const prompt = [
      `You are proposing the code change that addresses one review comment on GitHub PR ${key}.`,
      prContextText(detail, worktree),
      threadContextText(detail, item),
      guidance.trim() === "" ? null : `Guidance from the author: ${guidance.trim()}`,
      `Work READ-ONLY: never edit, create, or delete files, and never run git write commands. Read the code at ${JSON.stringify(codeDir)}, decide the minimal change that addresses the comment, and produce one unified diff against the files as they are on disk there (standard \`diff --git a/... b/...\` format with a diff --git line per file, paths relative to the repo root). Verify it applies by writing it to a file under $TMPDIR and running \`git -C ${codeDir} apply --check <file>\` — that command does not modify anything. Don't copy the repo anywhere to test the patch; the author applies it to the workspace from the panel, and tests can run there afterwards. Then publish it with the ghpr_publish_fix tool, including "notes": one inline note per meaningful change — { path, startLine, endLine, note } with line numbers on the NEW (patched) side of that file's hunk, saying in one or two sentences what that change does and why, like a code-review comment on those lines — (item ${JSON.stringify(item)}): a two-to-four-sentence summary of what the change does and why, plus the patch. Reply here with one line and stop. The author previews the patch in the PR panel and applies it from there.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    const threadId = await spawnWorker(`Propose fix: ${key}`, prompt, {
      ghprKind: "fix",
      ghprPr: key,
      ghprItem: item,
    });
    return mutateItem(ref, item, (it) => {
      it.fix = { status: "pending", summary: "", patch: "", notes: [], error: null, threadId, appliedAt: null, pushedAt: null, conflict: null, acceptedAt: null, stage: null };
    });
  }

  /** Open (or reuse) the persistent discussion thread for one comment. */
  async function openDiscussion(ref: PrRef, item: string): Promise<string> {
    const state = await readState(ref);
    const existing = state.items[item]?.discussThreadId ?? null;
    if (existing !== null) {
      try {
        await bb.sdk.threads.get({ threadId: existing });
        return existing;
      } catch {
        /* deleted — spawn a fresh one */
      }
    }
    const detail = await getDetail(ref);
    const worktree = await ensureWorktree(ref, detail.summary);
    const key = prKey(ref);
    const isFinding = item.startsWith("f:");
    const prompt = [
      isFinding
        ? `You are the reviewer's standing discussion partner for ONE finding of their review of GitHub PR ${key} (they are reviewing someone else's PR). This conversation is shown in a pane next to the finding and persists; the reviewer will come back to it.`
        : `You are the PR author's standing discussion partner for ONE review comment on GitHub PR ${key}. This conversation is shown in a pane next to the comment and persists; the author will come back to it.`,
      prContextText(detail, worktree),
      threadContextText(detail, item),
      isFinding
        ? `Open by walking through the finding: the relevant code (read it at the PR head named above; \`gh pr diff ${detail.summary.number} --repo ${ref.owner}/${ref.repo}\` gives the changed lines), how confident you are the finding is real, what the counter-arguments are, and how severe it actually is. Keep the opening under ~300 words, specific, with file:line references.`
        : `Open by explaining the comment: what the reviewer is asking for, the relevant code (read it at the PR head named above), whether the comment is right, and the realistic options with their trade-offs. Keep the opening under ~300 words, specific, with file:line references.`,
      isFinding
        ? `Then discuss: answer follow-up questions and take the reviewer's own ideas seriously. When the reviewer asks for the comment to be drafted, publish it with ghpr_update_finding (item ${JSON.stringify(item)}, "comment") — a concise review comment in the reviewer's voice (direct, specific, question when unsure, "[nit]" prefix for nits). When the discussion changes where the comment belongs, also pass "target" { path, startLine, endLine } (head-side lines in the PR diff); when it changes how serious the finding is or what it is about, update priority, severity, title, explanation, or refs too; when it changes the proposed fix, update "fix" (and "suggestion" — exact replacement lines for a local fix in the diff, or null). When the reviewer asks to see the fix as code, publish it as a preview with ghpr_publish_fix (item ${JSON.stringify(item)}): a unified diff against the PR workspace (a diff --git line per file), verified with \`git apply --check\` there, with "notes" on its changed lines — it shows in the finding's Proposed fix tab and is never applied. Changes land on the finding card, where the reviewer edits and posts it (or updates the already-posted comment); never post to GitHub yourself, and never edit files.`
        : `Then discuss: answer follow-up questions and take the author's own ideas seriously. When the author asks for a reply draft, publish it with ghpr_publish_draft (item ${JSON.stringify(item)}) — written in PAST TENSE as posted after the comment was addressed (what was right or wrong about it and what was done), never promising future work. It lands in the comment's reply box in the PR panel, where the author edits and posts it; never post to GitHub yourself. When the author asks for a proposed code change — or asks you to revise the fix already shown on the card — publish a unified diff with ghpr_publish_fix (item ${JSON.stringify(item)}), generated against and verified with \`git apply --check\` in the PR workspace named above (a diff --git line per file), with "notes" — one inline note per meaningful change on the new side of the patch saying what it does and why; publishing replaces the card's current proposed fix. Never copy the repo elsewhere to try things. Only edit files directly — and then only in the PR workspace — when the author explicitly asks you to in this conversation.`,
    ].join("\n\n");
    const threadId = await spawnWorker(`Discuss: ${key} ${isFinding ? "finding" : item.startsWith("ic:") ? "comment" : "thread"}`, prompt, {
      ghprKind: "discuss",
      ghprPr: key,
      ghprItem: item,
    });
    await mutateItem(ref, item, (it) => {
      it.discussThreadId = threadId;
    });
    return threadId;
  }

  function parseKey(key: string): PrRef {
    const m = key.match(/^([^/]+)\/([^#]+)#(\d+)$/);
    if (m === null) throw new Error(`Bad PR key ${key}`);
    return { owner: m[1], repo: m[2], number: Number(m[3]) };
  }

  // ---- reviewer side: run a review round, post findings as PR comments ----

  async function startReview(ref: PrRef, guidance: string): Promise<ReviewState> {
    const detail = await getDetail(ref);
    const { reviewInstructions } = await settings.get();
    const key = prKey(ref);
    const claimed = await mutateReview(ref, (r) => {
      if (r.status === "running") return false;
      r.round += 1;
      r.status = "running";
      r.threadId = null;
      r.startedAt = new Date().toISOString();
      r.finishedAt = null;
      r.error = null;
      // Keep what you already posted or dismissed; a new round replaces open findings.
      r.findings = r.findings.filter((f) => f.status !== "open");
      return true;
    });
    if (!claimed) return (await readState(ref)).review ?? emptyReview();
    const worktree = await ensureWorktree(ref, detail.summary);
    const codeDir = worktree?.path ?? detail.checkout?.path ?? null;
    // Review depth follows the PR's risk: lighter for low, deeper for high.
    const risk = await readRisk(ref);
    const effort = risk?.level === "high" ? "xhigh" : risk?.level === "low" ? "medium" : "high";
    const prompt = [
      `You are reviewing GitHub PR ${key} on behalf of the reviewer (they were asked to review it; they make the final call on every finding).`,
      prContextText(detail, worktree),
      `Run the review with the code-review skill: invoke the Skill tool with skill "code-review" and args "${effort} https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number} --max-findings 20"${codeDir === null ? "" : `, working from the ${worktree === null ? "checkout" : "PR-head worktree"} directory ${JSON.stringify(codeDir)}`}, and follow it to completion (it fetches the PR diff itself and verifies findings). Only if that skill is unavailable in this session, review manually: get the diff with \`gh pr diff ${ref.number} --repo ${ref.owner}/${ref.repo}\`, hunt for real bugs the change introduces, and verify every suspicion against the actual code.`,
      `Map every finding the skill reports to the panel — do not add findings the skill did not report, and do not drop any it kept. For each:
- severity (the kind): the skill's "important" → "bug"; "pre_existing" → "question" (say it is pre-existing in the comment); "nit" → "nit" (prefix its comment with "[nit]").
- confidence: the skill's verify verdict CONFIRMED → "confirmed"; PLAUSIBLE (or no verify pass) → "plausible".
- priority — impact IF the finding is real: "critical" = data loss or corruption, security hole, crash or outage on a common path, a broken deploy or migration; "high" = wrong results or behavior on a realistic path, resource leaks, broken API contract; "medium" = edge-case misbehavior, missing handling on an unlikely path, a pre-existing issue this change makes worse; "low" = nits and minor issues with little user-visible effect.
- failureScenario: the skill's concrete inputs/state → wrong output or crash, verbatim or tightened.
- refs: 1–5 code locations the reviewer must look at to understand the finding, each { path, startLine, endLine, note }, with line numbers in the file AS OF THE PR HEAD (check with \`gh api repos/${ref.owner}/${ref.repo}/contents/<path>?ref=${detail.summary.headRefName} -H "Accept: application/vnd.github.raw"\` when unsure). First the exact lines where the issue is; then the related context — e.g. for a column-width bug, the migration defining the column AND the code that writes it; for a race, both sides. Keep each range tight (1–15 lines). "note" is a one-or-two-sentence inline annotation saying what to see at that spot, written like a code-review comment on those lines.`,
      guidance.trim() === "" ? null : `Guidance from the reviewer for this round: ${guidance.trim()}`,
      reviewInstructions.trim() === "" ? null : `Standing review instructions: ${reviewInstructions.trim()}`,
      `Publish with ONE ghpr_report_findings call — the PR panel, NOT ReportFindings or prose (an empty list is a valid, good result). For each finding also give: path and the head-side line from the diff; a short title; an explanation for the reviewer (why it's a problem, with evidence); "fix" — the proposed fix, concrete enough to act on: what to change, where, and how (1–4 sentences, or a short code snippet in a fenced block), the smallest change that resolves it, verified against the surrounding code (names, types, and callers that exist); "suggestion" — ONLY when the fix is a local edit of a few consecutive lines that are in the PR diff on the head side: { path, startLine, endLine, replacement } where replacement is the exact new text for lines startLine..endLine (whole lines, indentation preserved, no fence) so GitHub can apply it in one click, otherwise null; and "comment" — the review comment ready to post, in the reviewer's voice: direct, specific, concise, phrased as a question when confidence is "plausible", that states the problem AND the proposed fix (e.g. ending "Suggest: …"; leave the code itself to the suggestion when there is one). After the tool call reply here with one line and stop; the reviewer triages everything in the PR panel.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    try {
      const threadId = await spawnWorker(`Review: ${key}`, prompt, { ghprKind: "review", ghprPr: key });
      const model = await resolveRunModel(threadId);
      await mutateReview(ref, (r) => {
        r.threadId = threadId;
        r.model = model;
      });
    } catch (cause) {
      await mutateReview(ref, (r) => {
        r.status = "failed";
        r.error = describe(cause);
        r.finishedAt = new Date().toISOString();
      });
      throw cause;
    }
    return (await readState(ref)).review ?? emptyReview();
  }

  /** Fill in "where to look" locations for findings that have none (rounds from before refs existed). */
  /** Review comments others left: unresolved review threads plus top-level comments not by the PR author. */
  function commentItems(detail: PrDetail): Array<{ item: string; text: string }> {
    const out: Array<{ item: string; text: string }> = [];
    for (const t of detail.threads) {
      if (t.isResolved) continue;
      out.push({ item: t.id, text: threadContextText(detail, t.id) });
    }
    for (const c of detail.issueComments) {
      if (c.author === detail.author) continue;
      out.push({ item: `ic:${c.id}`, text: threadContextText(detail, `ic:${c.id}`) });
    }
    return out;
  }

  /** Rank and explain the review comments on a PR, with the code locations each one is about. */
  async function startAnalysis(ref: PrRef): Promise<AnalysisState> {
    const detail = await getDetail(ref);
    if (detail.analysis.status === "running") return detail.analysis;
    const items = commentItems(detail);
    if (items.length === 0) return detail.analysis;
    const key = prKey(ref);
    const worktree = await ensureWorktree(ref, detail.summary);
    const list = items.map((x) => `### item ${JSON.stringify(x.item)}\n${x.text.slice(0, 4000)}`).join("\n\n");
    const prompt = [
      `Analyze the review comments on GitHub PR ${key} for its author, so they can work through them in priority order.`,
      prContextText(detail, worktree),
      `Comments:\n\n${list}`,
      `For EVERY item, read the code it is about and give:
- priority — how much it matters if left as is: "critical" = data loss/corruption, security, crash or outage on a common path, broken deploy/migration; "high" = wrong behavior on a realistic path, resource leak, broken API contract; "medium" = edge-case misbehavior, missing handling on an unlikely path, maintainability that will bite; "low" = nits and style.
- severity (the kind): "bug" (the reviewer reports a defect), "question" (they ask or want justification), "nit".
- verdict: "agree" (reviewer is right), "partly", or "disagree" (the code is fine as is) — judged against the actual code.
- title: one line saying what the reviewer wants, in plain words.
- explanation: 2–6 sentences of markdown for the author: what is being asked, whether the reviewer is right and why (cite the code), and what to do about it.
- refs: 1–5 code locations { path, startLine, endLine, note } with line numbers in the file AS OF THE PR HEAD — the exact lines the comment is about first, then the related context needed to judge it. Keep ranges tight (1–15 lines); "note" is a one-or-two-sentence inline annotation of what to see there.`,
      `Publish all items with ONE ghpr_set_assessments call, reply here with one line, and stop. Never edit files or post to GitHub.`,
    ].join("\n\n");
    await mutateAnalysis(ref, (a) => {
      a.status = "running";
      a.error = null;
      a.finishedAt = null;
    });
    try {
      const threadId = await spawnWorker(`Analyze comments: ${key}`, prompt, { ghprKind: "assess", ghprPr: key });
      await mutateAnalysis(ref, (a) => void (a.threadId = threadId));
    } catch (cause) {
      await mutateAnalysis(ref, (a) => {
        a.status = "failed";
        a.error = describe(cause);
      });
      throw cause;
    }
    return (await readState(ref)).analysis ?? emptyAnalysis();
  }

  /** Add per-change notes to an existing proposed fix, without changing the patch. */
  async function startAnnotate(ref: PrRef, item: string): Promise<void> {
    const detail = await getDetail(ref);
    const fix = detail.items[item]?.fix ?? null;
    if (fix === null || fix.patch === "") throw new Error("No proposed fix on this comment.");
    const key = prKey(ref);
    const worktree = await ensureWorktree(ref, detail.summary);
    const prompt = [
      `A fix was proposed for one review comment on GitHub PR ${key}. Explain it change by change.`,
      prContextText(detail, worktree),
      threadContextText(detail, item),
      `Fix summary: ${fix.summary}`,
      `The patch (do NOT change it):\n\n\`\`\`diff\n${fix.patch.slice(0, 60_000)}\n\`\`\``,
      `Publish with ONE ghpr_publish_fix_notes call (item ${JSON.stringify(item)}): one inline note per meaningful change — { path, startLine, endLine, note } with line numbers on the NEW (patched) side of that file's hunk (count from the hunk header's +start), saying in one or two sentences what that change does and why, like a code-review comment on those lines. Then reply with one line and stop. Never edit files or post to GitHub.`,
    ].join("\n\n");
    await spawnWorker(`Explain fix: ${key}`, prompt, { ghprKind: "annotate", ghprPr: key, ghprItem: item });
  }

  /** Ask an item's discussion thread to rewrite the comment (and its position) from where the conversation ended up. */
  async function syncFromDiscussion(ref: PrRef, item: string): Promise<ItemState> {
    const state = await readState(ref);
    const threadId = state.items[item]?.discussThreadId ?? null;
    if (threadId === null) throw new Error("Start a discussion on this comment first.");
    const isFinding = item.startsWith("f:");
    const text = isFinding
      ? `Update this finding's review comment so it reflects where our discussion has ended up. Call ghpr_update_finding (item ${JSON.stringify(item)}) with "comment" — the comment ready to post, in the reviewer's voice — and, if the discussion moved where it belongs, "target" { path, startLine, endLine } on head-side lines of the PR diff. Also update "fix" (and "suggestion": exact replacement lines for a local fix in the diff, or null) to the fix we converged on, and priority, severity, title, or explanation if our conclusions changed them. If ghpr_update_finding isn't available to you, publish the comment with ghpr_publish_draft instead and say which lines it should attach to. Then reply with one line saying what changed.`
      : `Draft my reply to this comment so it reflects where our discussion has ended up: call ghpr_publish_draft (item ${JSON.stringify(item)}) with the reply in past tense — what was right or wrong about the comment and what was done. Then reply with one line saying what changed.`;
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
    return mutateItem(ref, item, (it) => {
      it.draftStatus = "pending";
      it.draftThreadId = threadId;
    });
  }

  async function startLocate(ref: PrRef): Promise<ReviewState> {
    const detail = await getDetail(ref);
    const key = prKey(ref);
    const missing = detail.review.findings.filter((f) => (f.refs ?? []).length === 0 && f.status !== "dismissed");
    if (missing.length === 0 || detail.review.locating === true) return detail.review;
    const list = missing
      .map((f) => `- findingId ${JSON.stringify(f.id)}: [${f.priority}] ${f.title} — flagged at ${f.path}${f.line === null ? "" : `:${f.line}`}\n  ${f.body.replace(/\s+/g, " ").slice(0, 1200)}`)
      .join("\n");
    const worktree = await ensureWorktree(ref, detail.summary);
    const prompt = [
      `For each review finding below on GitHub PR ${key}, find the code locations a reviewer must look at to understand it.`,
      prContextText(detail, worktree),
      `Findings:\n${list}`,
      `For each finding give 1–5 locations { path, startLine, endLine, note } with line numbers in the file AS OF THE PR HEAD — read files with \`gh api repos/${ref.owner}/${ref.repo}/contents/<path>?ref=${detail.summary.headRefName} -H "Accept: application/vnd.github.raw"\` and get the diff with \`gh pr diff ${ref.number} --repo ${ref.owner}/${ref.repo}\`. First the exact lines of the issue; then the related context the finding depends on — e.g. a column-width mismatch needs BOTH migrations defining the columns and the code that copies between them. Keep ranges tight (1–15 lines). "note" is a one-or-two-sentence inline annotation of what to see there, like a code-review comment on those lines.`,
      `Publish all of them with ONE ghpr_set_finding_refs call, reply here with one line, and stop. Never edit files or post to GitHub.`,
    ].join("\n\n");
    await mutateReview(ref, (r) => {
      r.locating = true;
    });
    try {
      const threadId = await spawnWorker(`Locate findings: ${key}`, prompt, { ghprKind: "locate", ghprPr: key });
      await mutateReview(ref, (r) => {
        r.locateThreadId = threadId;
      });
    } catch (cause) {
      await mutateReview(ref, (r) => {
        r.locating = false;
      });
      throw cause;
    }
    return (await readState(ref)).review ?? emptyReview();
  }

  /** Propose a fix for every open finding that doesn't have one yet (findings from before fixes existed). */
  /** Discussions (if enabled) and fix code for findings that are worth acting on. */
  async function followUpFindings(ref: PrRef, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const state = await readState(ref);
    const findings = (state.review?.findings ?? []).filter((f) => ids.includes(f.id) && f.status !== "dismissed");
    const { autoDiscuss } = await settings.get();
    if (autoDiscuss) {
      const ordered = findings
        .filter((f) => (state.items[`f:${f.id}`]?.discussThreadId ?? null) === null)
        .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
      enqueueDiscussions(ref, ordered.map((f) => `f:${f.id}`));
    }
    if (findings.length > 0) void startSuggest(ref).catch((c: unknown) => bb.log.warn(`fix previews: ${describe(c)}`));
  }

  /** Check the findings the review couldn't confirm: prove each from the code, or refute it. */
  async function startVerify(ref: PrRef, ids: string[] | null = null): Promise<ReviewState> {
    const detail = await getDetail(ref);
    const key = prKey(ref);
    const targets = detail.review.findings.filter((f) =>
      ids !== null ? ids.includes(f.id) : f.status === "open" && f.confidence !== "confirmed" && (f.verification ?? null) === null,
    );
    if (targets.length === 0 || detail.review.verifying === true) return detail.review;
    const list = targets
      .map(
        (f) =>
          `- findingId ${JSON.stringify(f.id)}: [${f.priority}] ${f.title} — at ${f.path}${f.line === null ? "" : `:${f.line}`}\n  Claim: ${f.body.replace(/\s+/g, " ").slice(0, 1500)}${f.scenario === null ? "" : `\n  Failure scenario: ${f.scenario.replace(/\s+/g, " ").slice(0, 600)}`}`,
      )
      .join("\n");
    const worktree = await ensureWorktree(ref, detail.summary);
    const prompt = [
      `Verify the review findings below on GitHub PR ${key}. The review flagged them but could not confirm them; the reviewer only wants to raise issues that actually exist. Be a skeptic: try hard to disprove each one, and confirm it only with concrete evidence.`,
      prContextText(detail, worktree),
      `Findings to verify:\n${list}`,
      `For each: trace the real code path the claim depends on (callers, types, error handling, config, migrations, what the caller actually passes), check whether existing guards, invariants, or tests already prevent it, and where it helps run the existing tests or a build in the workspace. Decide:
- "confirmed": you can show the failure happens — cite the exact lines and the sequence of events (and any test or command output).
- "refuted": it can't happen — cite what prevents it (the guard, the invariant, the caller that never passes that value, the test that covers it).
- "uncertain": only if the answer truly depends on something outside this repo (runtime config, another service's behavior) — say exactly what would settle it.
Evidence: 2–5 sentences with file:line references. Don't edit files.`,
      `Publish all verdicts with ONE ghpr_set_verifications call, reply here with one line, and stop. Never post to GitHub.`,
    ].join("\n\n");
    await mutateReview(ref, (r) => {
      r.verifying = true;
    });
    try {
      const threadId = await spawnWorker(`Verify findings: ${key}`, prompt, { ghprKind: "verify", ghprPr: key });
      await mutateReview(ref, (r) => {
        r.verifyThreadId = threadId;
      });
    } catch (cause) {
      await mutateReview(ref, (r) => {
        r.verifying = false;
      });
      throw cause;
    }
    return (await readState(ref)).review ?? emptyReview();
  }

  async function startSuggest(ref: PrRef, ids: string[] | null = null): Promise<ReviewState> {
    const detail = await getDetail(ref);
    const key = prKey(ref);
    const hasCode = (id: string) => {
      const fx = detail.items[`f:${id}`]?.fix ?? null;
      return fx !== null && fx.status !== "failed" && fx.patch.trim() !== "";
    };
    const awaitingCheck = (f: ReviewState["findings"][number]) => f.confidence !== "confirmed" && (f.verification ?? null) === null;
    const missing = detail.review.findings.filter((f) =>
      ids !== null ? ids.includes(f.id) : f.status !== "dismissed" && !hasCode(f.id) && !awaitingCheck(f),
    );
    if (missing.length === 0 || detail.review.suggesting === true) return detail.review;
    const list = missing
      .map(
        (f) =>
          `- findingId ${JSON.stringify(f.id)}: [${f.priority}] ${f.title} — at ${f.path}${f.line === null ? "" : `:${f.line}`}\n  Problem: ${f.body.replace(/\s+/g, " ").slice(0, 1500)}${(f.fix ?? null) !== null ? `\n  Fix so far: ${(f.fix ?? "").replace(/\s+/g, " ").slice(0, 800)}` : ""}`,
      )
      .join("\n");
    const worktree = await ensureWorktree(ref, detail.summary);
    const codeDir = worktree?.path ?? detail.checkout?.path ?? null;
    const prompt = [
      `Write the fix, as code, for each review finding below on GitHub PR ${key}, so the reviewer can see exactly what would change and why. Nothing is applied anywhere; these are previews shown beside the review.`,
      prContextText(detail, worktree),
      `Findings:\n${list}`,
      `For each finding give:
- "fix": 1–3 sentences — what the change is and why it resolves the problem (keep any "Fix so far" unless the code shows it's wrong).
- "patch": a unified diff against the PR workspace${codeDir === null ? "" : ` ${JSON.stringify(codeDir)}`} (a \`diff --git a/<path> b/<path>\` line per file, paths from the repo root): the smallest change that resolves the finding, touching every file it needs. Verify it applies: write it under $TMPDIR and run \`git -C ${codeDir ?? "<workspace>"} apply --check <file>\` (modifies nothing). Don't edit files.
- "notes": one per meaningful hunk — { path, startLine, endLine, note } on the NEW side of the patch — saying what that change does AND how it addresses the problem (e.g. "Checks the network's contract before revoking, so a caller who can only write their own contract can't delete another's enrollment").
- "suggestion": ONLY when the whole fix is a local edit of a few consecutive head-side lines in the PR diff: { path, startLine, endLine, replacement } with the exact new text of those lines (indentation preserved, no fence); otherwise null.
If on reflection a finding isn't a real problem, say so in "fix" and leave patch empty.`,
      `Publish everything with ONE ghpr_set_finding_fixes call (patches that don't apply are rejected with the reason — fix them and call again for those), reply here with one line, and stop. Never edit files or post to GitHub.`,
    ].join("\n\n");
    await mutateReview(ref, (r) => {
      r.suggesting = true;
    });
    try {
      const threadId = await spawnWorker(`Propose fixes: ${key}`, prompt, { ghprKind: "suggest", ghprPr: key });
      await mutateReview(ref, (r) => {
        r.suggestThreadId = threadId;
      });
    } catch (cause) {
      await mutateReview(ref, (r) => {
        r.suggesting = false;
      });
      throw cause;
    }
    return (await readState(ref)).review ?? emptyReview();
  }

  // ---- walkthrough: a ground-up guided tour of the PR ----

  async function startWalkthrough(ref: PrRef): Promise<Walkthrough> {
    const detail = await getDetail(ref);
    const key = prKey(ref);
    const claimed = await mutateWalkthrough(ref, (w) => {
      if (w.status === "running") return false;
      w.status = "running";
      w.threadId = null;
      w.startedAt = new Date().toISOString();
      w.finishedAt = null;
      w.error = null;
      return true;
    });
    if (!claimed) return (await readState(ref)).walkthrough ?? emptyWalkthrough();
    const worktree = await ensureWorktree(ref, detail.summary);
    const prompt = [
      `Build a ground-up walkthrough of GitHub PR ${key} for its reviewer: an ordered tour that builds the context needed to understand the change, starting from the existing code it builds on and ending at the new behavior.`,
      prContextText(detail, worktree),
      worktree === null
        ? `Get the authoritative diff with \`gh pr diff ${ref.number} --repo ${ref.owner}/${ref.repo}\`; read the surrounding pre-existing code in the checkout (note it may be on a different branch — prefer \`git -C <checkout> show origin/${detail.summary.baseRefName}:<path>\` or the files as they are for pre-existing context).`
        : `Get the authoritative diff with \`gh pr diff ${ref.number} --repo ${ref.owner}/${ref.repo}\` (or \`git diff origin/${detail.summary.baseRefName}...HEAD\` in the worktree); read the surrounding pre-existing code in the PR-head worktree named above.`,
      `Format: a slide deck the reviewer clicks through, 6–12 slides, that BUILDS UP understanding from the ground up. Slide 1 is the big picture: what problem the PR solves and the existing system it lands in (as it was before the PR). Each following slide adds exactly ONE new concept on top of what earlier slides established — the data model it builds on, where requests enter, the new component, how the pieces connect, the tricky part — and never relies on something not yet introduced. The last slide is the full picture plus edge cases, tests, and what deserves the reviewer's scrutiny.`,
      `Each slide has: "title" (short); "takeaway" (one sentence, the key idea to remember); "body" (markdown, plain language, 2–6 sentences or a few bullets, say WHY the piece exists and how it relates to the previous slide); "diagram" (see below); and 0–2 code "sections" kept short (≤ 40 lines each, just the lines that matter). A section is { path, kind, code, startLine }: kind "context" = PRE-EXISTING code shown for understanding — pass the plain source text exactly as in the file with its real starting line number; kind "added" = code THIS PR changes — pass a unified diff hunk copied verbatim from the PR diff, starting with its "@@ -a,b +c,d @@" header, with every line prefixed by " ", "+", or "-" (trim by cutting whole hunks, never edit lines inside one). Never mislabel: if the code is not part of this PR's diff it is "context".`,
      `Diagrams (mermaid source, no fence) are the backbone of the deck: give most slides one. Make them CUMULATIVE — start from the previous slide's diagram and add what this slide introduces, so the picture grows slide by slide into the full design (switch to a different diagram type only when the slide is about something else, e.g. a sequenceDiagram for one request's flow, erDiagram for a schema, stateDiagram-v2 for a lifecycle). In flowcharts and class diagrams, tag the elements this slide introduces with class "focus", and elements this PR adds or changes with class "added" (an element gets one class: "focus" on the slide that introduces it, "added" on later slides if the PR added it); declare them as: classDef focus fill:#f59e0b,stroke:#b45309,color:#111 and classDef added fill:#16a34a,stroke:#166534,color:#fff. Keep each diagram ≤ 15 nodes, label nodes with the real names from the code, use plain alphanumeric node ids, and quote labels with punctuation: A["store.Put()"].`,
      `Publish once with ghpr_publish_walkthrough (title + steps), then reply here with one line and stop. The reviewer steps through it in the PR panel.`,
    ].join("\n\n");
    try {
      const threadId = await spawnWorker(`Walkthrough: ${key}`, prompt, { ghprKind: "walkthrough", ghprPr: key });
      const model = await resolveRunModel(threadId);
      await mutateWalkthrough(ref, (w) => {
        w.threadId = threadId;
        w.model = model;
      });
    } catch (cause) {
      await mutateWalkthrough(ref, (w) => {
        w.status = "failed";
        w.error = describe(cause);
        w.finishedAt = new Date().toISOString();
      });
      throw cause;
    }
    return (await readState(ref)).walkthrough ?? emptyWalkthrough();
  }

  // ---- file contents at the PR head (finding context viewer) ----
  const headShaCache = new Map<string, { sha: string; at: number }>();
  const fileCache = new Map<string, string>(); // `${sha}:${path}` -> content
  async function headSha(ref: PrRef, fresh = false): Promise<string> {
    const key = prKey(ref);
    const hit = headShaCache.get(key);
    if (!fresh && hit !== undefined && Date.now() - hit.at < 60_000) return hit.sha;
    const sha = (await gh(["api", `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, "--jq", ".head.sha"])).trim();
    headShaCache.set(key, { sha, at: Date.now() });
    return sha;
  }
  // Content at a commit never changes, so `${sha}:${path}` entries are cached for good (memory + sqlite).
  const inflight = new Map<string, Promise<string>>();
  function readFileCache(key: string): string | undefined {
    const hit = fileCache.get(key);
    if (hit !== undefined) return hit;
    try {
      const row = db.prepare("SELECT content FROM file_cache WHERE key = ?").get(key) as { content: string } | undefined;
      if (row !== undefined) {
        fileCache.set(key, row.content);
        return row.content;
      }
    } catch (cause) {
      bb.log.warn(`file cache read: ${describe(cause)}`);
    }
    return undefined;
  }
  function writeFileCache(key: string, content: string): void {
    if (fileCache.size > 500) fileCache.delete(fileCache.keys().next().value!);
    fileCache.set(key, content);
    try {
      db.prepare("INSERT OR REPLACE INTO file_cache (key, content, cached_at) VALUES (?, ?, ?)").run(key, content, new Date().toISOString());
    } catch (cause) {
      bb.log.warn(`file cache write: ${describe(cause)}`);
    }
  }

  async function fileAtHead(ref: PrRef, path: string): Promise<{ content: string | null; error: string | null }> {
    if (path.split("/").some((seg) => seg === ".." || seg === "")) return { content: null, error: "Invalid path." };
    try {
      const sha = await headSha(ref);
      const cacheKey = `${ref.owner}/${ref.repo}@${sha}:${path}`;
      const hit = readFileCache(cacheKey);
      if (hit !== undefined) return { content: hit, error: null };
      let pending = inflight.get(cacheKey);
      if (pending === undefined) {
        const encoded = path.split("/").map(encodeURIComponent).join("/");
        pending = gh(["api", `repos/${ref.owner}/${ref.repo}/contents/${encoded}?ref=${sha}`, "-H", "Accept: application/vnd.github.raw"]);
        inflight.set(cacheKey, pending);
      }
      try {
        const content = await pending;
        writeFileCache(cacheKey, content);
        return { content, error: null };
      } finally {
        inflight.delete(cacheKey);
      }
    } catch (cause) {
      return { content: null, error: describe(cause) };
    }
  }

  /** Several files at once, six GitHub fetches at a time (prefetch for the Review tab). */
  async function filesAtHead(ref: PrRef, paths: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const queue = [...new Set(paths)];
    await headSha(ref).catch(() => undefined);
    await Promise.all(
      Array.from({ length: Math.min(6, queue.length) }, async () => {
        for (let p = queue.shift(); p !== undefined; p = queue.shift()) out[p] = (await fileAtHead(ref, p)).content;
      }),
    );
    return out;
  }

  async function postFinding(
    ref: PrRef,
    findingId: string,
    body: string,
    target: CodeLocation | null,
  ): Promise<{ url: string; where: string }> {
    const state = await readState(ref);
    const finding = state.review?.findings.find((f) => f.id === findingId);
    if (finding === undefined) throw new Error("Finding not found.");
    const detail = await getDetail(ref);
    const locations: CodeLocation[] =
      (finding.refs ?? []).length > 0
        ? (finding.refs ?? [])
        : [{ path: finding.path, startLine: finding.line ?? 1, endLine: finding.line ?? 1 }];
    const loc =
      target ?? finding.target ?? locations.find((l) => commentTarget(detail.files, l).mode === "inline") ?? locations[0];
    const planned = commentTarget(detail.files, loc);
    const repo = `repos/${ref.owner}/${ref.repo}`;
    const sha = await headSha(ref, true);
    const permalink = (t: CodeLocation) =>
      `https://github.com/${ref.owner}/${ref.repo}/blob/${sha}/${t.path}#L${t.startLine}${t.endLine > t.startLine ? `-L${t.endLine}` : ""}`;
    const reviewComment = async (fields: string[], text: string) =>
      z
        .object({ html_url: z.string(), id: z.number() })
        .parse(
          JSON.parse(
            await gh(["api", `${repo}/pulls/${ref.number}/comments`, "--method", "POST", "-f", `body=${text}`, "-f", `commit_id=${sha}`, "-f", `path=${planned.path}`, ...fields]),
          ),
        );

    let posted: { url: string; id: number; kind: "review" | "issue"; text: string; target: CommentTarget } | null = null;
    if (planned.mode === "inline") {
      try {
        const range =
          planned.endLine > planned.startLine
            ? ["-F", `start_line=${planned.startLine}`, "-f", "start_side=RIGHT"]
            : [];
        const r = await reviewComment(["-F", `line=${planned.endLine}`, "-f", "side=RIGHT", ...range], body);
        posted = { url: r.html_url, id: r.id, kind: "review", text: body, target: planned };
      } catch (cause) {
        bb.log.warn(`inline comment on ${planned.path}:${planned.startLine}-${planned.endLine} failed: ${describe(cause)}`);
      }
    }
    if (posted === null && planned.mode !== "link") {
      try {
        const text = `${permalink(loc)}\n\n${body}`;
        const r = await reviewComment(["-f", "subject_type=file"], text);
        posted = { url: r.html_url, id: r.id, kind: "review", text, target: { ...loc, mode: "file" } };
      } catch (cause) {
        bb.log.warn(`file comment on ${planned.path} failed: ${describe(cause)}`);
      }
    }
    if (posted === null) {
      const text = `${permalink(loc)}\n\n${body}`;
      const r = z
        .object({ html_url: z.string(), id: z.number() })
        .parse(JSON.parse(await gh(["api", `${repo}/issues/${ref.number}/comments`, "--method", "POST", "-f", `body=${text}`])));
      posted = { url: r.html_url, id: r.id, kind: "issue", text, target: { ...loc, mode: "link" } };
    }
    await mutateReview(ref, (r) => {
      const f = r.findings.find((x) => x.id === findingId);
      if (f !== undefined && posted !== null) {
        f.status = "posted";
        f.postedAt = new Date().toISOString();
        f.target = { path: loc.path, startLine: loc.startLine, endLine: loc.endLine };
        f.posted = {
          id: posted.id,
          kind: posted.kind,
          url: posted.url,
          path: posted.target.path,
          startLine: posted.target.startLine,
          endLine: posted.target.endLine,
          mode: posted.target.mode,
          body: posted.text,
        };
      }
    });
    startDetailSync(ref);
    return { url: posted.url, where: describeTarget(posted.target) };
  }

  /** Edit a posted finding comment in place, or move it (delete + repost) when its lines change. */
  async function updatePostedFinding(
    ref: PrRef,
    findingId: string,
    body: string,
    target: CodeLocation | null,
  ): Promise<{ url: string; where: string; moved: boolean }> {
    const state = await readState(ref);
    const finding = state.review?.findings.find((f) => f.id === findingId);
    const posted = finding?.posted ?? null;
    if (finding === undefined || posted === null) throw new Error("This finding hasn't been posted from the panel yet.");
    const want = target ?? finding.target ?? { path: posted.path, startLine: posted.startLine, endLine: posted.endLine };
    const same = want.path === posted.path && want.startLine === posted.startLine && want.endLine === posted.endLine;
    const repo = `repos/${ref.owner}/${ref.repo}`;
    const endpoint = posted.kind === "review" ? `${repo}/pulls/comments/${posted.id}` : `${repo}/issues/comments/${posted.id}`;
    if (same) {
      // Keep the permalink line that file/link comments start with.
      const prefix = posted.mode === "inline" ? "" : `${posted.body.split("\n")[0]}\n\n`;
      const text = `${prefix}${body}`;
      const out = z.object({ html_url: z.string() }).parse(JSON.parse(await gh(["api", endpoint, "--method", "PATCH", "-f", `body=${text}`])));
      await mutateReview(ref, (r) => {
        const f = r.findings.find((x) => x.id === findingId);
        if (f?.posted) f.posted.body = text;
      });
      startDetailSync(ref);
      return { url: out.html_url, where: `updated in place (${describeTarget({ ...want, mode: posted.mode })})`, moved: false };
    }
    await gh(["api", endpoint, "--method", "DELETE"]);
    const result = await postFinding(ref, findingId, body, want);
    return { url: result.url, where: `moved: ${result.where}`, moved: true };
  }

  // ---- worker tools ----
  const toolError = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

  bb.agents.registerTool({
    name: "ghpr_update_finding",
    description:
      "Update the review finding this discussion is about (item id from your first prompt): its comment text, the lines the comment attaches to, and/or its priority, kind, title, explanation, or where-to-look locations. Changes land on the finding card; the reviewer posts or updates the GitHub comment from there.",
    presentation: { label: { pending: "Updating finding", completed: "Updated finding" } },
    parameters: z.object({
      item: z.string(),
      comment: z.string().min(1).max(20_000).optional(),
      target: z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive() }).optional(),
      priority: z.enum(PRIORITIES).optional(),
      severity: z.enum(SEVERITIES).optional(),
      title: z.string().min(1).max(200).optional(),
      explanation: z.string().min(1).max(8000).optional(),
      fix: z.string().min(1).max(6000).optional(),
      suggestion: z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), replacement: z.string().max(8000) }).nullable().optional(),
      refs: z.array(z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), note: z.string().min(1).max(2000) })).max(6).optional(),
    }),
    async execute(input, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const item = typeof meta.ghprItem === "string" ? meta.ghprItem : input.item;
        if (!item.startsWith("f:")) return toolError("ghpr_update_finding only applies to review findings; use ghpr_publish_draft for replies.");
        const id = item.slice(2);
        const found = await mutateReview(ref, (r) => {
          const f = r.findings.find((x) => x.id === id);
          if (f === undefined) return false;
          if (input.target !== undefined) f.target = { ...input.target, endLine: Math.max(input.target.endLine, input.target.startLine) };
          if (input.priority !== undefined) f.priority = input.priority;
          if (input.severity !== undefined) f.severity = input.severity;
          if (input.title !== undefined) f.title = input.title;
          if (input.explanation !== undefined) f.body = input.explanation;
          if (input.fix !== undefined) f.fix = input.fix;
          if (input.suggestion !== undefined) f.suggestion = input.suggestion === null ? null : { ...input.suggestion, endLine: Math.max(input.suggestion.endLine, input.suggestion.startLine) };
          if (input.refs !== undefined) f.refs = input.refs.map((x) => ({ ...x, endLine: Math.max(x.endLine, x.startLine) }));
          return true;
        });
        if (!found) return toolError("That finding no longer exists.");
        if (input.comment !== undefined) {
          await mutateItem(ref, item, (it) => {
            it.draft = input.comment ?? null;
            it.draftStatus = "ready";
          });
        }
        const posted = (await readState(ref)).review?.findings.find((x) => x.id === id)?.status === "posted";
        return `Finding updated in the PR panel.${posted ? " It is already posted — the reviewer clicks Update on GitHub to push the new text and position." : ""}`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_set_risk",
    description: "Record how risky the PR this thread is assessing is (low / med / high) with the reasons and where to focus.",
    presentation: { label: { pending: "Rating PR risk", completed: "Rated PR risk" } },
    parameters: z.object({
      level: z.enum(RISK_LEVELS),
      reasons: z.array(z.string().min(1).max(300)).min(1).max(6),
      focus: z.array(z.string().min(1).max(300)).max(5).default([]),
    }),
    async execute({ level, reasons, focus }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const cur = await readRisk(ref);
        if (cur === null || cur.threadId !== threadId) return toolError("This assessment was superseded; nothing recorded.");
        await bb.storage.kv.set(riskKey(ref), { ...cur, status: "done", level, reasons, focus, assessedAt: new Date().toISOString(), error: null });
        riskDone(ref);
        bb.realtime.publish(CHANGED, { kind: "list" });
        realtimePing(ref);
        return "Risk recorded in the PR panel.";
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_publish_commit_message",
    description: "Publish the drafted commit message for the staged changes in the PR workspace. The author edits it and commits from the panel.",
    presentation: { label: { pending: "Publishing commit message", completed: "Published commit message" } },
    parameters: z.object({ message: z.string().min(1).max(8000) }),
    async execute({ message }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const cur = await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref));
        await bb.storage.kv.set(commitMsgKey(ref), { status: "ready", message: message.trim(), threadId, forStaged: cur?.forStaged });
        realtimePing(ref);
        return "Commit message is in the PR panel.";
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_report_integration",
    description: "Report the result of applying the accepted fixes to the PR workspace: one result per fix and a summary.",
    presentation: { label: { pending: "Reporting applied fixes", completed: "Reported applied fixes" } },
    parameters: z.object({
      results: z
        .array(z.object({ item: z.string(), status: z.enum(["applied", "merged", "partial", "skipped"]), note: z.string().max(2000).default("") }))
        .min(1)
        .max(50),
      summary: z.string().min(1).max(4000),
    }),
    async execute({ results, summary }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ok = await finishIntegration(parseKey(meta.ghprPr), threadId, { results, summary });
        return ok ? "Recorded in the PR panel." : toolError("This run is no longer the active one; nothing recorded.");
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_report_merge",
    description: "Report the result of resolving the merge conflicts in the PR workspace: how each file was resolved and whether it builds.",
    presentation: { label: { pending: "Reporting merge resolution", completed: "Reported merge resolution" } },
    parameters: z.object({
      summary: z.string().min(1).max(4000),
      build: z.enum(["pass", "fail", "skipped"]),
    }),
    async execute({ summary, build }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ok = await finishMerge(parseKey(meta.ghprPr), threadId, { summary, build });
        return ok ? "Recorded in the PR panel." : toolError("This run is no longer the active one; nothing recorded.");
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_report_validation",
    description:
      "Report the result of re-reviewing or testing the PR workspace's local changes (kind from your prompt). The author sees it in the PR panel before pushing.",
    presentation: { label: { pending: "Reporting validation", completed: "Reported validation" } },
    parameters: z.object({
      kind: z.enum(VALIDATION_KINDS),
      verdict: z.enum(["pass", "warn", "fail"]),
      summary: z.string().min(1).max(4000),
      checks: z
        .array(
          z.object({
            name: z.string().min(1).max(200),
            command: z.string().max(2000).default(""),
            status: z.enum(["pass", "fail", "skipped"]),
            output: z.string().max(12_000).default(""),
          }),
        )
        .max(30)
        .default([]),
      findings: z
        .array(
          z.object({
            path: z.string().min(1),
            startLine: z.number().int().positive(),
            endLine: z.number().int().positive(),
            severity: z.enum(["blocker", "issue", "nit"]),
            note: z.string().min(1).max(3000),
          }),
        )
        .max(30)
        .default([]),
    }),
    async execute(input, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const kind = (typeof meta.ghprValidate === "string" ? meta.ghprValidate : input.kind) as ValidationKind;
        const ok = await mutateValidation(ref, (v) => {
          const run = v[kind];
          if (run === null || run.threadId !== threadId) return false;
          run.status = "done";
          run.finishedAt = new Date().toISOString();
          run.verdict = input.verdict;
          run.summary = input.summary;
          run.checks = input.checks;
          run.findings = input.findings.map((f) => ({ ...f, endLine: Math.max(f.endLine, f.startLine) }));
          run.error = null;
          return true;
        });
        if (!ok) return toolError("This run was superseded by a newer one; nothing recorded.");
        return "Reported to the PR panel.";
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_publish_draft",
    description: "Publish the drafted reply to the PR review comment this thread is working on (item id from your prompt). The author edits and posts it from the PR panel.",
    presentation: { label: { pending: "Publishing draft reply", completed: "Published draft reply" } },
    parameters: z.object({ item: z.string(), draft: z.string().min(1).max(20_000) }),
    async execute({ item, draft }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR comment.");
        const ref = parseKey(meta.ghprPr);
        await mutateItem(ref, typeof meta.ghprItem === "string" ? meta.ghprItem : item, (it) => {
          it.draft = draft;
          it.draftStatus = "ready";
        });
        return "Draft published to the PR panel.";
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_publish_fix",
    description: "Publish the proposed patch for the PR review comment this thread is working on (item id from your prompt). The author previews and applies it from the PR panel.",
    presentation: { label: { pending: "Publishing proposed fix", completed: "Published proposed fix" } },
    parameters: z.object({
      item: z.string(),
      summary: z.string().min(1).max(4000),
      patch: z.string().min(1).max(400_000),
      notes: z
        .array(
          z.object({
            path: z.string().min(1),
            startLine: z.number().int().positive(),
            endLine: z.number().int().positive(),
            note: z.string().min(1).max(2000),
          }),
        )
        .min(1)
        .max(30),
    }),
    async execute({ item, summary, patch, notes }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR comment.");
        const ref = parseKey(meta.ghprPr);
        const itemId = typeof meta.ghprItem === "string" ? meta.ghprItem : item;
        // Validate against the PR workspace before accepting, so Apply never surprises.
        const codeDir = await codeDirFor(ref);
        if (codeDir !== null) {
          const file = join(tmpdir(), `ghpr-${randomUUID()}.patch`);
          await writeFile(file, patch.endsWith("\n") ? patch : `${patch}\n`, "utf8");
          try {
            await git(codeDir, ["apply", "--check", "--whitespace=nowarn", file]);
          } catch (cause) {
            return toolError(`The patch does not apply cleanly to the PR workspace ${codeDir}: ${describe(cause)}. Regenerate it against the files as they are on disk there.`);
          } finally {
            await unlink(file).catch(() => undefined);
          }
        }
        await mutateItem(ref, itemId, (it) => {
          it.fix = {
            status: "ready",
            summary,
            patch,
            notes: notes.map((n) => ({ ...n, endLine: Math.max(n.endLine, n.startLine) })),
            error: null,
            threadId,
            appliedAt: null,
            pushedAt: null,
            conflict: null,
            acceptedAt: null,
            stage: null,
          };
        });
        return "Proposed fix published to the PR panel.";
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_report_findings",
    description:
      "Report the findings of the PR review this thread is running, in one call. The reviewer triages, edits, and posts them from the PR panel.",
    presentation: { label: { pending: "Reporting review findings", completed: "Reported review findings" } },
    parameters: z.object({
      findings: z
        .array(
          z.object({
            path: z.string().min(1),
            line: z.number().int().positive().nullable().default(null),
            severity: z.enum(SEVERITIES),
            priority: z.enum(PRIORITIES),
            confidence: z.enum(CONFIDENCES),
            failureScenario: z.string().max(4000).nullable().default(null),
            refs: z
              .array(
                z.object({
                  path: z.string().min(1),
                  startLine: z.number().int().positive(),
                  endLine: z.number().int().positive(),
                  note: z.string().min(1).max(2000),
                }),
              )
              .max(6)
              .default([]),
            title: z.string().min(1).max(200),
            explanation: z.string().min(1).max(8000),
            fix: z.string().min(1).max(6000),
            suggestion: z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), replacement: z.string().max(8000) }).nullable().default(null),
            comment: z.string().min(1).max(8000),
          }),
        )
        .max(20),
    }),
    async execute({ findings }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR review.");
        const ref = parseKey(meta.ghprPr);
        // A finding that matches one from an earlier round keeps that finding's id,
        // so its discussion, draft, and posted comment carry over instead of a
        // duplicate (and a fresh auto-discussion) appearing.
        const prior = (await readState(ref)).review?.findings ?? [];
        const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
        const similar = (a: string, b: string) => {
          const x = words(a);
          const y = words(b);
          if (x.size === 0 || y.size === 0) return 0;
          let n = 0;
          for (const w of x) if (y.has(w)) n++;
          return n / (x.size + y.size - n);
        };
        const taken = new Set<string>();
        const matchPrior = (f: (typeof findings)[number]) => {
          let best: { id: string; score: number } | null = null;
          for (const p of prior) {
            if (taken.has(p.id) || p.path !== f.path) continue;
            const sim = similar(p.title, f.title);
            const near = p.line !== null && f.line !== null && Math.abs(p.line - f.line) <= 3;
            const score = sim >= 0.5 ? sim + (near ? 0.5 : 0) : near && sim >= 0.25 ? sim + 0.5 : 0;
            if (score > 0 && (best === null || score > best.score)) best = { id: p.id, score };
          }
          if (best !== null) taken.add(best.id);
          return best?.id ?? null;
        };
        const matched = new Map<number, string>();
        findings.forEach((f, i) => {
          const id = matchPrior(f);
          if (id !== null) matched.set(i, id);
        });
        const added = findings.map((f, i) => ({
          id: matched.get(i) ?? randomUUID().slice(0, 8),
          path: f.path,
          line: f.line,
          severity: f.severity,
          priority: f.priority,
          confidence: f.confidence,
          scenario: f.failureScenario,
          refs: f.refs.map((r) => ({ ...r, endLine: Math.max(r.endLine, r.startLine) })),
          title: f.title,
          body: f.explanation,
          fix: f.fix,
          suggestion: f.suggestion === null ? null : { ...f.suggestion, endLine: Math.max(f.suggestion.endLine, f.suggestion.startLine) },
          status: "open" as const,
          verification: null,
          postedAt: null,
          target: null,
          posted: null,
        }));
        await mutateReview(ref, (r) => {
          const fresh = added.filter((f) => !r.findings.some((x) => x.id === f.id));
          // Matched findings: refresh what the new round says, keep your status, target, and posted comment.
          r.findings = r.findings.map((x) => {
            const n = added.find((f) => f.id === x.id);
            return n === undefined
              ? x
              : { ...x, line: n.line, severity: n.severity, priority: n.priority, confidence: n.confidence, scenario: n.scenario, refs: n.refs, title: n.title, body: n.body, fix: n.fix, suggestion: n.suggestion };
          });
          r.findings = [...r.findings, ...fresh];
          r.status = "done";
          r.finishedAt = new Date().toISOString();
          r.error = null;
        });
        // The ready-to-post comment lands as the finding's editable draft.
        for (const [i, f] of added.entries()) {
          await mutateItem(ref, `f:${f.id}`, (it) => {
            // Keep a draft you already have (possibly edited) for a carried-over finding.
            if (matched.has(i) && (it.draft ?? "").trim() !== "") return;
            it.draft = findings[i].comment;
            it.draftStatus = "ready";
          });
        }
        // Confirmed findings go straight on; unconfirmed ones are checked first, and
        // only those that hold up get discussions and code (see finishVerification).
        await followUpFindings(ref, added.filter((f) => f.confidence === "confirmed").map((f) => f.id));
        const unsure = added.filter((f) => f.confidence !== "confirmed").map((f) => f.id);
        if (unsure.length > 0) void startVerify(ref, unsure).catch((c: unknown) => bb.log.warn(`verify findings: ${describe(c)}`));
        return `Reported ${added.length} finding(s) to the PR panel${matched.size > 0 ? ` (${matched.size} matched findings from an earlier round and kept their discussions)` : ""}.`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  // ---- auto-started discussions: a small queue so a big round doesn't launch every thread at once ----
  const DISCUSS_PARALLEL = 3;
  const discussQueue: Array<{ ref: PrRef; item: string }> = [];
  const discussActive = new Set<string>(); // thread ids still producing their opening explanation
  function enqueueDiscussions(ref: PrRef, items: string[]): void {
    for (const item of items) {
      if (!discussQueue.some((q) => prKey(q.ref) === prKey(ref) && q.item === item)) discussQueue.push({ ref, item });
    }
    void pumpDiscussions();
  }
  let pumping = false;
  async function pumpDiscussions(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (discussActive.size < DISCUSS_PARALLEL && discussQueue.length > 0) {
        const next = discussQueue.shift()!;
        try {
          const before = (await readState(next.ref)).items[next.item]?.discussThreadId ?? null;
          const threadId = await openDiscussion(next.ref, next.item);
          if (threadId !== before) discussActive.add(threadId);
        } catch (cause) {
          bb.log.warn(`auto-discuss ${prKey(next.ref)} ${next.item}: ${describe(cause)}`);
        }
      }
    } finally {
      pumping = false;
    }
  }
  const discussSettled = (threadId: string) => {
    if (discussActive.delete(threadId)) void pumpDiscussions();
  };
  bb.events.on("thread.idle", ({ thread }) => discussSettled(thread.id));
  bb.events.on("thread.failed", ({ thread }) => discussSettled(thread.id));

  const refInput = z.object({
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    note: z.string().min(1).max(2000),
  });
  bb.agents.registerTool({
    name: "ghpr_publish_fix_notes",
    description: "Attach per-change inline notes to the proposed fix on the PR comment this thread is working on (item id from your prompt). The patch itself is unchanged.",
    presentation: { label: { pending: "Explaining proposed fix", completed: "Explained proposed fix" } },
    parameters: z.object({ item: z.string(), notes: z.array(refInput).min(1).max(30) }),
    async execute({ item, notes }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR comment.");
        const ref = parseKey(meta.ghprPr);
        const itemId = typeof meta.ghprItem === "string" ? meta.ghprItem : item;
        let found = false;
        await mutateItem(ref, itemId, (it) => {
          if (it.fix === null) return;
          found = true;
          it.fix.notes = notes.map((n) => ({ ...n, endLine: Math.max(n.endLine, n.startLine) }));
        });
        return found ? `Attached ${notes.length} note(s) to the proposed fix.` : toolError("That comment has no proposed fix any more.");
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_set_assessments",
    description: "Publish the priority, kind, verdict, explanation, and code locations for each review comment on the PR this thread is analyzing.",
    presentation: { label: { pending: "Ranking review comments", completed: "Ranked review comments" } },
    parameters: z.object({
      items: z
        .array(
          z.object({
            item: z.string(),
            priority: z.enum(PRIORITIES),
            severity: z.enum(SEVERITIES),
            verdict: z.enum(["agree", "partly", "disagree"]),
            title: z.string().min(1).max(200),
            explanation: z.string().min(1).max(8000),
            refs: z.array(refInput).max(6).default([]),
          }),
        )
        .min(1)
        .max(60),
    }),
    async execute({ items }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        for (const it of items) {
          await mutateItem(ref, it.item, (x) => {
            x.assessment = {
              priority: it.priority,
              severity: it.severity,
              verdict: it.verdict,
              title: it.title,
              explanation: it.explanation,
              refs: it.refs.map((r) => ({ ...r, endLine: Math.max(r.endLine, r.startLine) })),
            };
          });
        }
        await mutateAnalysis(ref, (a) => {
          a.status = "done";
          a.finishedAt = new Date().toISOString();
          a.error = null;
        });
        const { autoDiscuss } = await settings.get();
        if (autoDiscuss) {
          const ordered = [...items].sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
          enqueueDiscussions(ref, ordered.map((x) => x.item));
        }
        return `Ranked ${items.length} comment(s) in the PR panel.`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_set_verifications",
    description: "Record whether each checked review finding is confirmed, refuted, or still uncertain, with evidence.",
    presentation: { label: { pending: "Recording verifications", completed: "Recorded verifications" } },
    parameters: z.object({
      items: z
        .array(z.object({ findingId: z.string(), verdict: z.enum(["confirmed", "refuted", "uncertain"]), evidence: z.string().min(1).max(4000) }))
        .min(1)
        .max(30),
    }),
    async execute({ items }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const now = new Date().toISOString();
        const keep: string[] = [];
        const counts = await mutateReview(ref, (r) => {
          const c = { confirmed: 0, refuted: 0, uncertain: 0 };
          for (const it of items) {
            const f = r.findings.find((x) => x.id === it.findingId);
            if (f === undefined) continue;
            f.verification = { verdict: it.verdict, evidence: it.evidence, at: now };
            c[it.verdict]++;
            if (it.verdict === "confirmed") f.confidence = "confirmed";
            // Refuted findings leave the open list; they stay under Dismissed with the evidence.
            if (it.verdict === "refuted" && f.status === "open") f.status = "dismissed";
            if (it.verdict !== "refuted") keep.push(f.id);
          }
          r.verifying = false;
          return c;
        });
        await followUpFindings(ref, keep);
        return `Recorded: ${counts.confirmed} confirmed, ${counts.refuted} refuted (dismissed), ${counts.uncertain} uncertain.`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_set_finding_fixes",
    description: "Set the proposed fix (and, for a local edit in the diff, an exact suggestion) for review findings on the PR this thread is working on.",
    presentation: { label: { pending: "Proposing fixes", completed: "Proposed fixes" } },
    parameters: z.object({
      items: z
        .array(
          z.object({
            findingId: z.string(),
            fix: z.string().min(1).max(6000),
            suggestion: z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), replacement: z.string().max(8000) }).nullable().default(null),
            patch: z.string().max(200_000).default(""),
            notes: z
              .array(z.object({ path: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), note: z.string().min(1).max(2000) }))
              .max(30)
              .default([]),
          }),
        )
        .min(1)
        .max(30),
    }),
    async execute({ items }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        // Patches must apply to the PR workspace, so the preview shows real code.
        const codeDir = await codeDirFor(ref);
        const rejected: string[] = [];
        for (const it of items) {
          if (it.patch.trim() === "" || codeDir === null) continue;
          const file = join(tmpdir(), `ghpr-${randomUUID()}.patch`);
          await writeFile(file, it.patch.endsWith("\n") ? it.patch : `${it.patch}\n`, "utf8");
          try {
            await git(codeDir, ["apply", "--check", "--whitespace=nowarn", file]);
          } catch (cause) {
            rejected.push(`${it.findingId}: ${describe(cause).split("\n").slice(0, 3).join(" ")}`);
            it.patch = "";
          } finally {
            await unlink(file).catch(() => undefined);
          }
        }
        for (const it of items) {
          if (it.patch.trim() === "") continue;
          await mutateItem(ref, `f:${it.findingId}`, (x) => {
            x.fix = {
              status: "ready",
              summary: it.fix,
              patch: it.patch,
              notes: it.notes.map((n) => ({ ...n, endLine: Math.max(n.endLine, n.startLine) })),
              error: null,
              threadId,
              appliedAt: null,
              pushedAt: null,
              conflict: null,
              acceptedAt: null,
              stage: null,
            };
          });
        }
        const updated = await mutateReview(ref, (r) => {
          let n = 0;
          for (const it of items) {
            const f = r.findings.find((x) => x.id === it.findingId);
            if (f === undefined) continue;
            f.fix = it.fix;
            f.suggestion = it.suggestion === null ? null : { ...it.suggestion, endLine: Math.max(it.suggestion.endLine, it.suggestion.startLine) };
            n++;
          }
          r.suggesting = rejected.length > 0;
          return n;
        });
        return rejected.length > 0
          ? toolError(`Recorded ${updated} fix(es), but these patches don't apply to the PR workspace — regenerate them against the files as they are there and call ghpr_set_finding_fixes again for just those:\n${rejected.join("\n")}`)
          : `Set fixes for ${updated} finding(s).`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_set_finding_refs",
    description: "Set the 'where to look' code locations for review findings on the PR this thread is working on.",
    presentation: { label: { pending: "Locating related code", completed: "Located related code" } },
    parameters: z.object({
      items: z.array(z.object({ findingId: z.string(), refs: z.array(refInput).min(1).max(6) })).min(1).max(30),
    }),
    async execute({ items }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        const updated = await mutateReview(ref, (r) => {
          let n = 0;
          for (const it of items) {
            const f = r.findings.find((x) => x.id === it.findingId);
            if (f === undefined) continue;
            f.refs = it.refs.map((x) => ({ ...x, endLine: Math.max(x.endLine, x.startLine) }));
            n++;
          }
          r.locating = false;
          return n;
        });
        return `Set locations for ${updated} finding(s).`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  bb.agents.registerTool({
    name: "ghpr_publish_walkthrough",
    description:
      "Publish the ground-up walkthrough of the PR this thread is working on. The reviewer steps through it in the PR panel.",
    presentation: { label: { pending: "Publishing walkthrough", completed: "Published walkthrough" } },
    parameters: z.object({
      title: z.string().min(1).max(200),
      steps: z
        .array(
          z.object({
            title: z.string().min(1).max(200),
            body: z.string().min(1).max(8000),
            takeaway: z.string().max(300).nullable().default(null),
            diagram: z
              .string()
              .max(6000)
              .nullable()
              .default(null)
              .describe("Optional mermaid source (no ``` fence): flowchart, sequenceDiagram, classDiagram, erDiagram, or stateDiagram-v2."),
            sections: z
              .array(
                z.object({
                  path: z.string().min(1),
                  kind: z.enum(["added", "context"]),
                  code: z.string().min(1).max(20_000),
                  startLine: z.number().int().positive().nullable().default(null),
                }),
              )
              .max(4)
              .default([]),
          }),
        )
        .min(1)
        .max(15),
    }),
    async execute({ title, steps }, { threadId }) {
      try {
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
        if (typeof meta.ghprPr !== "string") return toolError("This thread is not attached to a PR.");
        const ref = parseKey(meta.ghprPr);
        await mutateWalkthrough(ref, (w) => {
          w.title = title;
          w.steps = steps;
          w.status = "done";
          w.finishedAt = new Date().toISOString();
          w.error = null;
        });
        return `Published a ${steps.length}-step walkthrough to the PR panel.`;
      } catch (cause) {
        return toolError(describe(cause));
      }
    },
  });

  // gh is excluded from the Claude Code sandbox only as a whole command line.
  const GH_NOTE =
    " Run every gh command on its own (e.g. `gh pr diff 12 --repo o/r`): no pipes, no `cd … &&`, no `$(…)` around it — otherwise it runs sandboxed and cannot reach GitHub. Save large output to a file with gh's own flags or read it whole, then process it in a separate command.";

  bb.agents.configure((context) => {
    const kind = context.pluginMetadata?.ghprKind;
    const withGh = <T extends { instructions?: string }>(c: T): T =>
      c.instructions === undefined ? c : { ...c, instructions: c.instructions + GH_NOTE };
    return withGh(configureWorker(kind));
  });

  function configureWorker(kind: unknown): { tools: string[]; skills: string[]; instructions?: string } {
    if (kind === "draft") {
      return {
        tools: ["ghpr_publish_draft"],
        skills: [],
        instructions:
          "You are a read-only worker drafting one PR reply. Publish it with ghpr_publish_draft; never edit files or post to GitHub.",
      };
    }
    if (kind === "fix") {
      return {
        tools: ["ghpr_publish_fix"],
        skills: [],
        instructions:
          "You are a read-only worker proposing one patch. Publish it with ghpr_publish_fix; never edit files, never run git write commands, never post to GitHub. `git apply --check` is allowed (it modifies nothing).",
      };
    }
    if (kind === "review") {
      return {
        tools: ["ghpr_report_findings"],
        skills: [],
        instructions:
          "You are a read-only PR review worker. Report findings only with one ghpr_report_findings call; never edit files, never run git write commands, never post to GitHub. The reviewer triages everything in the PR panel.",
      };
    }
    if (kind === "annotate") {
      return {
        tools: ["ghpr_publish_fix_notes"],
        skills: [],
        instructions:
          "You are a read-only worker explaining an existing patch. Publish notes with one ghpr_publish_fix_notes call; never change the patch, edit files, or post to GitHub.",
      };
    }
    if (kind === "assess") {
      return {
        tools: ["ghpr_set_assessments"],
        skills: [],
        instructions:
          "You are a read-only worker ranking the review comments on a PR for its author. Publish with one ghpr_set_assessments call; never edit files or post to GitHub.",
      };
    }
    if (kind === "locate") {
      return {
        tools: ["ghpr_set_finding_refs"],
        skills: [],
        instructions:
          "You are a read-only worker locating code for review findings. Publish with one ghpr_set_finding_refs call; never edit files or post to GitHub.",
      };
    }
    if (kind === "walkthrough") {
      return {
        tools: ["ghpr_publish_walkthrough"],
        skills: [],
        instructions:
          "You are a read-only worker building a ground-up walkthrough of one PR. Publish it with one ghpr_publish_walkthrough call; never edit files, never run git write commands, never post to GitHub.",
      };
    }
    if (kind === "verify") {
      return {
        tools: ["ghpr_set_verifications"],
        skills: [],
        instructions: "You verify review findings against the real code and publish verdicts with one ghpr_set_verifications call. Read-only: never edit files or post to GitHub; running existing tests and builds in the workspace is fine.",
      };
    }
    if (kind === "suggest") {
      return {
        tools: ["ghpr_set_finding_fixes"],
        skills: [],
        instructions: "You propose fixes for review findings and publish them with one ghpr_set_finding_fixes call. Read-only: never edit files or post to GitHub.",
      };
    }
    if (kind === "risk") {
      return {
        tools: ["ghpr_set_risk"],
        skills: [],
        instructions: "You rate one PR's review risk and record it with one ghpr_set_risk call. Read-only: never edit files or post to GitHub.",
      };
    }
    if (kind === "commitmsg") {
      return {
        tools: ["ghpr_publish_commit_message"],
        skills: [],
        instructions: "You write one git commit message for staged changes and publish it with ghpr_publish_commit_message. Read-only: never edit files, commit, push, or post to GitHub.",
      };
    }
    if (kind === "integrate") {
      return {
        tools: ["ghpr_report_integration"],
        skills: [],
        instructions:
          "You apply the author's accepted fixes to one PR's workspace in a single pass, merging overlapping ones, then report with ghpr_report_integration. You may edit files in that PR workspace only; never commit, push, stash, reset, copy the repo, or post to GitHub.",
      };
    }
    if (kind === "merge") {
      return {
        tools: ["ghpr_report_merge"],
        skills: [],
        instructions:
          "You resolve the merge conflicts in one PR's workspace, then report with ghpr_report_merge. You may edit files and `git add` resolved files in that PR workspace only; never commit, continue or abort the merge, reset, stash, push, copy the repo, or post to GitHub.",
      };
    }
    if (kind === "validate") {
      return {
        tools: ["ghpr_report_validation"],
        skills: [],
        instructions:
          "You validate the local changes in one PR's workspace before the author pushes them: re-review them or run the project's checks, then report once with ghpr_report_validation. Never edit tracked files, never commit or push, never copy the repo elsewhere, never post to GitHub.",
      };
    }
    if (kind === "discuss") {
      return {
        tools: ["ghpr_publish_draft", "ghpr_publish_fix", "ghpr_update_finding"],
        skills: [],
        instructions:
          "You are a persistent discussion about one PR review comment, shown in a pane beside the comment. Explain and discuss; stay on this comment. Publish reply drafts with ghpr_publish_draft and proposed patches with ghpr_publish_fix (item id from your first prompt) — the author edits and posts from the PR panel; never post to GitHub yourself. All code lives in the PR workspace named in your first prompt; never copy it elsewhere, and never edit any other checkout of the repo (e.g. under the repos directory). Edit files in the workspace only when the author explicitly asks you to here.",
      };
    }
    return { tools: [], skills: [] };
  }

  /** A worker finished without publishing: salvage its final output or mark failed. */
  async function settleWorker(threadId: string) {
    const meta = await bb.sdk.threads.getPluginMetadata({ threadId }).catch(() => null);
    if (meta === null || typeof meta.ghprPr !== "string") return;
    const kind = meta.ghprKind;
    const ref = parseKey(meta.ghprPr);
    if (kind === "review") {
      const review = (await readState(ref)).review;
      if (review?.status === "running" && review.threadId === threadId) {
        await mutateReview(ref, (r) => {
          r.status = "failed";
          r.error = "The review worker finished without reporting findings. Run it again.";
          r.finishedAt = new Date().toISOString();
        });
      }
      return;
    }
    if (kind === "assess") {
      const analysis = (await readState(ref)).analysis;
      if (analysis?.status === "running" && analysis.threadId === threadId) {
        await mutateAnalysis(ref, (a) => {
          a.status = "failed";
          a.error = "The analysis worker finished without publishing. Run it again.";
        });
      }
      return;
    }
    if (kind === "verify") {
      const review = (await readState(ref)).review;
      if (review?.verifying === true && review.verifyThreadId === threadId) {
        await mutateReview(ref, (r) => void (r.verifying = false));
      }
      return;
    }
    if (kind === "suggest") {
      const review = (await readState(ref)).review;
      if (review?.suggesting === true && review.suggestThreadId === threadId) {
        await mutateReview(ref, (r) => void (r.suggesting = false));
      }
      return;
    }
    if (kind === "locate") {
      const review = (await readState(ref)).review;
      if (review?.locating === true && review.locateThreadId === threadId) {
        await mutateReview(ref, (r) => void (r.locating = false));
      }
      return;
    }
    if (kind === "risk") {
      const cur = await readRisk(ref);
      if (cur?.status === "running" && cur.threadId === threadId) {
        await bb.storage.kv.set(riskKey(ref), { ...cur, status: "failed", error: "The assessment finished without a rating." });
        bb.realtime.publish(CHANGED, { kind: "list" });
      }
      riskDone(ref);
      return;
    }
    if (kind === "commitmsg") {
      const cm = await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref));
      if (cm?.status === "running" && cm.threadId === threadId) {
        await bb.storage.kv.set(commitMsgKey(ref), { ...cm, status: "failed" });
        realtimePing(ref);
      }
      return;
    }
    if (kind === "integrate") {
      await finishIntegration(ref, threadId, { error: "The worker finished without reporting. Check the workspace diff before running again — it may have applied some fixes." });
      return;
    }
    if (kind === "merge") {
      await finishMerge(ref, threadId, { error: "The worker finished without reporting. Check the workspace before resolving again — it may have resolved some files." });
      return;
    }
    if (kind === "validate") {
      const vk = meta.ghprValidate === "tests" ? "tests" : "review";
      const v = await readValidation(ref);
      if (v[vk]?.status === "running" && v[vk]?.threadId === threadId) {
        await mutateValidation(ref, (x) => {
          const run = x[vk];
          if (run === null) return;
          run.status = "failed";
          run.error = "The worker finished without reporting. Open its thread to see why, or run it again.";
          run.finishedAt = new Date().toISOString();
        });
      }
      return;
    }
    if (kind === "walkthrough") {
      const walkthrough = (await readState(ref)).walkthrough;
      if (walkthrough?.status === "running" && walkthrough.threadId === threadId) {
        await mutateWalkthrough(ref, (w) => {
          w.status = "failed";
          w.error = "The walkthrough worker finished without publishing. Run it again.";
          w.finishedAt = new Date().toISOString();
        });
      }
      return;
    }
    if (typeof meta.ghprItem !== "string") return;
    const item = meta.ghprItem;
    const state = await readState(ref);
    const it = state.items[item];
    if (it === undefined) return;
    if (kind === "draft" && it.draftStatus === "pending" && it.draftThreadId === threadId) {
      const text = ((await bb.sdk.threads.output({ threadId }).catch(() => ({ output: null }))).output ?? "").trim();
      await mutateItem(ref, item, (x) => {
        if (text === "") {
          x.draftStatus = "failed";
        } else {
          x.draft = text;
          x.draftStatus = "ready";
        }
      });
    } else if (kind === "discuss" && it.draftStatus === "pending" && it.draftThreadId === threadId) {
      // "Update from discussion" ended without publishing: keep the existing text.
      await mutateItem(ref, item, (x) => {
        x.draftStatus = x.draft === null ? "failed" : "ready";
      });
    } else if (kind === "fix" && it.fix?.status === "pending" && it.fix.threadId === threadId) {
      await mutateItem(ref, item, (x) => {
        if (x.fix !== null) {
          x.fix.status = "failed";
          x.fix.error = "The worker finished without publishing a patch. Try again, or add guidance.";
        }
      });
    }
  }
  bb.events.on("thread.idle", ({ thread }) => void settleWorker(thread.id).catch(() => undefined));
  bb.events.on("thread.failed", ({ thread }) => void settleWorker(thread.id).catch(() => undefined));

  // ---- GitHub writes ----
  async function postReply(ref: PrRef, body: string, replyTo: number | null): Promise<string> {
    const repo = `repos/${ref.owner}/${ref.repo}`;
    const endpoint =
      replyTo === null
        ? `${repo}/issues/${ref.number}/comments`
        : `${repo}/pulls/${ref.number}/comments/${replyTo}/replies`;
    const out = JSON.parse(await gh(["api", endpoint, "--method", "POST", "-f", `body=${body}`]));
    return z.object({ html_url: z.string() }).parse(out).html_url;
  }

  async function resolveThread(threadId: string, resolved: boolean): Promise<void> {
    const mutation = resolved
      ? `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`
      : `mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }`;
    await graphql(mutation, { id: threadId });
  }

  let viewer: string | null = null;
  async function viewerLogin(): Promise<string> {
    if (viewer === null) viewer = z.object({ login: z.string() }).parse(JSON.parse(await gh(["api", "user"]))).login;
    return viewer;
  }

  async function setReaction(ref: PrRef, commentId: number, kind: "review" | "issue", content: string, on: boolean) {
    const base = `repos/${ref.owner}/${ref.repo}/${kind === "review" ? "pulls" : "issues"}/comments/${commentId}/reactions`;
    if (on) {
      await gh(["api", base, "--method", "POST", "-f", `content=${content}`]);
      return;
    }
    const me = await viewerLogin();
    const list = z
      .array(z.object({ id: z.number(), content: z.string(), user: z.object({ login: z.string() }).nullable() }))
      .parse(JSON.parse(await gh(["api", `${base}?per_page=100`])));
    const mine = list.find((r) => r.content === content && r.user?.login === me);
    if (mine !== undefined) await gh(["api", `${base}/${mine.id}`, "--method", "DELETE"]);
  }

  async function applyFix(ref: PrRef, item: string): Promise<{ applied: boolean; detail: string }> {
    const state = await readState(ref);
    const fix = state.items[item]?.fix;
    if (fix === undefined || fix === null || fix.status !== "ready") {
      throw new Error("No ready patch on this comment.");
    }
    const detail = await getDetail(ref);
    const worktree = await requireWorktree(ref, detail.summary);
    assertNoMerge(worktree);
    const dir = worktree.path;
    const stagedBefore = new Set(stagedPaths(worktree));
    const file = join(tmpdir(), `ghpr-${randomUUID()}.patch`);
    await writeFile(file, fix.patch.endsWith("\n") ? fix.patch : `${fix.patch}\n`, "utf8");
    try {
      await git(dir, ["apply", "--3way", "--whitespace=nowarn", file]);
      // --3way stages what it applies; leave this fix's files unstaged so staging stays your step.
      const mine = patchFiles(fix.patch).filter((p) => !stagedBefore.has(p));
      if (mine.length > 0) await git(dir, ["restore", "--staged", "--", ...mine]).catch(() => undefined);
    } catch (cause) {
      await unlink(file).catch(() => undefined);
      await recheckFixes(ref);
      return { applied: false, detail: describe(cause) };
    } finally {
      await unlink(file).catch(() => undefined);
    }
    const status = (await git(dir, ["status", "--short"]).catch(() => "")).trim();
    await bb.storage.kv.set(worktreeKey(ref), { ...worktree, ...(await inspectWorktree(dir, worktree.headRefName, worktree.baseRefName)) });
    await mutateItem(ref, item, (it) => {
      if (it.fix !== null) {
        it.fix.status = "applied";
        it.fix.appliedAt = new Date().toISOString();
      }
    });
    await recheckFixes(ref);
    await syncFixStages(ref);
    realtimePing(ref);
    return {
      applied: true,
      detail: `Applied to the PR workspace ${dir} (not committed or pushed).\n${status}`,
    };
  }

  /** Files a unified patch touches (new-side paths). */
  function patchFiles(patch: string): string[] {
    const out = new Set<string>();
    for (const m of patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)) if (m[1].trim() !== "/dev/null") out.add(m[1].trim());
    return [...out];
  }

  /**
   * Re-check every proposed (ready) fix against the workspace as it is now, so a
   * fix that another applied fix has invalidated is flagged before Apply fails.
   */
  async function recheckFixes(ref: PrRef): Promise<void> {
    const dir = await codeDirFor(ref);
    if (dir === null) return;
    const state = await readState(ref);
    const appliedFiles = new Map<string, string>(); // path -> item whose applied fix touched it
    for (const [item, it] of Object.entries(state.items)) {
      if (it.fix?.status === "applied" && (it.fix.pushedAt ?? null) === null) for (const f of patchFiles(it.fix.patch)) appliedFiles.set(f, item);
    }
    let changed = false;
    for (const [item, it] of Object.entries(state.items)) {
      const fix = it.fix;
      if (fix === null || fix === undefined || fix.status !== "ready") continue;
      const file = join(tmpdir(), `ghpr-${randomUUID()}.patch`);
      await writeFile(file, fix.patch.endsWith("\n") ? fix.patch : `${fix.patch}\n`, "utf8");
      let conflict: string | null = null;
      try {
        await git(dir, ["apply", "--check", "--whitespace=nowarn", file]);
      } catch (cause) {
        const overlap = patchFiles(fix.patch).filter((f) => appliedFiles.has(f) && appliedFiles.get(f) !== item);
        conflict =
          overlap.length > 0
            ? `Another applied fix already changed ${overlap.map((f) => f.split("/").pop()).join(", ")}, so this patch no longer applies on top of it.`
            : `It no longer applies to the workspace's current code: ${describe(cause).split("\n").find((l) => l.startsWith("error:")) ?? describe(cause)}`;
      } finally {
        await unlink(file).catch(() => undefined);
      }
      if ((fix.conflict ?? null) !== conflict) {
        fix.conflict = conflict;
        changed = true;
      }
      void item;
    }
    if (changed) {
      await bb.storage.kv.set(stateKey(ref), state);
      realtimePing(ref);
    }
  }

  /** The workspace's local changes as one patch (tracked edits plus new files). */
  async function workspacePatch(dir: string): Promise<string> {
    const tracked = await git(dir, ["-c", "core.quotepath=off", "diff", "HEAD"]).catch(() => "");
    const untracked = (await git(dir, ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard"]).catch(() => ""))
      .split("\n")
      .filter((l) => l.trim() !== "");
    const parts = [tracked];
    for (const path of untracked) {
      // --no-index exits 1 when the files differ; the diff is on stdout either way.
      parts.push(await gitDiffNoIndex(dir, path));
    }
    return parts.filter((p) => p.trim() !== "").join("\n");
  }

  /**
   * The pushed head plus everything on top of it (committed or not): identifies
   * which code a validation run checked. Committing doesn't change it; editing does.
   */
  async function workspaceFingerprint(wt: ReviewWorktree): Promise<string> {
    const { createHash } = await import("node:crypto");
    const base = wt.upstreamSha !== "" ? wt.upstreamSha : "HEAD";
    const tracked = await git(wt.path, ["-c", "core.quotepath=off", "diff", base]).catch(() => "");
    const untracked = (await git(wt.path, ["ls-files", "--others", "--exclude-standard"]).catch(() => "")).split("\n").filter((l) => l.trim() !== "");
    const extra = await Promise.all(untracked.map((p) => gitDiffNoIndex(wt.path, p)));
    return createHash("sha1").update(`${base}\n${tracked}\n${extra.join("\n")}`).digest("hex").slice(0, 16);
  }

  const validationKey = (ref: PrRef) => `validation:${prKey(ref)}`;
  async function readValidation(ref: PrRef): Promise<ValidationState> {
    return validationStateSchema.parse((await bb.storage.kv.get<ValidationState>(validationKey(ref))) ?? {});
  }
  async function mutateValidation<T>(ref: PrRef, fn: (v: ValidationState) => T): Promise<T> {
    const v = await readValidation(ref);
    const out = fn(v);
    await bb.storage.kv.set(validationKey(ref), v);
    realtimePing(ref);
    return out;
  }

  /**
   * The last "Apply accepted fixes" run, or null once it's history: every fix
   * it applied is pushed (or no longer applied), so the panel stops showing it.
   */
  async function currentIntegration(ref: PrRef): Promise<Integration | null> {
    const run = (await bb.storage.kv.get<Integration>(integrationKey(ref))) ?? null;
    if (run === null || run.status === "running") return run;
    const state = await readState(ref);
    const live = run.items.some((i) => {
      const fix = state.items[i]?.fix;
      return fix !== null && fix !== undefined && fix.status === "applied" && (fix.pushedAt ?? null) === null;
    });
    if (live || (run.status === "failed" && run.items.length > 0 && run.results.length === 0)) return run;
    await bb.storage.kv.delete(integrationKey(ref));
    return null;
  }

  async function workspaceGet(ref: PrRef) {
    const wt = await readWorktree(ref);
    const validation = await readValidation(ref);
    void recheckFixes(ref).catch(() => undefined);
    const accepted = await acceptedFixes(ref);
    const integration = await currentIntegration(ref);
    const commitMessage = (await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref))) ?? null;
    const workspaceError = worktreeErrors.get(prKey(ref)) ?? null;
    if (wt === null)
      return { workspace: null, patch: "", unpushedPatch: "", fingerprint: "", validation, accepted, integration, applied: [], staged: [], commitMessage, workspaceError, merge: null, strays: [] };
    // A merge started outside the panel (or whose record was lost) still shows, as conflicted.
    const savedMerge = (await bb.storage.kv.get<MergeRun>(mergeKey(ref))) ?? null;
    const mergeRun: MergeRun | null = wt.merging
      ? (savedMerge ?? { from: "base", target: "an in-progress merge", status: "conflicted", threadId: null, startedAt: "", summary: "", build: null, error: null })
      : savedMerge?.status === "resolving"
        ? savedMerge
        : null;
    await syncFixStages(ref, wt);
    void autoDraftCommitMessage(ref, wt).catch((c: unknown) => bb.log.warn(`commit message draft: ${describe(c)}`));
    const st = await readState(ref);
    const appliedList = Object.entries(st.items)
      .filter(([, it]) => it.fix?.status === "applied" && (it.fix.pushedAt ?? null) === null)
      .map(([item, it]) => ({
        item,
        title: it.assessment?.title ?? it.fix?.summary.split(/(?<=\.)\s/)[0]?.slice(0, 140) ?? item,
        stage: it.fix?.stage ?? null,
        files: patchFiles(it.fix?.patch ?? ""),
      }));
    const applied = appliedList.map((a) => ({
      ...a,
      sharesWith: appliedList.filter((b) => b.item !== a.item && b.files.some((f) => a.files.includes(f))).map((b) => b.item),
    }));
    const patch = wt.changes.length > 0 ? await workspacePatch(wt.path) : "";
    const unpushedPatch =
      wt.ahead > 0 && wt.upstreamSha !== "" ? await git(wt.path, ["-c", "core.quotepath=off", "diff", `${wt.upstreamSha}..HEAD`]).catch(() => "") : "";
    return {
      workspace: wt,
      patch,
      unpushedPatch,
      fingerprint: await workspaceFingerprint(wt),
      validation,
      accepted,
      integration,
      applied,
      staged: stagedPaths(wt),
      commitMessage,
      workspaceError,
      merge:
        mergeRun === null
          ? null
          : { from: mergeRun.from, target: mergeRun.target, status: mergeRun.status, threadId: mergeRun.threadId, summary: mergeRun.summary, build: mergeRun.build, error: mergeRun.error },
      strays: await strayCheckouts(ref, wt).catch(() => []),
    };
  }

  /** Porcelain v1 "XY path" lines → per-path index (staged) / worktree (unstaged) flags. */
  function fileStates(wt: ReviewWorktree): Map<string, { staged: boolean; unstaged: boolean }> {
    const out = new Map<string, { staged: boolean; unstaged: boolean }>();
    for (const line of wt.changes) {
      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      let path = line.slice(3);
      if (path.includes(" -> ")) path = path.split(" -> ")[1];
      path = path.replace(/^"|"$/g, "");
      const untracked = x === "?" && y === "?";
      out.set(path, { staged: !untracked && x !== " ", unstaged: untracked || y !== " " });
    }
    return out;
  }
  const stagedPaths = (wt: ReviewWorktree) => [...fileStates(wt)].filter(([, s]) => s.staged).map(([p]) => p);

  /** Recompute each applied, unpushed fix's stage from the workspace's files. */
  async function syncFixStages(ref: PrRef, known?: ReviewWorktree): Promise<void> {
    const wt = known ?? (await readWorktree(ref));
    if (wt === null) return;
    const files = fileStates(wt);
    // During a merge git stages every file the merge touched, so staged-ness
    // says nothing about a fix; a fix already in the unpushed commits is committed.
    const committedFiles = new Set(
      wt.ahead > 0 && wt.upstreamSha !== ""
        ? (await git(wt.path, ["-c", "core.quotepath=off", "diff", "--name-only", `${wt.upstreamSha}..HEAD`]).catch(() => "")).split("\n").filter((l) => l !== "")
        : [],
    );
    const state = await readState(ref);
    let changed = false;
    for (const it of Object.values(state.items)) {
      const fix = it.fix;
      if (fix === null || fix === undefined) continue;
      let stage: "unstaged" | "staged" | "committed" | null = null;
      if (fix.status === "applied" && (fix.pushedAt ?? null) === null) {
        const paths = patchFiles(fix.patch);
        const mine = paths.map((p) => files.get(p));
        if (wt.merging && paths.length > 0 && paths.some((p) => committedFiles.has(p))) stage = "committed";
        else if (mine.some((s) => s?.unstaged === true)) stage = "unstaged";
        else if (mine.some((s) => s?.staged === true)) stage = "staged";
        else if (wt.ahead > 0) stage = "committed";
      }
      // A committed fix whose commits are now all on origin/<head> went up
      // without the panel's Push (from a terminal, say): it is pushed.
      if (fix.status === "applied" && (fix.pushedAt ?? null) === null && fix.stage === "committed" && stage === null && wt.ahead === 0 && !wt.behind && wt.upstreamSha !== "") {
        fix.pushedAt = new Date().toISOString();
        if (it.triage !== "wont-fix") it.triage = "done";
        changed = true;
      }
      if ((fix.stage ?? null) !== stage) {
        fix.stage = stage;
        changed = true;
      }
    }
    if (changed) {
      await bb.storage.kv.set(stateKey(ref), state);
      realtimePing(ref);
    }
  }

  async function workspaceStage(ref: PrRef, items: string[] | null, stage: boolean): Promise<{ ok: true }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    let paths: string[] | null = null;
    if (items !== null) {
      const state = await readState(ref);
      paths = [...new Set(items.flatMap((i) => patchFiles(state.items[i]?.fix?.patch ?? "")))];
      // Only paths that actually have changes (git errors on clean, unknown paths).
      const changed = fileStates(wt);
      paths = paths.filter((p) => changed.has(p));
      if (paths.length === 0) return { ok: true };
    }
    if (stage) await git(wt.path, ["add", "-A", "--", ...(paths ?? ["."])]);
    else await git(wt.path, ["restore", "--staged", "--", ...(paths ?? ["."])]);
    await bb.storage.kv.set(worktreeKey(ref), { ...wt, ...(await inspectWorktree(wt.path, wt.headRefName, wt.baseRefName)) });
    await syncFixStages(ref);
    realtimePing(ref);
    return { ok: true };
  }

  /** forStaged: hash of the staged diff the message describes, so a changed selection gets a new one. */
  type CommitMsg = { status: "running" | "ready" | "failed"; message: string; threadId: string | null; forStaged?: string };
  async function stagedHash(dir: string): Promise<string> {
    const { createHash } = await import("node:crypto");
    const diff = await git(dir, ["diff", "--cached"]).catch(() => "");
    return diff.trim() === "" ? "" : createHash("sha1").update(diff).digest("hex").slice(0, 16);
  }
  /** Draft a commit message on its own whenever what's staged changes. */
  async function autoDraftCommitMessage(ref: PrRef, wt: ReviewWorktree): Promise<void> {
    const hash = await stagedHash(wt.path);
    if (hash === "") return;
    const cm = await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref));
    if (cm?.status === "running" || cm?.forStaged === hash) return;
    await draftCommitMessage(ref, hash);
  }
  const commitMsgKey = (ref: PrRef) => `commitmsg:${prKey(ref)}`;
  async function draftCommitMessage(ref: PrRef, forStaged?: string): Promise<{ ok: true }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    const staged = stagedPaths(wt);
    if (staged.length === 0) throw new Error("Stage the changes to commit first; the message describes what's staged.");
    const state = await readState(ref);
    const fixes = Object.entries(state.items)
      .filter(([, it]) => it.fix?.status === "applied" && it.fix.stage === "staged")
      .map(([item, it]) => `- ${item}${it.assessment !== null && it.assessment !== undefined ? ` (${it.assessment.title})` : ""}: ${it.fix?.summary.replace(/\s+/g, " ")}`);
    const key = prKey(ref);
    const prompt = [
      `Write the git commit message for the changes STAGED in the PR workspace ${JSON.stringify(wt.path)} for GitHub PR ${key} (branch ${wt.headRefName}).`,
      `Read \`git -C ${wt.path} diff --cached\` (only staged changes go in this commit) and \`git -C ${wt.path} log -8 --format='%s%n%b---'\` to match the repo's conventions: subject prefix style (feat:/fix:/refactor: …), ticket references (look at the branch name and earlier subjects for an id like HSS-123), subject length, and body format.`,
      fixes.length > 0 ? `The staged changes address these review comments:\n${fixes.join("\n")}` : null,
      `Write: a subject line under ~72 characters in the repo's style; a blank line; a short body (wrapped at ~72) explaining what changed and why, as bullets if the repo does that. Describe the code, not the review process. No trailers, no AI attribution.`,
      `Publish it with ghpr_publish_commit_message, then reply with one line and stop. Never edit files, commit, or push.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    const threadId = await spawnWorker(`Commit message: ${key}`, prompt, { ghprKind: "commitmsg", ghprPr: key });
    const previous = await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref));
    await bb.storage.kv.set(commitMsgKey(ref), {
      status: "running",
      message: previous?.message ?? "",
      threadId,
      forStaged: forStaged ?? (await stagedHash(wt.path)),
    } satisfies CommitMsg);
    realtimePing(ref);
    return { ok: true };
  }

  async function workspaceCommit(ref: PrRef, message: string): Promise<{ detail: string }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (wt.merging) throw new Error("A merge is in progress; finish it with Commit merge (or abort it) before committing fixes.");
    if (stagedPaths(wt).length === 0) throw new Error("Nothing is staged — stage the fixes to include first.");
    await git(wt.path, ["commit", "--quiet", "-m", message]);
    const after = await inspectWorktree(wt.path, wt.headRefName, wt.baseRefName);
    await bb.storage.kv.set(worktreeKey(ref), { ...wt, ...after });
    await bb.storage.kv.delete(commitMsgKey(ref));
    await syncFixStages(ref);
    realtimePing(ref);
    const sha = after.headSha.slice(0, 10);
    return { detail: `Committed ${sha} in the PR workspace (not pushed).` };
  }

  async function workspacePush(ref: PrRef): Promise<{ detail: string }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (wt.merging) throw new Error("A merge is in progress in the workspace; commit or abort it first.");
    if (wt.ahead === 0) throw new Error("Nothing committed to push — commit first.");
    if (wt.behind) {
      throw new Error(
        `The PR branch moved on GitHub (now ${wt.upstreamSha.slice(0, 12)}) since these changes were made; the push would be rejected. Use "Merge PR branch" in the workspace bar to merge it in first.`,
      );
    }
    const ahead = wt.ahead;
    // Plain fast-forward push of the detached HEAD to the PR branch; never forced.
    await git(wt.path, ["push", "--quiet", "origin", `HEAD:refs/heads/${wt.headRefName}`]);
    await git(wt.path, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${wt.headRefName}:refs/remotes/origin/${wt.headRefName}`]);
    await bb.storage.kv.set(worktreeKey(ref), { ...wt, ...(await inspectWorktree(wt.path, wt.headRefName, wt.baseRefName)), refreshedAt: new Date().toISOString() });
    // Pushed fixes are done: mark them, and move their comments to "done".
    {
      const state = await readState(ref);
      const now = new Date().toISOString();
      for (const it of Object.values(state.items)) {
        // Only fixes whose change is fully committed went up; staged or unstaged ones stay local.
        if (it.fix?.status === "applied" && (it.fix.pushedAt ?? null) === null && it.fix.stage === "committed") {
          it.fix.pushedAt = now;
          it.fix.stage = null;
          if (it.triage !== "wont-fix") it.triage = "done";
        }
      }
      await bb.storage.kv.set(stateKey(ref), state);
    }
    await recheckFixes(ref);
    await syncFixStages(ref);
    startDetailSync(ref);
    realtimePing(ref);
    return { detail: `Pushed ${ahead} commit(s) to ${wt.headRefName}.` };
  }

  const integrationKey = (ref: PrRef) => `integrate:${prKey(ref)}`;

  /** Accepted, unapplied fixes, highest priority first (unassessed last), then by item id. */
  async function acceptedFixes(ref: PrRef): Promise<Array<{ item: string; title: string; priority: string | null; summary: string }>> {
    const state = await readState(ref);
    return Object.entries(state.items)
      .filter(([, it]) => it.fix?.status === "ready" && (it.fix.acceptedAt ?? null) !== null)
      .map(([item, it]) => ({
        item,
        title: it.assessment?.title ?? it.fix?.summary.split(/(?<=\.)\s/)[0]?.slice(0, 140) ?? item,
        priority: it.assessment?.priority ?? null,
        summary: it.fix?.summary ?? "",
      }))
      .sort(
        (a, b) =>
          (a.priority === null ? 9 : PRIORITY_RANK[a.priority as keyof typeof PRIORITY_RANK]) -
            (b.priority === null ? 9 : PRIORITY_RANK[b.priority as keyof typeof PRIORITY_RANK]) || a.item.localeCompare(b.item),
      );
  }

  /** One worker applies every accepted fix to the workspace, merging the ones that overlap. */
  async function startIntegration(ref: PrRef, validateAfter: boolean): Promise<Integration> {
    const running = await bb.storage.kv.get<Integration>(integrationKey(ref));
    if (running?.status === "running") return running;
    const detail = await getDetail(ref);
    const wt = await requireWorktree(ref, detail.summary);
    assertNoMerge(wt);
    const accepted = await acceptedFixes(ref);
    if (accepted.length === 0) throw new Error("No accepted fixes to apply.");
    const state = await readState(ref);
    const dir = join(dirname(db.name), "integrate", `${ref.owner}--${ref.repo}--${ref.number}`.toLowerCase());
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const lines: string[] = [];
    for (const [i, a] of accepted.entries()) {
      const fix = state.items[a.item]?.fix;
      if (fix === null || fix === undefined) continue;
      const file = join(dir, `${String(i + 1).padStart(2, "0")}.patch`);
      await writeFile(file, fix.patch.endsWith("\n") ? fix.patch : `${fix.patch}\n`, "utf8");
      const notes = fix.notes.map((n) => `    - ${n.path}:${n.startLine}-${n.endLine}: ${n.note.replace(/\s+/g, " ")}`).join("\n");
      lines.push(
        `${i + 1}. item ${JSON.stringify(a.item)}${a.priority === null ? "" : ` (${a.priority})`} — patch ${file}\n   Intent: ${fix.summary.replace(/\s+/g, " ")}${notes === "" ? "" : `\n   Notes:\n${notes}`}`,
      );
    }
    const key = prKey(ref);
    const prompt = [
      `Apply ${accepted.length} accepted fix(es) for GitHub PR ${key} to its PR workspace, together, in order. The author reviewed and accepted each proposal and does not want to babysit conflicts: where fixes overlap, merge them so every fix's intent holds on top of the ones before it.`,
      prContextText(detail, wt),
      `You MAY edit files in the PR workspace ${JSON.stringify(wt.path)} for this task — nowhere else. Never commit, push, stash, reset, or copy the repo; leave the result as uncommitted changes for the author to review.`,
      `The accepted fixes, in the order to apply them:\n${lines.join("\n")}`,
      `For each one, in order: first try \`git -C ${wt.path} apply --3way --whitespace=nowarn <patch>\`. If it applies, it's "applied". If it doesn't (an earlier fix changed the same code, or the patch is stale), apply it by hand: read the patch, its intent, and its notes, and edit the files so the result achieves the same change on top of what's there now — without undoing or weakening earlier fixes — and call it "merged". If a fix truly can't be reconciled with an earlier one (they contradict), don't force it: leave it out, call it "skipped", and explain. Use "partial" if you could only land part of it.`,
      `When all are in, run the project's quick compile check on the touched packages (e.g. \`go build ./...\` and \`go vet\` on them; the equivalent for other languages) and fix only breakage your merging caused. Don't run the full test suite — that's a separate step.`,
      `Report once with ghpr_report_integration: results — one { item, status: applied|merged|partial|skipped, note } per fix (note: one sentence, what you did for it, especially for merged/partial/skipped) — and a 2–4 sentence summary including the compile check result. Then reply with one line and stop.`,
    ].join("\n\n");
    const threadId = await spawnWorker(`Apply accepted fixes: ${key}`, prompt, { ghprKind: "integrate", ghprPr: key });
    const run: Integration = {
      status: "running",
      threadId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      items: accepted.map((a) => a.item),
      results: [],
      summary: "",
      error: null,
      validateAfter,
      model: await resolveRunModel(threadId),
    };
    await bb.storage.kv.set(integrationKey(ref), run);
    realtimePing(ref);
    return run;
  }

  /** Record an integration's outcome: mark landed fixes applied, refresh the workspace, optionally validate. */
  async function finishIntegration(ref: PrRef, threadId: string, outcome: { results: Integration["results"]; summary: string } | { error: string }) {
    const run = await bb.storage.kv.get<Integration>(integrationKey(ref));
    if (run === undefined || run.threadId !== threadId || run.status !== "running") return false;
    const now = new Date().toISOString();
    if ("error" in outcome) {
      await bb.storage.kv.set(integrationKey(ref), { ...run, status: "failed", finishedAt: now, error: outcome.error });
    } else {
      const landed = new Set(outcome.results.filter((r) => r.status !== "skipped").map((r) => r.item));
      const state = await readState(ref);
      for (const item of run.items) {
        const fix = state.items[item]?.fix;
        if (fix === null || fix === undefined || !landed.has(item)) continue;
        fix.status = "applied";
        fix.appliedAt = now;
        fix.conflict = null;
      }
      await bb.storage.kv.set(stateKey(ref), state);
      await bb.storage.kv.set(integrationKey(ref), { ...run, status: "done", finishedAt: now, results: outcome.results, summary: outcome.summary });
      // Stage what landed (hand-merged edits aren't staged by git apply), so it's ready to commit.
      const wtNow = await readWorktree(ref);
      const paths = [...new Set(run.items.filter((i) => landed.has(i)).flatMap((i) => patchFiles(state.items[i]?.fix?.patch ?? "")))];
      if (wtNow !== null && paths.length > 0) {
        const changed = fileStates(wtNow);
        const present = paths.filter((p) => changed.has(p));
        if (present.length > 0) await git(wtNow.path, ["add", "-A", "--", ...present]).catch((c: unknown) => bb.log.warn(`stage after integrate: ${describe(c)}`));
      }
    }
    const wt = await readWorktree(ref);
    if (wt !== null) await bb.storage.kv.set(worktreeKey(ref), wt);
    await recheckFixes(ref);
    await syncFixStages(ref);
    realtimePing(ref);
    if (!("error" in outcome) && run.validateAfter) {
      for (const kind of VALIDATION_KINDS) void startValidation(ref, kind).catch((c: unknown) => bb.log.warn(`validate after integrate: ${describe(c)}`));
    }
    return true;
  }

  /** Re-review the workspace's local changes, or run the project's checks on them. */
  async function startValidation(ref: PrRef, kind: ValidationKind): Promise<ValidationState> {
    const detail = await getDetail(ref);
    const wt = await ensureWorktree(ref, detail.summary);
    if (wt === null) throw new Error("This PR has no workspace (no local clone of the repo under the repos directory).");
    const current = await readValidation(ref);
    if (current[kind]?.status === "running") return current;
    const fingerprint = await workspaceFingerprint(wt);
    const key = prKey(ref);
    const state = await readState(ref);
    const applied = Object.entries(state.items)
      .filter(([, it]) => it.fix !== null && it.fix !== undefined && it.fix.status === "applied")
      .map(([item, it]) => `- ${item}: ${it.fix?.summary.replace(/\s+/g, " ").slice(0, 400)}`);
    const local =
      wt.changes.length > 0 || wt.ahead > 0
        ? `The author's local changes on top of the pushed PR are \`git -C ${wt.path} diff ${wt.upstreamSha || "HEAD"}\` (committed-but-unpushed plus uncommitted edits; new files show in \`git -C ${wt.path} status\`).`
        : `There are no local changes in the workspace right now; validate the PR as pushed.`;
    const common = [
      prContextText(detail, wt),
      local,
      applied.length > 0 ? `Fixes applied from the panel (each addresses a review comment):\n${applied.join("\n")}` : null,
    ];
    const prompt =
      kind === "review"
        ? [
            `Re-review GitHub PR ${key} now that the author has made changes in the PR workspace, before they push them.`,
            ...common,
            `Run the code-review skill from the workspace: invoke the Skill tool with skill "code-review" and args "high", working from ${JSON.stringify(wt.path)} (with no target it reviews the working tree's uncommitted diff; if the changes are already committed locally, review \`git diff ${wt.upstreamSha || "HEAD"}\` instead). Then check, beyond what the skill reports: does each applied fix actually address its comment; do the changes break or contradict anything else in the PR (callers, tests, docs); anything left half-done.`,
            `Report once with ghpr_report_validation (kind "review"): verdict "pass" (ready to push), "warn" (pushable but worth a look), or "fail" (should not be pushed as is); a 2–5 sentence summary; and findings — { path, startLine, endLine, severity: blocker|issue|nit, note } on head-side lines of the workspace files. No findings is a fine answer. Then reply with one line and stop.`,
          ]
        : [
            `Validate the code in the PR workspace for GitHub PR ${key} by running its checks before the author pushes.`,
            ...common,
            `Work out how this project builds and tests (Makefile, go.mod / package.json / pyproject, the CI workflows in .github/workflows, README). Run, from ${JSON.stringify(wt.path)}: the build; the linters/vet the project uses; and the tests for the packages the PR and the local changes touch (run the whole suite too if it is reasonably fast). Never edit tracked files, never commit, never copy the repo elsewhere — build caches outside the repo are fine. If a check needs something this environment doesn't have (Docker, a database, network access, credentials), don't fake it: mark it "skipped" with the reason and the exact command the author can run.`,
            `Report once with ghpr_report_validation (kind "tests"): checks — { name, command, status: pass|fail|skipped, output } with the failing output trimmed to what matters (or why it was skipped); verdict "pass" (everything that could run passed), "warn" (passed but something was skipped), or "fail"; a 1–3 sentence summary; and findings for failures you can pin to a line. Then reply with one line and stop.`,
          ];
    const threadId = await spawnWorker(`${kind === "review" ? "Re-review" : "Run checks"}: ${key}`, prompt.filter((x): x is string => x !== null).join("\n\n"), {
      ghprKind: "validate",
      ghprPr: key,
      ghprValidate: kind,
    });
    const model = await resolveRunModel(threadId);
    return mutateValidation(ref, (v) => {
      v[kind] = {
        kind,
        status: "running",
        threadId,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        fingerprint,
        verdict: null,
        summary: "",
        checks: [],
        findings: [],
        error: null,
        model,
      };
      return v;
    });
  }

  async function workspaceDiscard(ref: PrRef): Promise<{ ok: true }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    await git(wt.path, ["reset", "--quiet", "--hard", wt.upstreamSha !== "" ? wt.upstreamSha : "HEAD"]);
    await git(wt.path, ["clean", "-fdq"]);
    await bb.storage.kv.set(worktreeKey(ref), { ...wt, ...(await inspectWorktree(wt.path, wt.headRefName, wt.baseRefName)) });
    // Fixes that were applied but never pushed are proposals again.
    await mutateAllFixes(ref, (f) => {
      if (f.status === "applied" && (f.pushedAt ?? null) === null) {
        f.status = "ready";
        f.appliedAt = null;
      }
    });
    await recheckFixes(ref);
    realtimePing(ref);
    return { ok: true };
  }

  // ---- merging base / the PR head into the workspace ----
  type MergeRun = {
    from: "base" | "head";
    target: string;
    status: "conflicted" | "resolving" | "resolved" | "failed";
    threadId: string | null;
    startedAt: string;
    summary: string;
    build: "pass" | "fail" | "skipped" | null;
    error: string | null;
  };
  const mergeKey = (ref: PrRef) => `merge:${prKey(ref)}`;

  function assertNoMerge(wt: ReviewWorktree): void {
    if (wt.merging) throw new Error(`A merge is in progress in the PR workspace (${wt.conflicts.length} conflicted file(s)); finish or abort it first.`);
  }

  async function storeWorktree(ref: PrRef, wt: ReviewWorktree): Promise<ReviewWorktree> {
    const next = { ...wt, ...(await inspectWorktree(wt.path, wt.headRefName, wt.baseRefName)) };
    Object.assign(next, await prefetchDeps(next.path, next.depsHash));
    await bb.storage.kv.set(worktreeKey(ref), next);
    return next;
  }

  /**
   * Merge origin/<base> (or origin/<head>, when the PR branch moved on GitHub)
   * into the workspace. A clean merge is committed locally; conflicts leave the
   * merge in progress for "Resolve conflicts" or Abort. Pushing stays a plain
   * fast-forward because the merge commit sits on top of origin/<head>.
   */
  async function workspaceUpdate(ref: PrRef, from: "base" | "head"): Promise<{ detail: string }> {
    const detail = await getDetail(ref);
    const wt = await requireWorktree(ref, detail.summary);
    assertNoMerge(wt);
    if (wt.changes.length > 0) throw new Error("Commit or discard the workspace's uncommitted changes first; a merge needs a clean tree.");
    const branch = from === "base" ? wt.baseRefName : wt.headRefName;
    const target = `origin/${branch}`;
    if (from === "base" && wt.baseBehind === 0) return { detail: `Already up to date with ${target}.` };
    if (from === "head" && !wt.behind) return { detail: `Already contains ${target}.` };
    const incoming = from === "base" ? wt.baseBehind : Number((await git(wt.path, ["rev-list", "--count", `HEAD..${target}`])).trim()) || 0;
    try {
      await git(wt.path, ["merge", "--no-edit", "-m", `Merge ${branch} into ${wt.headRefName}`, target]);
    } catch (cause) {
      const now = await storeWorktree(ref, wt);
      if (!now.merging) throw new Error(`git merge ${target} failed: ${describe(cause)}`);
      await bb.storage.kv.set(mergeKey(ref), {
        from,
        target,
        status: "conflicted",
        threadId: null,
        startedAt: new Date().toISOString(),
        summary: "",
        build: null,
        error: null,
      } satisfies MergeRun);
      await syncFixStages(ref);
      realtimePing(ref);
      return { detail: `Merging ${target} conflicts in ${now.conflicts.length} file(s): ${now.conflicts.join(", ")}. Resolve them here, or abort.` };
    }
    await storeWorktree(ref, wt);
    await bb.storage.kv.delete(mergeKey(ref));
    await syncFixStages(ref);
    await recheckFixes(ref);
    realtimePing(ref);
    return { detail: `Merged ${incoming} commit(s) from ${target} cleanly. The merge commit is local; push it from the workspace bar.` };
  }

  async function mergeResolve(ref: PrRef, guidance: string): Promise<{ ok: true }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (!wt.merging) throw new Error("No merge is in progress in the workspace.");
    const run = (await bb.storage.kv.get<MergeRun>(mergeKey(ref))) ?? null;
    if (run?.status === "resolving") return { ok: true };
    const key = prKey(ref);
    const target = run?.target ?? "the incoming branch";
    const offline =
      wt.depsHash !== ""
        ? ` Go dependencies are in the module cache; build and test offline: \`GOPROXY=off GOFLAGS=-mod=mod GOCACHE=$TMPDIR/gocache go build ./...\` (same env for vet/test). Never fetch modules.`
        : "";
    const prompt = [
      `Resolve the merge conflicts in the PR workspace ${JSON.stringify(wt.path)} for GitHub PR ${key} (branch ${wt.headRefName}). A merge of ${target} into it is in progress (\`git -C ${wt.path} status\`).`,
      `Conflicted files:\n${wt.conflicts.map((c) => `- ${c}`).join("\n")}`,
      `For each file: read both sides (\`git -C ${wt.path} diff\`, \`git -C ${wt.path} log --oneline --merge -- <file>\`, \`git -C ${wt.path} show :2:<file>\` for ours and \`:3:<file>\` for theirs), then edit it so it keeps the intent of BOTH sides, with no conflict markers left. Never just pick one side unless the other side's change is genuinely superseded; say so when you do.`,
      `Generated files (sqlc/dao output, mocks, *.pb.go, schema dumps, lockfiles): resolve their sources first, then regenerate them with the repo's own generator (look at its CLAUDE.md, scripts/, Makefile, go:generate lines) instead of hand-merging. If a generator needs the network or isn't installed, hand-merge carefully and say so.`,
      `Then check the result compiles (and run the tests closest to the conflicted code if quick).${offline}`,
      guidance.trim() === "" ? null : `Guidance from the author: ${guidance.trim()}`,
      `Edit files in this workspace only. Never commit, run \`git merge --continue\`/\`--abort\`, reset, stash, push, or copy the repo; you may \`git add\` files you resolved. The author reviews and commits the merge from the PR panel.`,
      `Report once with ghpr_report_merge: a 2–5 sentence summary of how each file was resolved (and anything regenerated), and build = pass | fail | skipped. Then reply with one line and stop.`,
    ]
      .filter((x): x is string => x !== null)
      .join("\n\n");
    const threadId = await spawnWorker(`Resolve merge: ${key}`, prompt, { ghprKind: "merge", ghprPr: key });
    await bb.storage.kv.set(mergeKey(ref), {
      from: run?.from ?? "base",
      target,
      status: "resolving",
      threadId,
      startedAt: run?.startedAt ?? new Date().toISOString(),
      summary: "",
      build: null,
      error: null,
    } satisfies MergeRun);
    realtimePing(ref);
    return { ok: true };
  }

  async function finishMerge(ref: PrRef, threadId: string, outcome: { summary: string; build: "pass" | "fail" | "skipped" } | { error: string }): Promise<boolean> {
    const run = await bb.storage.kv.get<MergeRun>(mergeKey(ref));
    if (run === undefined || run.threadId !== threadId || run.status !== "resolving") return false;
    const wt = await readWorktree(ref);
    if ("error" in outcome) {
      await bb.storage.kv.set(mergeKey(ref), { ...run, status: "failed", error: outcome.error });
    } else {
      // Stage what the worker resolved; files that still carry markers stay conflicted.
      if (wt !== null && wt.merging) {
        for (const f of wt.conflicts) {
          const marked = await git(wt.path, ["grep", "-n", "-I", "-e", "^<<<<<<< ", "-e", "^>>>>>>> ", "--", f]).then(() => true, () => false);
          if (!marked) await git(wt.path, ["add", "--", f]).catch(() => undefined);
        }
      }
      await bb.storage.kv.set(mergeKey(ref), { ...run, status: "resolved", summary: outcome.summary, build: outcome.build });
    }
    if (wt !== null) await storeWorktree(ref, wt);
    realtimePing(ref);
    return true;
  }

  /** Commit the in-progress merge once nothing is unmerged and no markers are left. */
  async function mergeCommit(ref: PrRef): Promise<{ detail: string }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (!wt.merging) throw new Error("No merge is in progress in the workspace.");
    if (wt.conflicts.length > 0) throw new Error(`Still unmerged: ${wt.conflicts.join(", ")}.`);
    const marked = (await git(wt.path, ["diff", "--cached", "--name-only", "-G", "^(<<<<<<<|>>>>>>>) "]).catch(() => "")).trim();
    if (marked !== "") throw new Error(`Conflict markers are still in: ${marked.split("\n").join(", ")}.`);
    await git(wt.path, ["commit", "--quiet", "--no-edit"]);
    const next = await storeWorktree(ref, wt);
    await bb.storage.kv.delete(mergeKey(ref));
    await syncFixStages(ref);
    await recheckFixes(ref);
    realtimePing(ref);
    return { detail: `Committed the merge as ${next.headSha.slice(0, 10)} in the PR workspace (not pushed). Re-review and run the checks before pushing.` };
  }

  async function mergeAbort(ref: PrRef): Promise<{ ok: true }> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (wt.merging) await git(wt.path, ["merge", "--abort"]);
    await storeWorktree(ref, wt);
    await bb.storage.kv.delete(mergeKey(ref));
    await syncFixStages(ref);
    realtimePing(ref);
    return { ok: true };
  }

  /**
   * The changes a checkout of the PR branch holds that the PR doesn't: from
   * where its history meets origin/<head> to its working tree (unpushed commits
   * plus uncommitted edits to tracked files). Diffing against origin/<head>
   * itself would count everything pushed since as a change once the branch moves.
   */
  async function strayDiff(path: string, head: string): Promise<string> {
    const base = (await git(path, ["merge-base", "HEAD", `origin/${head}`]).catch(() => "")).trim() || "HEAD";
    return git(path, ["-c", "core.quotepath=off", "diff", "--binary", base]);
  }

  const importKey = (ref: PrRef, path: string) => `import:${prKey(ref)}:${path}`;
  async function diffHash(diff: string): Promise<string> {
    const { createHash } = await import("node:crypto");
    return createHash("sha1").update(diff).digest("hex").slice(0, 16);
  }

  /** Whether the workspace already holds a patch (it reverse-applies to the workspace's files). */
  async function workspaceHasPatch(wt: ReviewWorktree, diff: string): Promise<boolean> {
    const file = join(tmpdir(), `ghpr-has-${randomUUID()}.patch`);
    await writeFile(file, diff.endsWith("\n") ? diff : `${diff}\n`, "utf8");
    try {
      await git(wt.path, ["apply", "--check", "-R", "--whitespace=nowarn", file]);
      return true;
    } catch {
      return false;
    } finally {
      await unlink(file).catch(() => undefined);
    }
  }

  /**
   * Other checkouts of this repo on the PR branch that hold changes not on
   * the PR: work the panel doesn't know about, which is easy to forget (and to
   * reply to as if it were pushed). inWorkspace: those changes are already in
   * the workspace (imported), so the checkout's copy can be discarded.
   */
  async function strayCheckouts(
    ref: PrRef,
    wt: ReviewWorktree,
  ): Promise<Array<{ path: string; changes: number; ahead: number; inWorkspace: boolean }>> {
    const source = (await checkoutMap()).get(`${ref.owner}/${ref.repo}`.toLowerCase());
    if (source === undefined) return [];
    const listing = await git(source, ["worktree", "list", "--porcelain"]).catch(() => "");
    const out: Array<{ path: string; changes: number; ahead: number; inWorkspace: boolean }> = [];
    for (const block of listing.split("\n\n")) {
      const path = block.match(/^worktree (.+)$/m)?.[1];
      const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
      if (path === undefined || path === wt.path || path.startsWith(worktreesRoot) || branch !== wt.headRefName) continue;
      const changes = (await git(path, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "")).split("\n").filter((l) => l.trim() !== "").length;
      const ahead = Number((await git(path, ["rev-list", "--count", `origin/${wt.headRefName}..HEAD`]).catch(() => "0")).trim()) || 0;
      if (changes === 0 && ahead === 0) continue;
      const diff = await strayDiff(path, wt.headRefName).catch(() => "");
      if (diff.trim() === "") continue;
      const imported = (await bb.storage.kv.get<string>(importKey(ref, path))) === (await diffHash(diff));
      out.push({ path, changes, ahead, inWorkspace: imported || (await workspaceHasPatch(wt, diff)) });
    }
    return out;
  }

  /** Copy a stray checkout's changes into the workspace, uncommitted; the checkout itself is not touched. */
  async function workspaceImport(ref: PrRef, path: string): Promise<{ detail: string }> {
    const detail = await getDetail(ref);
    const wt = await requireWorktree(ref, detail.summary);
    assertNoMerge(wt);
    const stray = (await strayCheckouts(ref, wt)).find((x) => x.path === path);
    if (stray === undefined) throw new Error(`${path} is not a checkout of ${wt.headRefName} with changes the PR lacks.`);
    if (stray.inWorkspace) return { detail: `The changes from ${path} are already in the PR workspace.` };
    const diff = await strayDiff(path, wt.headRefName);
    const file = join(tmpdir(), `ghpr-import-${randomUUID()}.patch`);
    await writeFile(file, diff.endsWith("\n") ? diff : `${diff}\n`, "utf8");
    try {
      await git(wt.path, ["apply", "--3way", "--whitespace=nowarn", file]);
    } catch (cause) {
      throw new Error(`The changes in ${path} don't apply to the workspace: ${describe(cause)}`);
    } finally {
      await unlink(file).catch(() => undefined);
    }
    // Remember it: once the workspace changes further (a merge, say) the patch
    // no longer reverse-applies, but the checkout's copy is still imported.
    await bb.storage.kv.set(importKey(ref, path), await diffHash(diff));
    await storeWorktree(ref, wt);
    await syncFixStages(ref);
    await recheckFixes(ref);
    realtimePing(ref);
    return {
      detail: `Imported the changes from ${path} into the PR workspace (uncommitted; untracked files are not copied). ${path} is unchanged — discard its copy once this is pushed.`,
    };
  }

  /**
   * Record a change made in the workspace outside a proposed fix (imported from
   * another checkout, edited by hand or in a discussion) as this comment's
   * applied fix: its diff vs origin/<head> for the given files. From then on
   * the comment tracks it like any fix: staged, committed, pushed.
   */
  async function fixAttach(ref: PrRef, item: string, paths: string[], summary: string): Promise<ItemState> {
    const wt = await readWorktree(ref);
    if (wt === null) throw new Error("This PR has no workspace.");
    if (paths.length === 0) throw new Error("Pick the files that hold this comment's change.");
    const patch = await git(wt.path, ["-c", "core.quotepath=off", "diff", wt.upstreamSha !== "" ? wt.upstreamSha : "HEAD", "--", ...paths]);
    if (patch.trim() === "") throw new Error("Those files have no changes in the workspace compared to the PR branch.");
    const now = new Date().toISOString();
    const out = await mutateItem(ref, item, (it) => {
      it.fix = {
        status: "applied",
        summary: summary.trim() === "" ? "Change made in the PR workspace outside a proposed fix." : summary.trim(),
        patch,
        notes: [],
        error: null,
        threadId: null,
        appliedAt: now,
        pushedAt: null,
        conflict: null,
        acceptedAt: null,
        stage: null,
      };
    });
    await syncFixStages(ref);
    realtimePing(ref);
    return (await readState(ref)).items[item] ?? out;
  }

  /** Files changed in the workspace vs the PR branch (committed or not), for attaching to a comment. */
  async function workspaceFiles(ref: PrRef): Promise<string[]> {
    const wt = await readWorktree(ref);
    if (wt === null) return [];
    const base = wt.upstreamSha !== "" ? wt.upstreamSha : "HEAD";
    return (await git(wt.path, ["-c", "core.quotepath=off", "diff", "--name-only", base]).catch(() => "")).split("\n").filter((l) => l !== "");
  }

  /** Worker threads that ran in (or on) the workspace, newest kinds first; each can be opened in the discussion pane. */
  async function workspaceRuns(ref: PrRef): Promise<Array<{ item: string; label: string; threadId: string; status: string }>> {
    const out: Array<{ item: string; label: string; threadId: string; status: string }> = [];
    const merge = await bb.storage.kv.get<MergeRun>(mergeKey(ref));
    if (merge?.threadId) out.push({ item: "w:merge", label: `Resolve merge of ${merge.target}`, threadId: merge.threadId, status: merge.status });
    const integration = await bb.storage.kv.get<Integration>(integrationKey(ref));
    if (integration?.threadId) out.push({ item: "w:integrate", label: "Apply accepted fixes", threadId: integration.threadId, status: integration.status });
    const validation = await readValidation(ref);
    if (validation.review?.threadId) out.push({ item: "w:review", label: "Re-review", threadId: validation.review.threadId, status: validation.review.status });
    if (validation.tests?.threadId) out.push({ item: "w:tests", label: "Build & tests", threadId: validation.tests.threadId, status: validation.tests.status });
    const cm = await bb.storage.kv.get<CommitMsg>(commitMsgKey(ref));
    if (cm?.threadId) out.push({ item: "w:commitmsg", label: "Commit message", threadId: cm.threadId, status: cm.status });
    return out;
  }

  // ---- RPC ----
  bb.rpc.register(rpcContract, {
    prs_list: ({ refresh }) => listPrs(refresh),
    pr_get: async (ref) => {
      const detail = await getDetail(ref);
      if (Date.now() - Date.parse(detail.fetchedAt) >= DETAIL_TTL_MS) startDetailSync(ref);
      return { detail, syncing: syncing.has(prKey(ref)) };
    },
    pr_refresh: (ref) => {
      startDetailSync(ref);
      return { syncing: true };
    },
    triage_set: ({ ref, item, triage }) => mutateItem(ref, item, (it) => void (it.triage = triage)),
    draft_start: ({ ref, item, guidance }) => startDraft(ref, item, guidance),
    draft_save: ({ ref, item, text }) =>
      mutateItem(ref, item, (it) => {
        it.draft = text;
        if (it.draftStatus === "pending") it.draftStatus = "ready";
      }),
    reply_post: async ({ ref, item, body, replyTo, resolve }) => {
      const url = await postReply(ref, body, replyTo);
      if (resolve !== null) await resolveThread(resolve, true).catch((cause) => bb.log.warn(`resolve: ${describe(cause)}`));
      await mutateItem(ref, item, (it) => {
        it.postedAt = new Date().toISOString();
        it.draft = null;
        it.draftStatus = null;
      });
      startDetailSync(ref);
      return { url };
    },
    react: async ({ ref, commentId, kind, content, on }) => {
      await setReaction(ref, commentId, kind, content, on);
      startDetailSync(ref);
      return { ok: true as const };
    },
    thread_resolve: async ({ ref, threadId, resolved }) => {
      await resolveThread(threadId, resolved);
      startDetailSync(ref);
      return { ok: true as const };
    },
    fix_start: ({ ref, item, guidance }) => startFix(ref, item, guidance),
    discuss_open: async ({ ref, item, create }) => {
      if (!create) {
        const existing = (await readState(ref)).items[item]?.discussThreadId ?? null;
        if (existing === null) return { threadId: null };
        const alive = await bb.sdk.threads.get({ threadId: existing }).then(() => true, () => false);
        return { threadId: alive ? existing : null };
      }
      return { threadId: await openDiscussion(ref, item) };
    },
    review_start: ({ ref, guidance }) => startReview(ref, guidance),
    finding_set: async ({ ref, findingId, status }) =>
      mutateReview(ref, (r) => {
        const f = r.findings.find((x) => x.id === findingId);
        if (f === undefined) throw new Error("Finding not found.");
        if (f.status !== "posted") f.status = status;
        return r;
      }),
    finding_post: ({ ref, findingId, body, target }) => postFinding(ref, findingId, body, target),
    walkthrough_start: (ref) => startWalkthrough(ref),
    suggest_start: ({ ref, ids }) => startSuggest(ref, ids),
    verify_start: ({ ref, ids }) => startVerify(ref, ids),
    discuss_sync: ({ ref, item }) => syncFromDiscussion(ref, item),
    finding_set_target: async ({ ref, findingId, target }) => {
      await mutateReview(ref, (r) => {
        const f = r.findings.find((x) => x.id === findingId);
        if (f !== undefined) f.target = target;
      });
      return { ok: true as const };
    },
    finding_update_posted: ({ ref, findingId, body, target }) => updatePostedFinding(ref, findingId, body, target),
    finding_locate: (ref) => startLocate(ref),
    comments_analyze: (ref) => startAnalysis(ref),
    fix_annotate: async ({ ref, item }) => {
      await startAnnotate(ref, item);
      return { ok: true as const };
    },
    file_at_head: ({ ref, path }) => fileAtHead(ref, path),
    files_at_head: async ({ ref, paths }) => ({ files: await filesAtHead(ref, paths) }),
    pr_hide: async ({ ref, hidden }) => ({ hidden: await setHidden(ref, hidden) }),
    model_get: async () => ({ selection: await readWorkerModel(), fallback: await fallbackWorkerModel() }),
    model_set: async ({ selection }) => {
      if (selection === null) await bb.storage.kv.delete(WORKER_MODEL_KEY);
      else await bb.storage.kv.set(WORKER_MODEL_KEY, selection);
      bb.realtime.publish(CHANGED, { kind: "model" });
      return { ok: true as const };
    },
    fix_apply: ({ ref, item }) => applyFix(ref, item),
    workspace_get: (ref) => workspaceGet(ref),
    workspace_commit: ({ ref, message }) => workspaceCommit(ref, message),
    workspace_stage: ({ ref, items, stage }) => workspaceStage(ref, items, stage),
    commit_message_draft: (ref) => draftCommitMessage(ref),
    workspace_push: (ref) => workspacePush(ref),
    validate_start: ({ ref, kind }) => startValidation(ref, kind),
    risk_get: (ref) => readRisk(ref),
    risk_start: (ref) => startRisk(ref),
    risk_tag_title: ({ ref, level }) => tagTitle(ref, level),
    fix_accept: ({ ref, item, accepted }) =>
      mutateItem(ref, item, (it) => {
        if (it.fix !== null && it.fix.status === "ready") it.fix.acceptedAt = accepted ? new Date().toISOString() : null;
      }),
    integrate_start: ({ ref, validateAfter }) => startIntegration(ref, validateAfter),
    workspace_discard: (ref) => workspaceDiscard(ref),
    workspace_update: ({ ref, from }) => workspaceUpdate(ref, from),
    merge_resolve: ({ ref, guidance }) => mergeResolve(ref, guidance),
    merge_commit: (ref) => mergeCommit(ref),
    merge_abort: (ref) => mergeAbort(ref),
    workspace_import: ({ ref, path }) => workspaceImport(ref, path),
    workspace_runs: (ref) => workspaceRuns(ref),
    fix_attach: ({ ref, item, paths, summary }) => fixAttach(ref, item, paths, summary),
    workspace_files: (ref) => workspaceFiles(ref),
    fix_discard: ({ ref, item }) => mutateItem(ref, item, (it) => void (it.fix = null)),
    checkout_get: (ref) => checkoutFor(ref, null),
  });

  // ---- CLI ----
  bb.cli.register(
    defineCli({
      name: "github-prs",
      summary: "Your open GitHub PRs and their review-comment workbench",
      commands: {
        list: cliCommand({
          summary: "List your open PRs (same query as the panel)",
          options: {
            refresh: { type: "boolean", description: "Bypass the 60s cache" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            let prs: PrSummary[];
            let error: string | null = null;
            if (input.options.refresh === true) {
              prs = await fetchList();
              await bb.storage.kv.set(LIST_KEY, { prs, fetchedAt: new Date().toISOString() });
              bb.realtime.publish(CHANGED, { kind: "list" });
              pruneDetails(prs);
              prefetchDetails(prs);
            } else {
              ({ prs, error } = await listPrs(false));
            }
            const hiddenKeys = new Set(await readHidden());
            prs = prs.filter((p) => !hiddenKeys.has(prKey(p)));
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(prs)}\n` };
            const lines = prs.map(
              (p) =>
                `${prKey(p).padEnd(44)} ${String(p.unresolvedThreads).padStart(2)} open threads  ${p.checksState ?? "-"}  ${p.title}`,
            );
            const suffix = error === null ? "" : `\n(warning: refresh failed: ${error})`;
            return { exitCode: 0, stdout: `${lines.join("\n") || "No open PRs."}${suffix}\n` };
          },
        }),
        workspace: cliCommand({
          summary: "Print a PR's workspace path and state (sets it up if needed); do PR work there, not in a checkout",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            const detail = await getDetail(ref);
            const wt = await requireWorktree(ref, detail.summary);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(wt)}\n` };
            const bits = [
              `${wt.changes.length} uncommitted`,
              `${wt.ahead} commit(s) not pushed`,
              wt.behind ? "PR branch moved on GitHub" : null,
              wt.baseBehind > 0 ? `${wt.baseBehind} commit(s) behind origin/${wt.baseRefName}` : null,
              wt.merging ? `merge in progress (${wt.conflicts.length} conflicted)` : null,
            ].filter((x): x is string => x !== null);
            return { exitCode: 0, stdout: `${wt.path}\n${wt.headRefName} @ ${wt.headSha.slice(0, 10)} · ${bits.join(" · ")}\n` };
          },
        }),
        review: cliCommand({
          summary: "Start a review round on a PR (findings land in the panel's Review tab)",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          options: { guidance: { type: "string", description: "Extra guidance for this round" } },
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            const review = await startReview(ref, input.options.guidance ?? "");
            return {
              exitCode: 0,
              stdout: `Review round ${review.round} ${review.status} (worker thread ${review.threadId ?? "?"}). Findings appear in the PR panel's Review tab.\n`,
            };
          },
        }),
        walkthrough: cliCommand({
          summary: "Build a ground-up walkthrough of a PR (appears in the panel's Walkthrough tab)",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            const w = await startWalkthrough(ref);
            return { exitCode: 0, stdout: `Walkthrough ${w.status} (worker thread ${w.threadId ?? "?"}).\n` };
          },
        }),
        hide: cliCommand({
          summary: "Hide a PR from the panel's lists (or --show to bring it back)",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          options: { show: { type: "boolean", description: "Unhide instead" } },
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            const show = input.options.show === true;
            await setHidden(ref, !show);
            return { exitCode: 0, stdout: `${show ? "Unhid" : "Hid"} ${prKey(ref)}.\n` };
          },
        }),
        annotate: cliCommand({
          summary: "Add per-change notes to a comment's existing proposed fix",
          positionals: [
            { name: "pr", description: "owner/repo#number", required: true },
            { name: "item", description: "Comment item id (review thread id or ic:<id>)", required: true },
          ],
          async run(input) {
            await startAnnotate(parseKey(input.positionals.pr), input.positionals.item);
            return { exitCode: 0, stdout: "Annotating the proposed fix; notes appear in the Proposed fix tab.\n" };
          },
        }),
        analyze: cliCommand({
          summary: "Rank and explain the review comments on one of your PRs (Comments tab)",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          async run(input) {
            const a = await startAnalysis(parseKey(input.positionals.pr));
            return { exitCode: 0, stdout: `Analysis ${a.status} (worker thread ${a.threadId ?? "?"}).\n` };
          },
        }),
        locate: cliCommand({
          summary: "Find 'where to look' code locations for a PR's findings that lack them",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          async run(input) {
            const r = await startLocate(parseKey(input.positionals.pr));
            return { exitCode: 0, stdout: r.locating ? `Locating (worker thread ${r.locateThreadId ?? "?"}).\n` : "Nothing to locate.\n" };
          },
        }),
        findings: cliCommand({
          summary: "List a PR's review findings and their status",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            await backfillRunModels(ref);
            const review = (await readState(ref)).review ?? emptyReview();
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(review)}\n` };
            const lines = review.findings.map(
              (f) => `[${f.status.padEnd(9)}] ${(f.priority ?? "medium").padEnd(8)} ${f.severity.padEnd(8)} ${f.confidence === "plausible" ? "?" : " "} ${f.path}${f.line === null ? "" : `:${f.line}`}  ${f.title}`,
            );
            return {
              exitCode: 0,
              stdout: `round ${review.round} ${review.status}${review.model === null ? "" : ` on ${review.model.model} (${review.model.reasoningLevel})`}${review.error === null ? "" : ` (${review.error})`}\n${lines.join("\n")}\n`,
            };
          },
        }),
        comments: cliCommand({
          summary: "List a PR's unresolved review threads with triage state",
          positionals: [{ name: "pr", description: "owner/repo#number", required: true }],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input) {
            const ref = parseKey(input.positionals.pr);
            const detail = await fetchDetail(ref);
            const rows = detail.threads
              .filter((t) => !t.isResolved)
              .map((t) => ({
                item: t.id,
                where: `${t.path}${t.line === null ? "" : `:${t.line}`}`,
                author: t.comments[0]?.author ?? "?",
                excerpt: (t.comments[0]?.body ?? "").replace(/\s+/g, " ").slice(0, 100),
                triage: detail.items[t.id]?.triage ?? "pending",
              }));
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(rows)}\n` };
            return {
              exitCode: 0,
              stdout: `${rows.map((r) => `[${r.triage.padEnd(8)}] ${r.where}  ${r.author}: ${r.excerpt}`).join("\n") || "No unresolved threads."}\n`,
            };
          },
        }),
      },
    }),
  );
}
