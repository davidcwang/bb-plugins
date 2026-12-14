// bb-plugin-github-prs — frontend: a "Pull Requests" sidebar page.
//
// Root: your open PRs (server search query). A PR opens a GitHub-like view —
// Overview / Files / Comments — where each review thread carries triage state,
// an AI-draftable reply you edit and post, reactions, resolve, and a proposed
// fix you can preview as a diff and apply to the local checkout.
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  definePluginApp,
  experimental_Diff as Diff,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useCodeTheme as useCodeTheme,
  Markdown,
  ThreadChat,
  UrlLink,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { PatchDiff } from "@pierre/diffs/react";
import mermaid from "mermaid";
import type { rpcContract } from "./server";
import {
  CHANGED,
  REACTIONS,
  REACTION_EMOJI,
  emptyItem,
  prKey,
  type Finding,
  type FindingRef,
  type FixNote,
  type Fix,
  type Assessment,
  commentTarget,
  describeTarget,
  type IssueComment,
  type ItemState,
  type PrDetail,
  type ReviewWorktree,
  type Risk,
  type RiskLevel,
  titleRisk,
  type ValidationKind,
  type ValidationRun,
  type ValidationState,
  type Integration,
  type PrFile,
  type PrRef,
  type PrSummary,
  type ReactionGroup,
  type Reaction,
  type ReviewThread,
  type Triage,
  type Priority,
  PRIORITY_RANK,
  type RunModel,
  type Walkthrough,
  type WorkerModel,
} from "./shared";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** Split a possibly multi-file unified patch into per-file patches for <Diff>. */
function splitPatch(patch: string): Array<{ path: string; patch: string }> {
  // Files start at "diff --git", or at a bare "--- a/x" + "+++ b/x" pair
  // (agents often omit the diff --git line; git apply accepts both).
  const lines = patch.split("\n");
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("diff --git ")) starts.push(i);
    else if (lines[i].startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const prev = starts.length === 0 ? -1 : starts[starts.length - 1];
      // part of the current diff --git header, not a new file
      const inHeader = prev >= 0 && lines[prev].startsWith("diff --git ") && !lines.slice(prev + 1, i).some((l) => l.startsWith("@@"));
      if (!inHeader) starts.push(i);
    }
  }
  if (starts.length === 0) return patch.trim() === "" ? [] : [{ path: "patch", patch }];
  return starts.map((start, n) => {
    const chunk = lines.slice(start, starts[n + 1] ?? lines.length).join("\n");
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(chunk)?.[1];
    const minus = /^--- (?:a\/)?(.+)$/m.exec(chunk)?.[1];
    const git = /^diff --git a\/(.+?) b\//.exec(chunk)?.[1];
    const path = (plus !== undefined && plus !== "/dev/null" ? plus : undefined) ?? git ?? (minus !== "/dev/null" ? minus : undefined) ?? "patch";
    return { path: path.trim(), patch: chunk.endsWith("\n") ? chunk : `${chunk}\n` };
  });
}

/** useState that survives navigation and reloads, per key (localStorage, JSON). */
function useRemembered<T>(key: string, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const read = useCallback((): T => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const [value, setValue] = useState<T>(read);
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    lastKey.current = key;
    setValue(read());
  }
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const v = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        try {
          if (v === null || v === undefined) window.localStorage.removeItem(key);
          else window.localStorage.setItem(key, JSON.stringify(v));
        } catch {
          /* storage full or unavailable */
        }
        return v;
      });
    },
    [key],
  );
  return [value, set];
}

function Chip({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "good" | "bad" | "warn" | "accent" }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        tone === "muted" && "border-border text-muted-foreground",
        tone === "good" && "border-green-600/40 text-green-600 dark:text-green-400",
        tone === "bad" && "border-destructive/40 text-destructive",
        tone === "warn" && "border-yellow-600/40 text-yellow-600 dark:text-yellow-400",
        tone === "accent" && "border-primary/40 text-primary",
      )}
    >
      {children}
    </span>
  );
}

function checksChip(state: string | null): ReactNode {
  if (state === null) return null;
  const tone = state === "SUCCESS" ? "good" : state === "PENDING" || state === "EXPECTED" ? "warn" : "bad";
  return <Chip tone={tone}>checks {state.toLowerCase()}</Chip>;
}

/** Where you stand on a PR you're reviewing. */
function myReviewChip(pr: PrSummary): ReactNode {
  if (pr.reviewRequested) return <Chip tone="accent">{pr.myReviewState === null ? "review requested" : "re-requested"}</Chip>;
  switch (pr.myReviewState) {
    case "APPROVED":
      return <Chip tone="good">you approved</Chip>;
    case "CHANGES_REQUESTED":
      return <Chip tone="bad">you requested changes</Chip>;
    case "COMMENTED":
      return <Chip tone="warn">you commented</Chip>;
    case "DISMISSED":
      return <Chip tone="warn">your review was dismissed</Chip>;
    default:
      return null;
  }
}

function decisionChip(decision: string | null): ReactNode {
  if (decision === null) return null;
  const tone = decision === "APPROVED" ? "good" : decision === "CHANGES_REQUESTED" ? "bad" : "warn";
  return <Chip tone={tone}>{decision.toLowerCase().replace("_", " ")}</Chip>;
}

function Spinner({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <Icon name="Loader" className="size-3.5 animate-spin" />
      {label}
    </span>
  );
}

/** Non-blocking freshness indicator: GitHub data refreshes in the background. */
function SyncBadge({ syncing, fetchedAt }: { syncing: boolean; fetchedAt: string | null }) {
  return syncing ? (
    <span className="inline-flex items-center gap-1 rounded-full border border-yellow-600/40 px-2 py-0.5 text-[11px] text-yellow-600 dark:text-yellow-400">
      <Icon name="RefreshCw" className="size-3 animate-spin" /> syncing
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
      <Icon name="Check" className="size-3" /> synced{fetchedAt === null ? "" : ` ${ago(fetchedAt)}`}
    </span>
  );
}

// ---------------------------------------------------------------- stacks

/**
 * Group PRs into stacks: a PR whose base branch is another listed PR's head
 * branch sits on top of it. Each block is one stack ordered bottom-first
 * (the review order); standalone PRs are single-element blocks. Blocks keep
 * the recency order of their most recently updated member.
 */
function stackBlocks(prs: PrSummary[]): PrSummary[][] {
  const key = (p: PrSummary) => prKey(p);
  const byHead = new Map(prs.map((p) => [`${p.owner}/${p.repo}:${p.headRefName}`, p]));
  const parentOf = (p: PrSummary): PrSummary | undefined => {
    const par = byHead.get(`${p.owner}/${p.repo}:${p.baseRefName}`);
    return par !== undefined && key(par) !== key(p) ? par : undefined;
  };
  const rootOf = (p: PrSummary): PrSummary => {
    const seen = new Set([key(p)]);
    let cur = p;
    for (;;) {
      const par = parentOf(cur);
      if (par === undefined || seen.has(key(par))) return cur;
      seen.add(key(par));
      cur = par;
    }
  };
  const depthOf = (p: PrSummary): number => {
    const seen = new Set([key(p)]);
    let cur = p;
    let d = 0;
    for (;;) {
      const par = parentOf(cur);
      if (par === undefined || seen.has(key(par))) return d;
      d += 1;
      seen.add(key(par));
      cur = par;
    }
  };
  const groups = new Map<string, PrSummary[]>();
  for (const p of prs) {
    const r = key(rootOf(p));
    groups.set(r, [...(groups.get(r) ?? []), p]);
  }
  const blocks: PrSummary[][] = [];
  const emitted = new Set<string>();
  for (const p of prs) {
    const r = key(rootOf(p));
    if (emitted.has(r)) continue;
    emitted.add(r);
    blocks.push([...(groups.get(r) ?? [p])].sort((a, b) => depthOf(a) - depthOf(b)));
  }
  return blocks;
}

// ---------------------------------------------------------------- PR list

function PrListPage({ onOpen }: { onOpen: (ref: PrRef) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [prs, setPrs] = useState<PrSummary[] | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [listTab, setListTab] = useState<"mine" | "review">(() =>
    window.localStorage.getItem("ghpr:listTab") === "review" ? "review" : "mine",
  );
  const [hidden, setHidden] = useState<string[]>([]);
  const hiddenSet = new Set(hidden);
  const visible = (prs ?? []).filter((p) => !hiddenSet.has(prKey(p)));
  const hiddenPrs = (prs ?? []).filter((p) => hiddenSet.has(prKey(p)));
  const toggleHidden = (pr: PrSummary, hide: boolean) => {
    setHidden((h) => (hide ? [...h, prKey(pr)] : h.filter((k) => k !== prKey(pr))));
    rpc.call("pr_hide", { ref: { owner: pr.owner, repo: pr.repo, number: pr.number }, hidden: hide }).then(
      (r) => setHidden(r.hidden),
      (c) => setError(describe(c)),
    );
  };
  const mine = visible.filter((p) => p.role !== "reviewer");
  const reviewing = visible.filter((p) => p.role === "reviewer");
  // Approved and not re-requested: done for now, shown apart until merged.
  const isDone = (p: PrSummary) => p.myReviewState === "APPROVED" && !p.reviewRequested;
  const toReview = reviewing.filter((p) => !isDone(p));
  const approved = reviewing.filter(isDone);
  const load = useCallback(
    (refresh: boolean) => {
      if (refresh) setSyncing(true);
      rpc
        .call("prs_list", { refresh })
        .then((r) => {
          setPrs(r.prs);
          setHidden(r.hidden);
          setFetchedAt(r.fetchedAt);
          setSyncing(r.syncing);
          setError(r.error);
        })
        .catch((cause) => {
          setSyncing(false);
          setError(describe(cause));
        });
    },
    [rpc],
  );
  useEffect(() => load(false), [load]);
  useRealtime(CHANGED, (payload: unknown) => {
    const p = payload as { kind?: string; message?: string };
    if (p?.kind === "list") load(false);
    else if (p?.kind === "list-error") {
      setSyncing(false);
      setError(p.message ?? "Background refresh failed.");
    }
  });
  return (
    <div className="mx-auto w-full max-w-3xl space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {prs === null ? "Loading…" : `${prs.length} open PR${prs.length === 1 ? "" : "s"}`}
        </p>
        <div className="flex items-center gap-2">
          <SyncBadge syncing={syncing} fetchedAt={fetchedAt} />
          <Button variant="outline" size="sm" onClick={() => load(true)} disabled={syncing}>
            <Icon name="RefreshCw" className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>
      {error !== null && (
        <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-1 border-b border-border">
        {(
          [
            ["mine", "My PRs", mine.length],
            ["review", "Needs review", toReview.length],
          ] as Array<["mine" | "review", string, number]>
        ).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setListTab(id);
              window.localStorage.setItem("ghpr:listTab", id);
            }}
            className={cn(
              "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-sm transition-colors",
              listTab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
            {count > 0 && <span className="rounded-full bg-muted px-1.5 text-[11px] text-muted-foreground">{count}</span>}
          </button>
        ))}
      </div>
      {prs !== null && (listTab === "mine" ? mine : toReview).length === 0 && (
        <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          {listTab === "mine" ? "No open PRs match the search query (plugin settings)." : "Nothing waiting on your review."}
        </div>
      )}
      <div className="space-y-2">
        {stackBlocks(listTab === "mine" ? mine : toReview).map((block) =>
          block.length === 1 ? (
            <PrRows key={prKey(block[0])} prs={block} onOpen={onOpen} onHide={(p) => toggleHidden(p, true)} />
          ) : (
            <div key={prKey(block[0])} className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-2">
              <p className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                <Icon name="Layers" className="size-3.5" />
                Stack of {block.length} — review in this order
              </p>
              <PrRows prs={block} onOpen={onOpen} numbered onHide={(p) => toggleHidden(p, true)} />
            </div>
          ),
        )}
      </div>
      {listTab === "review" && approved.length > 0 && (
        <details className="group" open>
          <summary className="flex cursor-pointer list-none items-center gap-1.5 pt-2 text-xs font-medium text-muted-foreground">
            <Icon name="ChevronRight" className="size-3 transition-transform group-open:rotate-90" />
            Approved — not merged yet ({approved.length})
          </summary>
          <div className="mt-2 space-y-2 opacity-80">
            {stackBlocks(approved).map((block) =>
              block.length === 1 ? (
                <PrRows key={prKey(block[0])} prs={block} onOpen={onOpen} onHide={(p) => toggleHidden(p, true)} />
              ) : (
                <div key={prKey(block[0])} className="space-y-2 rounded-lg border border-border p-2">
                  <p className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-muted-foreground">
                    <Icon name="Layers" className="size-3.5" />
                    Stack of {block.length}
                  </p>
                  <PrRows prs={block} onOpen={onOpen} numbered onHide={(p) => toggleHidden(p, true)} />
                </div>
              ),
            )}
          </div>
        </details>
      )}
      {hiddenPrs.filter((p) => (listTab === "mine" ? p.role !== "reviewer" : p.role === "reviewer")).length > 0 && (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 pt-2 text-xs font-medium text-muted-foreground">
            <Icon name="ChevronRight" className="size-3 transition-transform group-open:rotate-90" />
            Hidden ({hiddenPrs.filter((p) => (listTab === "mine" ? p.role !== "reviewer" : p.role === "reviewer")).length})
          </summary>
          <div className="mt-2 opacity-60">
            <PrRows
              prs={hiddenPrs.filter((p) => (listTab === "mine" ? p.role !== "reviewer" : p.role === "reviewer"))}
              onOpen={onOpen}
              onHide={(p) => toggleHidden(p, false)}
              hideLabel="Unhide"
            />
          </div>
        </details>
      )}
    </div>
  );
}

const RISK_LOOK: Record<RiskLevel, { label: string; cls: string; hint: string }> = {
  low: { label: "low risk", cls: "border-green-600/40 bg-green-600/10 text-green-700 dark:text-green-400", hint: "safe to skim" },
  med: { label: "med risk", cls: "border-yellow-500/50 bg-yellow-500/10 text-yellow-700 dark:text-yellow-400", hint: "normal careful review" },
  high: { label: "high risk", cls: "border-red-600/50 bg-red-600/10 text-red-700 dark:text-red-400", hint: "review line by line" },
};

function RiskBadge({ risk, headSha }: { risk: Risk | null; headSha?: string }) {
  if (risk === null) return null;
  if (risk.level === null) {
    return risk.status === "running" ? <Chip>rating risk…</Chip> : null;
  }
  const look = RISK_LOOK[risk.level];
  const stale = headSha !== undefined && headSha !== "" && risk.headSha !== headSha;
  return (
    <span
      title={`${look.hint}\n${risk.reasons.map((r) => `• ${r}`).join("\n")}`}
      className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold", look.cls, stale && "opacity-60")}
    >
      {look.label}
      {(stale || risk.status === "running") && <span className="font-normal">{risk.status === "running" ? "· re-rating" : "· older push"}</span>}
    </span>
  );
}

/** The PR's risk rating, why, where to look — and for your own PR, a title tag. */
function RiskPanel({ rpc, refObj, title, mine, onError }: { rpc: Rpc; refObj: PrRef; title: string; mine: boolean; onError: (m: string) => void }) {
  const [risk, setRisk] = useState<Risk | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useRemembered<boolean>("ghpr:risk:open", false);
  const key = prKey(refObj);
  const load = useCallback(() => {
    rpc.call("risk_get", refObj).then(setRisk, () => undefined);
  }, [rpc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => load(), [load]);
  useRealtime(CHANGED, (payload: unknown) => {
    const p = payload as { key?: string; kind?: string };
    if (p?.key === key || p?.kind === "list") load();
  });
  const act = (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    work()
      .then(load)
      .catch((c) => onError(describe(c)))
      .finally(() => setBusy(null));
  };
  const declared = titleRisk(title);
  const level = risk?.level ?? null;
  return (
    <div className="mt-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Risk</span>
        {level !== null ? <RiskBadge risk={risk} /> : risk?.status === "running" ? <Spinner label="Rating risk…" /> : <span className="text-muted-foreground">not rated</span>}
        {level !== null && <span className="text-muted-foreground">{RISK_LOOK[level].hint}</span>}
        {declared !== null && (
          <span className="text-muted-foreground">
            · title says <span className="font-mono">[{declared}-risk]</span>
            {level !== null && declared !== level && <span className="text-yellow-600 dark:text-yellow-400"> (differs)</span>}
          </span>
        )}
        {risk?.reasons.length ? (
          <button type="button" className="text-muted-foreground underline-offset-2 hover:underline" onClick={() => setOpen(!open)}>
            {open ? "hide why" : "why?"}
          </button>
        ) : null}
        <div className="flex-1" />
        {mine && level !== null && declared !== level && (
          <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("tag", () => rpc.call("risk_tag_title", { ref: refObj, level }))}>
            {busy === "tag" ? <Icon name="Loader" className="size-3 animate-spin" /> : null}
            Tag title [{level}-risk]
          </Button>
        )}
        {mine && declared !== null && (
          <Button size="sm" variant="ghost" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("tag", () => rpc.call("risk_tag_title", { ref: refObj, level: null }))}>
            Remove tag
          </Button>
        )}
        <Button size="sm" variant="ghost" className="h-6 text-[11px]" disabled={busy !== null || risk?.status === "running"} onClick={() => act("rate", () => rpc.call("risk_start", refObj))}>
          <Icon name="RefreshCw" className="size-3" /> {level === null ? "Rate" : "Re-rate"}
        </Button>
      </div>
      {open && risk !== null && (
        <div className="mt-1.5 grid gap-x-6 gap-y-1 rounded-md border border-border bg-card px-3 py-2 md:grid-cols-2">
          <div>
            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Why</div>
            <ul className="list-disc space-y-0.5 pl-4">
              {risk.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
          {risk.focus.length > 0 && (
            <div>
              <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Look hardest at</div>
              <ul className="list-disc space-y-0.5 pl-4">
                {risk.focus.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="text-[10px] text-muted-foreground md:col-span-2">
            {risk.assessedAt !== null && `rated ${ago(risk.assessedAt)} at ${risk.headSha.slice(0, 8)}`}
            {runModelLabel(risk.model) !== null && ` · ${runModelLabel(risk.model)}`}
            {" · "}review rounds on this PR run code-review at {level === "high" ? "xhigh" : level === "low" ? "medium" : "high"} effort
          </div>
        </div>
      )}
    </div>
  );
}

function PrRows({
  prs,
  onOpen,
  numbered = false,
  onHide,
  hideLabel = "Hide",
}: {
  prs: PrSummary[];
  onOpen: (ref: PrRef) => void;
  numbered?: boolean;
  /** Hide (or unhide) a PR from the list. */
  onHide?: (pr: PrSummary) => void;
  hideLabel?: string;
}) {
  return (
      <ul className="space-y-2">
        {prs.map((pr, i) => (
          <li key={prKey(pr)} className="group/row flex items-start gap-2">
            {numbered && (
              <span className="mt-3 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-semibold text-primary">
                {i + 1}
              </span>
            )}
            <button
              type="button"
              onClick={() => onOpen(pr)}
              className="w-full min-w-0 flex-1 rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary/40"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{pr.title}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="font-mono">
                      {pr.owner}/{pr.repo}#{pr.number}
                    </span>
                    <span className="font-mono">
                      {pr.headRefName} → {pr.baseRefName}
                    </span>
                    <span>updated {ago(pr.updatedAt)}</span>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <div className="flex items-center gap-1.5">
                    <RiskBadge risk={pr.risk} headSha={pr.headSha} />
                    {pr.isDraft && <Chip>draft</Chip>}
                    {pr.role === "reviewer" && myReviewChip(pr)}
                    {decisionChip(pr.reviewDecision)}
                    {checksChip(pr.checksState)}
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="text-green-600 dark:text-green-400">+{pr.additions}</span>
                    <span className="text-destructive">−{pr.deletions}</span>
                    {pr.unresolvedThreads > 0 && (
                      <span className="inline-flex items-center gap-1">
                        <Icon name="MessageSquare" className="size-3.5" />
                        {pr.unresolvedThreads}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </button>
            {onHide !== undefined && (
              <button
                type="button"
                onClick={() => onHide(pr)}
                title={`${hideLabel} ${prKey(pr)}`}
                aria-label={`${hideLabel} ${prKey(pr)}`}
                className="mt-2.5 shrink-0 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus:opacity-100 group-hover/row:opacity-100"
              >
                {hideLabel}
              </button>
            )}
          </li>
        ))}
      </ul>
  );
}

// ---------------------------------------------------------- shared pieces

function ReactionBar({
  groups,
  busy,
  onToggle,
}: {
  groups: ReactionGroup[];
  busy: boolean;
  onToggle: (content: Reaction, on: boolean) => void;
}) {
  const [picking, setPicking] = useState(false);
  const have = new Map(groups.map((g) => [g.content, g]));
  return (
    <div className="flex flex-wrap items-center gap-1">
      {groups.map((g) => (
        <button
          key={g.content}
          type="button"
          disabled={busy}
          onClick={() => onToggle(g.content, !g.viewerReacted)}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-xs transition-colors",
            g.viewerReacted ? "border-primary/50 bg-primary/10" : "border-border hover:border-primary/40",
          )}
          title={g.viewerReacted ? "Remove your reaction" : "React"}
        >
          <span>{REACTION_EMOJI[g.content]}</span>
          <span className="text-muted-foreground">{g.count}</span>
        </button>
      ))}
      {picking ? (
        <span className="inline-flex items-center gap-0.5 rounded-full border border-border px-1 py-0.5">
          {REACTIONS.filter((r) => !have.get(r)?.viewerReacted).map((r) => (
            <button
              key={r}
              type="button"
              disabled={busy}
              className="rounded px-0.5 text-sm hover:bg-accent"
              onClick={() => {
                setPicking(false);
                onToggle(r, true);
              }}
            >
              {REACTION_EMOJI[r]}
            </button>
          ))}
          <button type="button" className="px-1 text-xs text-muted-foreground" onClick={() => setPicking(false)}>
            ×
          </button>
        </span>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => setPicking(true)}
          className="rounded-full border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:border-primary/40"
          title="Add reaction"
        >
          <Icon name="Smile" className="size-3.5" />
        </button>
      )}
    </div>
  );
}

const TRIAGE_LABEL: Record<Triage, string> = {
  pending: "Pending",
  address: "Address",
  "wont-fix": "Won't fix",
  done: "Done",
};
const TRIAGE_ICON: Record<Triage, string> = {
  pending: "Circle",
  address: "CircleDot",
  "wont-fix": "CircleX",
  done: "CircleCheck",
};

function TriageControl({ value, onChange }: { value: Triage; onChange: (t: Triage) => void }) {
  return (
    <div className="inline-flex overflow-hidden rounded-md border border-border">
      {(Object.keys(TRIAGE_LABEL) as Triage[]).map((t) => (
        <button
          key={t}
          type="button"
          onClick={() => onChange(t)}
          className={cn(
            "inline-flex items-center gap-1 px-2 py-1 text-[11px] transition-colors",
            value === t
              ? t === "address"
                ? "bg-primary/15 text-primary"
                : t === "done"
                  ? "bg-green-600/15 text-green-600 dark:text-green-400"
                  : t === "wont-fix"
                    ? "bg-muted text-foreground"
                    : "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-accent",
          )}
        >
          <Icon name={TRIAGE_ICON[t]} className="size-3" />
          {TRIAGE_LABEL[t]}
        </button>
      ))}
    </div>
  );
}

function Textarea({
  value,
  onChange,
  onBlur,
  placeholder,
  rows = 4,
}: {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  rows?: number;
}) {
  // Grow with the text (up to 60% of the window, then scroll) so long drafts don't need dragging open.
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (el === null) return;
    el.style.height = "auto";
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(el.scrollHeight + border, Math.round(window.innerHeight * 0.6))}px`;
  }, []);
  useLayoutEffect(fit, [value, fit]);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
      placeholder={placeholder}
      rows={rows}
      className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus:border-primary/50"
    />
  );
}

/** +/− line counts of a single-file unified patch. */
function patchCounts(patch: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of patch.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) add++;
    else if (l.startsWith("-")) del++;
  }
  return { add, del };
}

/** A proposed fix laid out like "where to look": changed files on the left, the diff with inline notes on the right. */
function FixFiles({ patch, notes, storageKey }: { patch: string; notes: FixNote[]; storageKey: string }) {
  const codeTheme = useCodeTheme();
  const files = useMemo(() => splitPatch(patch), [patch]);
  const [index, setIndex] = useRemembered<number>(`${storageKey}:file`, 0);
  if (files.length === 0) return null;
  const active = files[Math.min(index, files.length - 1)];
  const fileNotes = notes.filter((n) => n.path === active.path);
  const withHeader = active.patch.startsWith("diff --git")
    ? active.patch
    : active.patch.startsWith("--- ")
      ? `diff --git a/${active.path} b/${active.path}\n${active.patch}`
      : `diff --git a/${active.path} b/${active.path}\n--- a/${active.path}\n+++ b/${active.path}\n${active.patch}`;
  return (
    <div className="flex overflow-hidden rounded-md border border-border">
      <div className="w-60 shrink-0 space-y-0.5 overflow-y-auto border-r border-border bg-card py-1.5">
        <div className="px-3 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Files changed</div>
        {files.map((f, i) => {
          const name = f.path.split("/").pop() ?? f.path;
          const dir = f.path.slice(0, f.path.length - name.length);
          const c = patchCounts(f.patch);
          const n = notes.filter((x) => x.path === f.path).length;
          return (
            <button
              key={i}
              type="button"
              onClick={() => setIndex(i)}
              title={f.path}
              className={cn("flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-colors", f === active ? "bg-primary/10" : "hover:bg-accent")}
            >
              <span className="flex items-center gap-1.5 text-xs">
                <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-[9px] font-semibold text-muted-foreground">
                  {i + 1}
                </span>
                <span className={cn("min-w-0 flex-1 truncate font-mono", f === active && "font-semibold")}>{name}</span>
                <span className="shrink-0 font-mono text-[10px] text-green-600 dark:text-green-400">+{c.add}</span>
                <span className="shrink-0 font-mono text-[10px] text-destructive">−{c.del}</span>
              </span>
              <span className="truncate pl-5 font-mono text-[10px] text-muted-foreground">{dir}</span>
              {n > 0 && (
                <span className="inline-flex items-center gap-1 pl-5 text-[10px] text-muted-foreground">
                  <Icon name="MessageSquare" className="size-3" />
                  {n} note{n === 1 ? "" : "s"}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{active.path}</span>
          <Button variant="ghost" size="sm" className="h-5 px-1" disabled={index === 0} onClick={() => setIndex((i) => i - 1)} aria-label="Previous file">
            <Icon name="ChevronUp" className="size-3.5" />
          </Button>
          <span className="text-[10px] text-muted-foreground">
            {Math.min(index, files.length - 1) + 1}/{files.length}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1"
            disabled={index >= files.length - 1}
            onClick={() => setIndex((i) => i + 1)}
            aria-label="Next file"
          >
            <Icon name="ChevronDown" className="size-3.5" />
          </Button>
        </div>
        <div className="max-h-[60vh] overflow-auto bg-background">
          <PatchDiff<string, undefined>
            patch={withHeader}
            lineAnnotations={fileNotes.map((n) => ({ side: "additions" as const, lineNumber: n.endLine, metadata: n.note }))}
            renderAnnotation={(a) => (
              <div className="mx-2 my-1.5 whitespace-normal break-words rounded-md border border-primary/40 bg-card px-3 py-2 font-sans text-xs leading-relaxed text-foreground">
                <div className="mb-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
                  <Icon name="MessageSquare" className="size-3" />
                  {(() => {
                    const n = fileNotes.find((x) => x.endLine === a.lineNumber && x.note === a.metadata);
                    return n === undefined || n.startLine === n.endLine ? `line ${a.lineNumber}` : `lines ${n.startLine}–${n.endLine}`;
                  })()}
                </div>
                {a.metadata}
              </div>
            )}
            options={{
              theme: codeTheme.name as never,
              themeType: codeTheme.mode,
              diffStyle: "unified",
              disableFileHeader: true,
              overflow: "wrap",
              hunkSeparators: "simple",
            }}
          />
        </div>
      </div>
    </div>
  );
}

/** The Proposed fix tab: status and actions on top, files + notes, actions repeated at the bottom. */
/** Regeneration guidance for a fix that no longer applies because other fixes landed first. */
function rebuildGuidance(conflict: string | null): string {
  return `Rebuild this fix on top of the PR workspace as it is NOW: it already contains other fixes applied from the panel (see \`git diff HEAD\` in the workspace) that touch the same files${conflict === null ? "" : ` — ${conflict}`}. Keep the same intent and scope as the previous proposal, integrate with those changes rather than undoing them, and generate the patch against the files exactly as they are on disk there.`;
}

function FixPanel({
  rpc,
  refObj,
  item,
  fix,
  onChanged,
  onError,
  onDiscuss,
}: {
  rpc: Rpc;
  refObj: PrRef;
  item: string;
  fix: Fix;
  onChanged: () => void;
  onError: (message: string) => void;
  onDiscuss?: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  useEffect(() => {
    if (fix.notes.length > 0) setAnnotating(false);
  }, [fix.notes.length]);
  const act = (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    work()
      .then(onChanged)
      .catch((cause) => onError(describe(cause)))
      .finally(() => setBusy(null));
  };
  const apply = () =>
    act("apply", () =>
      rpc.call("fix_apply", { ref: refObj, item }).then((r) => {
        setApplied(r.detail);
        if (!r.applied) onError(`The patch did not apply: ${r.detail}`);
      }),
    );
  const regenerate = () => act("fix", () => rpc.call("fix_start", { ref: refObj, item, guidance: "" }));
  const conflict = fix.status === "ready" ? (fix.conflict ?? null) : null;
  const rebuild = () => act("fix", () => rpc.call("fix_start", { ref: refObj, item, guidance: rebuildGuidance(conflict) }));
  const ready = fix.status === "ready";
  const accepted = ready && (fix.acceptedAt ?? null) !== null;
  const accept = (on: boolean) => act("accept", () => rpc.call("fix_accept", { ref: refObj, item, accepted: on }));
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {ready &&
        (accepted ? (
          <Button size="sm" variant="outline" className="border-green-600/50 text-green-700 dark:text-green-400" disabled={busy !== null} onClick={() => accept(false)}>
            <Icon name="Check" className="size-3.5" />
            Accepted — undo
          </Button>
        ) : (
          <Button size="sm" disabled={busy !== null} onClick={() => accept(true)}>
            {busy === "accept" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Check" className="size-3.5" />}
            Accept fix
          </Button>
        ))}
      {ready && conflict !== null && !accepted && (
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={rebuild}>
          {busy === "fix" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="RefreshCw" className="size-3.5" />}
          Rebuild on top of workspace
        </Button>
      )}
      {ready && conflict === null && (
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={apply}>
          {busy === "apply" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Download" className="size-3.5" />}
          Apply now
        </Button>
      )}
      {fix.status !== "pending" && conflict === null && (
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={regenerate}>
          <Icon name="RefreshCw" className="size-3.5" />
          {fix.status === "failed" ? "Retry" : "Regenerate"}
        </Button>
      )}
      {onDiscuss !== undefined && fix.status !== "pending" && (
        <Button variant="outline" size="sm" onClick={onDiscuss}>
          <Icon name="MessagesSquare" className="size-3.5" />
          Revise in discussion
        </Button>
      )}
      <div className="flex-1" />
      {fix.status !== "pending" && (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={busy !== null}
          onClick={() => act("discard", () => rpc.call("fix_discard", { ref: refObj, item }))}
        >
          Discard fix
        </Button>
      )}
    </div>
  );
  return (
    <div className="space-y-2">
      {accepted ? (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 px-3 py-2 text-xs">
          <span className="font-medium">Accepted.</span> It goes in with the other accepted fixes when you click “Apply accepted fixes” in the PR
          workspace bar — overlapping fixes are merged there{conflict !== null ? ", including this one's overlap with what's already applied" : ""}.
        </div>
      ) : (
        conflict !== null && (
          <div className="rounded-md border border-yellow-500/50 bg-yellow-500/10 px-3 py-2 text-xs">
            <span className="font-medium">Out of date with the workspace.</span> {conflict} Accept it and it gets merged in when the accepted fixes are
            applied, or rebuild it now on top of the workspace.
          </div>
        )
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {fix.status === "pending" && <Spinner label="Generating a fix — reading the code and checking the patch applies…" />}
        {fix.status === "ready" &&
          (accepted ? (
            <Chip tone="good">accepted — not applied yet</Chip>
          ) : conflict === null ? (
            <Chip tone="accent">proposed — not applied</Chip>
          ) : (
            <Chip tone="warn">conflicts with workspace</Chip>
          ))}
        {fix.status === "applied" && <StageChip stage={fixStage(fix)} />}
        {fix.status === "failed" && <Chip tone="bad">failed</Chip>}
      </div>
      {fix.error !== null && <p className="text-xs text-destructive">{fix.error}</p>}
      {fix.summary !== "" && <Markdown content={fix.summary} className="text-sm" />}
      {fix.patch !== "" && fix.notes.length === 0 && fix.status !== "pending" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
          <Icon name="MessageSquare" className="size-3.5" />
          <span className="min-w-0 flex-1">
            {annotating
              ? "Adding notes that explain each change — they'll appear on the diff below."
              : "This fix has no notes explaining its changes (it was proposed before notes existed)."}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={annotating}
            onClick={() => {
              setAnnotating(true);
              rpc.call("fix_annotate", { ref: refObj, item }).catch((cause) => {
                setAnnotating(false);
                onError(describe(cause));
              });
            }}
          >
            <Icon name={annotating ? "Loader" : "Bot"} className={cn("size-3.5", annotating && "animate-spin")} />
            {annotating ? "Adding notes…" : "Add notes"}
          </Button>
        </div>
      )}
      {fix.status !== "pending" && actions}
      {applied !== null && (
        <pre className="whitespace-pre-wrap rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">{applied}</pre>
      )}
      {fix.patch !== "" && <FixFiles patch={fix.patch} notes={fix.notes} storageKey={`ghpr:${prKey(refObj)}:fix:${item}`} />}
      {fix.patch !== "" && fix.status !== "pending" && actions}
    </div>
  );
}

/** "Update from discussion": the item's discussion rewrites the comment (and its position) from the conversation. */
function SyncFromDiscussionButton({
  rpc,
  refObj,
  item,
  state,
  label,
  onRequested,
  onChanged,
  onError,
}: {
  rpc: Rpc;
  refObj: PrRef;
  item: string;
  state: ItemState;
  label: string;
  /** Called on click, so the editor takes the next draft even if you've typed in it. */
  onRequested: () => void;
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  if (state.discussThreadId === null) return null;
  const syncing = state.draftStatus === "pending" && state.draftThreadId === state.discussThreadId;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={syncing}
      aria-label="Ask this comment's discussion to rewrite it from where the conversation ended up"
      onClick={() => {
        onRequested();
        rpc.call("discuss_sync", { ref: refObj, item }).then(onChanged, (c) => onError(describe(c)));
      }}
    >
      <Icon name={syncing ? "Loader" : "RefreshCw"} className={cn("size-3.5", syncing && "animate-spin")} />
      {syncing ? "Updating from discussion…" : label}
    </Button>
  );
}

/** Reply drafting + posting + fix proposal for one item (review thread or issue comment). */
function ItemWorkbench({
  rpc,
  refObj,
  item,
  state,
  replyTo,
  resolveId,
  canFix,
  onChanged,
  onError,
  onDiscuss,
  discussButton,
  hideFix = false,
  onFixStarted,
}: {
  rpc: Rpc;
  refObj: PrRef;
  item: string;
  state: ItemState;
  /** REST comment id to reply to; null = top-level issue comment. */
  replyTo: number | null;
  /** GraphQL thread id to resolve on "Post & resolve"; null hides that button. */
  resolveId: string | null;
  canFix: boolean;
  onChanged: () => void;
  onError: (message: string) => void;
  /** Opens this comment's discussion pane (e.g. to revise the proposed fix). */
  onDiscuss?: () => void;
  /** Shows a Discuss button at the start of the action row, as on finding cards. */
  discussButton?: { busy: boolean; active: boolean; started: boolean };
  /** The proposed fix is shown elsewhere (the card's Proposed fix tab), not under the reply box. */
  hideFix?: boolean;
  onFixStarted?: () => void;
}) {
  const [text, setText] = useState(state.draft ?? "");
  const [guidance, setGuidance] = useState("");
  const [showGuidance, setShowGuidance] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [fixOpen, setFixOpen] = useState(true);
  const lastDraft = useRef(state.draft);
  const adoptNext = useRef(false);
  // Adopt a newly arrived AI draft unless the user has typed something else (or asked for it explicitly).
  useEffect(() => {
    if (state.draft !== lastDraft.current) {
      if (adoptNext.current || text === "" || text === lastDraft.current) setText(state.draft ?? "");
      adoptNext.current = false;
      lastDraft.current = state.draft;
    }
  }, [state.draft, text]);

  const act = useCallback(
    (label: string, work: () => Promise<unknown>) => {
      setBusy(label);
      work()
        .then(onChanged)
        .catch((cause) => onError(describe(cause)))
        .finally(() => setBusy(null));
    },
    [onChanged, onError],
  );

  const saveDraft = useCallback(() => {
    if (text !== (state.draft ?? "")) {
      rpc.call("draft_save", { ref: refObj, item, text }).catch(() => undefined);
    }
  }, [rpc, refObj, item, text, state.draft]);

  const drafting = state.draftStatus === "pending";
  const fix = state.fix;

  // Rendered above and below the patch so neither end needs scrolling.
  const fixActions = (
    <div className="flex items-center gap-2">
      <Button
        size="sm"
        disabled={busy !== null || (fix?.conflict ?? null) !== null}
        onClick={() => act("apply", () => rpc.call("fix_apply", { ref: refObj, item }))}
      >
        {busy === "apply" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Download" className="size-3.5" />}
        {(fix?.conflict ?? null) !== null ? "Conflicts with workspace" : "Apply to workspace"}
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={busy !== null}
        onClick={() => act("fix", () => rpc.call("fix_start", { ref: refObj, item, guidance }))}
      >
        Regenerate
      </Button>
    </div>
  );

  return (
    <div className="space-y-2">
      <Textarea
        value={text}
        onChange={setText}
        onBlur={saveDraft}
        placeholder={drafting ? "Drafting a reply…" : "Write a reply, or let the agent draft one…"}
      />
      {showGuidance && (
        <Input
          value={guidance}
          onChange={(e) => setGuidance(e.target.value)}
          placeholder="Guidance for the agent, e.g. “agree, we'll fix it in a follow-up” or “push back: the lock is held”"
          className="text-sm"
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {discussButton !== undefined && onDiscuss !== undefined && (
          <Button
            variant={discussButton.active ? "secondary" : "outline"}
            size="sm"
            disabled={discussButton.busy}
            onClick={onDiscuss}
          >
            <Icon
              name={discussButton.busy ? "Loader" : "MessagesSquare"}
              className={cn("size-3.5", discussButton.busy && "animate-spin")}
            />
            {discussButton.started ? "Resume discussion" : "Discuss"}
          </Button>
        )}
        {discussButton !== undefined && (
          <SyncFromDiscussionButton
            rpc={rpc}
            refObj={refObj}
            item={item}
            state={state}
            label="Draft from discussion"
            onRequested={() => (adoptNext.current = true)}
            onChanged={onChanged}
            onError={onError}
          />
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={drafting || busy !== null}
          onClick={() =>
            act("draft", () => rpc.call("draft_start", { ref: refObj, item, guidance }))
          }
        >
          {drafting ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Bot" className="size-3.5" />}
          {state.draftStatus === "failed" ? "Draft failed — retry" : "Draft reply"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => setShowGuidance((s) => !s)}
          aria-label="Add guidance for the draft/fix agent"
        >
          <Icon name="SlidersHorizontal" className="size-3.5" />
        </Button>
        <div className="flex-1" />
        {canFix && fix === null && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onClick={() => {
              onFixStarted?.();
              act("fix", () => rpc.call("fix_start", { ref: refObj, item, guidance }));
            }}
          >
            <Icon name="Code" className="size-3.5" />
            Propose fix
          </Button>
        )}
        {canFix && (fix === null || (fix.status !== "applied" && fix.status !== "pending")) && (
          <LinkWorkspaceChange rpc={rpc} refObj={refObj} item={item} onChanged={onChanged} onError={onError} />
        )}
        {resolveId !== null && (
          <Button
            size="sm"
            variant="secondary"
            disabled={text.trim() === "" || busy !== null}
            onClick={() =>
              act("post", () =>
                rpc.call("reply_post", { ref: refObj, item, body: text, replyTo, resolve: resolveId }).then(() => setText("")),
              )
            }
          >
            Post &amp; resolve
          </Button>
        )}
        <Button
          size="sm"
          disabled={text.trim() === "" || busy !== null}
          onClick={() =>
            act("post", () => rpc.call("reply_post", { ref: refObj, item, body: text, replyTo, resolve: null }).then(() => setText("")))
          }
        >
          {busy === "post" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Send" className="size-3.5" />}
          Post
        </Button>
      </div>
      {fix !== null && !hideFix && (
        <div className="rounded-md border border-border bg-muted/30">
          <div className="flex items-center gap-2 px-2.5 py-2 text-xs font-medium">
            <button type="button" onClick={() => setFixOpen((o) => !o)} className="inline-flex items-center gap-1.5">
              <Icon name={fixOpen ? "ChevronDown" : "ChevronRight"} className="size-3.5 text-muted-foreground" />
              <Icon name="Code" className="size-3.5" />
              Proposed fix
            </button>
            {fix.status === "pending" && <Spinner label="working…" />}
            {fix.status === "ready" && !fixOpen && <Chip tone="accent">ready</Chip>}
            {fix.status === "applied" && <StageChip stage={fixStage(fix)} />}
            {fix.status === "failed" && <Chip tone="bad">failed</Chip>}
            <div className="flex-1" />
            {onDiscuss !== undefined && fix.status !== "pending" && (
              <Button variant="ghost" size="sm" className="h-6 text-xs text-muted-foreground" onClick={onDiscuss}>
                <Icon name="MessagesSquare" className="size-3" />
                Revise in discussion
              </Button>
            )}
            {fix.status !== "pending" && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-xs text-muted-foreground"
                onClick={() => act("discard", () => rpc.call("fix_discard", { ref: refObj, item }))}
              >
                Discard
              </Button>
            )}
          </div>
          {fixOpen && (
            <div className="space-y-2 px-2.5 pb-2.5">
              {fix.error !== null && <p className="text-xs text-destructive">{fix.error}</p>}
              {fix.summary !== "" && <Markdown content={fix.summary} className="text-sm" />}
              {fix.status === "ready" && fixActions}
              {fix.patch !== "" && (
                <FixFiles patch={fix.patch} notes={fix.notes} storageKey={`ghpr:${prKey(refObj)}:fix:${item}`} />
              )}
              {fix.status === "ready" && fix.patch !== "" && fixActions}
              {fix.status === "failed" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => act("fix", () => rpc.call("fix_start", { ref: refObj, item, guidance }))}
                >
                  Retry
                </Button>
              )}
              <button
                type="button"
                onClick={() => setFixOpen(false)}
                className="flex w-full items-center justify-center gap-1 rounded-md border border-dashed border-border py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent"
              >
                <Icon name="ChevronUp" className="size-3" />
                Collapse proposed fix
              </button>
            </div>
          )}
        </div>
      )}
      {state.postedAt !== null && (
        <p className="text-[11px] text-muted-foreground">Last reply posted {ago(state.postedAt)}.</p>
      )}
    </div>
  );
}

function CommentBody({ author: who, createdAt, body, children }: { author: string; createdAt: string; body: string; children?: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-semibold">{who}</span>
        <span className="text-muted-foreground">{ago(createdAt)}</span>
      </div>
      <Markdown content={body} className="text-sm" />
      {children}
    </div>
  );
}

function IssueCommentCard({
  rpc,
  refObj,
  comment,
  state,
  onChanged,
  onError,
  onDiscuss,
  discussBusy,
  discussActive,
}: {
  rpc: Rpc;
  refObj: PrRef;
  comment: IssueComment;
  state: ItemState;
  onChanged: () => void;
  onError: (message: string) => void;
  onDiscuss: (item: string, label: string) => void;
  discussBusy: boolean;
  discussActive: boolean;
}) {
  const [showReply, setShowReply] = useState(false);
  const [reactBusy, setReactBusy] = useState(false);
  const item = `ic:${comment.id}`;
  return (
    <div className="rounded-lg border border-border bg-card px-3 py-3">
      <CommentBody author={comment.author} createdAt={comment.createdAt} body={comment.body}>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <ReactionBar
            groups={comment.reactions}
            busy={reactBusy}
            onToggle={(content, on) => {
              setReactBusy(true);
              rpc
                .call("react", { ref: refObj, commentId: comment.id, kind: "issue", content, on })
                .then(onChanged)
                .catch((cause) => onError(describe(cause)))
                .finally(() => setReactBusy(false));
            }}
          />
          <Button variant="ghost" size="sm" className="h-6 text-xs text-muted-foreground" onClick={() => setShowReply((s) => !s)}>
            <Icon name="Reply" className="size-3" /> Reply
          </Button>
          <Button
            variant={discussActive ? "secondary" : "ghost"}
            size="sm"
            className="h-6 text-xs text-muted-foreground"
            disabled={discussBusy}
            onClick={() => onDiscuss(item, `${comment.author}'s comment`)}
          >
            <Icon name={discussBusy ? "Loader" : "MessagesSquare"} className={cn("size-3", discussBusy && "animate-spin")} />
            {state.discussThreadId !== null ? "Resume discussion" : "Discuss"}
          </Button>
          <UrlLink href={comment.url} className="text-xs text-muted-foreground hover:text-foreground">
            <Icon name="ExternalLink" className="inline size-3" />
          </UrlLink>
        </div>
        {showReply && (
          <div className="pt-2">
            <ItemWorkbench
              rpc={rpc}
              refObj={refObj}
              item={item}
              state={state}
              replyTo={null}
              resolveId={null}
              canFix={false}
              onChanged={onChanged}
              onError={onError}
              onDiscuss={() => onDiscuss(item, `${comment.author}'s comment`)}
            />
          </div>
        )}
      </CommentBody>
    </div>
  );
}

// ---------------------------------------------------------------- detail

type Tab = "overview" | "files" | "comments" | "review" | "walkthrough" | "workspace";

const SEVERITY_TONE: Record<string, "bad" | "warn" | "muted"> = { bug: "bad", question: "warn", nit: "muted" };

// ------------------------------------------------- finding code context

/** The finding's refs, or one synthesized from its path/line for older findings. */
function refsOf(f: Finding): FindingRef[] {
  if (f.refs.length > 0) return f.refs;
  return [{ path: f.path, startLine: f.line ?? 1, endLine: f.line ?? 1, note: f.title }];
}

const fileMemo = new Map<string, string>();

interface MergedLine {
  kind: "context" | "added" | "removed";
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

/** The head file interleaved with the lines this PR removed, from its unified patch. */
function mergeWithPatch(head: string[], patch: string | null): MergedLine[] {
  const out: MergedLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  const pushContextTo = (limit: number) => {
    while (newNo < limit && newNo <= head.length) {
      out.push({ kind: "context", text: head[newNo - 1], oldNo: oldNo++, newNo: newNo++ });
    }
  };
  if (patch !== null) {
    for (const l of patch.split("\n")) {
      const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m !== null) {
        pushContextTo(Number(m[2]));
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
        continue;
      }
      if (out.length === 0 && newNo === 1 && !l.startsWith(" ") && !l.startsWith("+") && !l.startsWith("-")) continue;
      if (l.startsWith("+")) out.push({ kind: "added", text: head[newNo - 1] ?? l.slice(1), oldNo: null, newNo: newNo++ });
      else if (l.startsWith("-")) out.push({ kind: "removed", text: l.slice(1), oldNo: oldNo++, newNo: null });
      else if (l.startsWith(" ")) out.push({ kind: "context", text: head[newNo - 1] ?? l.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  pushContextTo(head.length + 1);
  return out;
}

/** One unified-patch file for a slice of merged lines (a single hunk; no gaps inside). */
function patchOf(path: string, slice: MergedLine[], all: MergedLine[], startIndex: number): string | null {
  if (slice.length === 0) return null;
  const prev = (side: "oldNo" | "newNo") => {
    for (let i = startIndex - 1; i >= 0; i--) if (all[i][side] !== null) return (all[i][side] as number) + 1;
    return 1;
  };
  const a = slice.find((x) => x.oldNo !== null)?.oldNo ?? prev("oldNo");
  const c = slice.find((x) => x.newNo !== null)?.newNo ?? prev("newNo");
  const b = slice.filter((x) => x.kind !== "added").length;
  const d = slice.filter((x) => x.kind !== "removed").length;
  const body = slice.map((x) => `${x.kind === "added" ? "+" : x.kind === "removed" ? "-" : " "}${x.text}`).join("\n");
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${a},${b} +${c},${d} @@\n${body}\n`;
}

// Our own "show more" buttons replace Pierre's collapsed-lines bars.
const HIDE_SEPARATORS = "[data-separator]{display:none!important}";

/** Apply one file's unified patch to its lines (hunks by old-side start; tolerant of bad counts). */
function applyFilePatch(lines: string[], filePatch: string): string[] {
  const out: string[] = [];
  let at = 0; // index into lines
  let inHunk = false;
  for (const raw of filePatch.split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(raw);
    if (m !== null) {
      const start = Math.max(0, Number(m[1]) - (m[2] === "0" ? 0 : 1));
      while (at < start && at < lines.length) out.push(lines[at++]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) out.push(raw.slice(1));
    else if (raw.startsWith("-")) at++;
    else if (raw.startsWith(" ") || raw === "") {
      if (at < lines.length) out.push(lines[at++]);
    }
  }
  while (at < lines.length) out.push(lines[at++]);
  return out;
}

function FileContext({
  rpc,
  refObj,
  path,
  active,
  patch,
  fixPatch = null,
  notes,
}: {
  rpc: Rpc;
  refObj: PrRef;
  path: string;
  active: FindingRef;
  /** Several inline notes instead of the single active one (a fix's notes for this file). */
  notes?: Array<{ startLine: number; endLine: number; note: string }>;
  /** This PR's unified patch for the file, if it changed. */
  patch: string | null;
  /** A proposed fix's patch for this file: shown applied on top of the PR head, its changes colored. */
  fixPatch?: string | null;
}) {
  const codeTheme = useCodeTheme();
  const memoKey = `${prKey(refObj)}:${path}`;
  const [content, setContent] = useState<string | null>(() => fileMemo.get(memoKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [padAbove, setPadAbove] = useState(20);
  const [padBelow, setPadBelow] = useState(20);

  useEffect(() => {
    const hit = fileMemo.get(memoKey);
    if (hit !== undefined) {
      setContent(hit);
      return;
    }
    setContent(null);
    setError(null);
    rpc.call("file_at_head", { ref: refObj, path }).then(
      (r) => {
        if (r.content !== null) {
          fileMemo.set(memoKey, r.content);
          setContent(r.content);
        } else if (fixPatch !== null) {
          setContent(""); // a file the fix creates
        } else setError(r.error ?? "Could not load the file.");
      },
      (c) => setError(describe(c)),
    );
  }, [memoKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setPadAbove(20);
    setPadBelow(20);
  }, [active]);

  const merged = useMemo(() => {
    if (content === null) return null;
    const base = content.split("\n");
    if (base.length > 0 && base[base.length - 1] === "") base.pop();
    // With a fix: the file as the fix leaves it, diffed against the PR head.
    const head = fixPatch !== null ? applyFilePatch(base, fixPatch) : base;
    return { head, lines: mergeWithPatch(head, fixPatch ?? patch) };
  }, [content, patch, fixPatch]);

  if (error !== null) return <p className="px-3 py-4 text-xs text-destructive">{error}</p>;
  if (merged === null) return <div className="px-3 py-4"><Spinner label={`Loading ${path}…`} /></div>;

  const all = merged.lines;
  const total = Math.max(merged.head.length, 1);
  const start = Math.min(Math.max(1, active.startLine), total);
  const end = Math.min(Math.max(active.endLine, start), total);
  const lo = Math.max(1, start - padAbove);
  const hi = Math.min(total, end + padBelow);
  const idxOf = (n: number) => Math.max(0, all.findIndex((x) => x.newNo === n));
  let from = idxOf(lo);
  while (lo > 1 && from > 0 && all[from - 1].kind === "removed") from--;
  let to = idxOf(hi);
  while (to + 1 < all.length && all[to + 1].kind === "removed") to++;
  const windowPatch = patchOf(path, all.slice(from, to + 1), all, from);

  return (
    <div className="flex min-h-0 flex-col">
      <div className="max-h-[60vh] overflow-auto bg-background">
        {lo > 1 && (
          <button type="button" onClick={() => setPadAbove((p) => p + 40)} className="w-full py-1 text-[11px] text-muted-foreground hover:bg-accent">
            ↑ Show more above ({lo - 1} lines hidden)
          </button>
        )}
        {windowPatch !== null && (
          <RenderBoundary key={windowPatch} fallback={<pre className="overflow-x-auto p-2 font-mono text-[11px]">{windowPatch}</pre>}>
          <PatchDiff<{ note: string; label: string }, undefined>
            patch={windowPatch}
            selectedLines={notes === undefined ? { start, end, side: "additions" } : undefined}
            lineAnnotations={(notes ?? [{ startLine: start, endLine: end, note: active.note }])
              .filter((n) => n.note.trim() !== "")
              .map((n) => ({
                side: "additions" as const,
                lineNumber: Math.min(Math.max(n.endLine, n.startLine), total),
                metadata: { note: n.note, label: n.startLine === n.endLine ? `line ${n.startLine}` : `lines ${n.startLine}–${n.endLine}` },
              }))}
            renderAnnotation={(a) => (
              <div className="mx-2 my-1.5 whitespace-normal break-words rounded-md border border-yellow-500/60 bg-card px-3 py-2 font-sans text-xs leading-relaxed text-foreground">
                <div className="mb-0.5 flex items-center gap-1 text-[10px] text-muted-foreground">
                  <Icon name="MessageSquare" className="size-3" />
                  {a.metadata.label}
                </div>
                {a.metadata.note}
              </div>
            )}
            options={{
              theme: codeTheme.name as never,
              themeType: codeTheme.mode,
              diffStyle: "unified",
              disableFileHeader: true,
              overflow: "wrap",
              hunkSeparators: "simple",
              unsafeCSS: HIDE_SEPARATORS,
            }}
          />
          </RenderBoundary>
        )}
        {hi < total && (
          <button type="button" onClick={() => setPadBelow((p) => p + 40)} className="w-full py-1 text-[11px] text-muted-foreground hover:bg-accent">
            ↓ Show more below ({total - hi} lines hidden)
          </button>
        )}
      </div>
      <div className="flex items-center gap-3 border-t border-border px-3 py-1 text-[10px] text-muted-foreground">
        <span>
          {fixPatch !== null
            ? "highlighted = this change · green = the fix adds · red = the fix removes · uncolored = the PR as it is"
            : "highlighted = finding · green = added in this PR · red = removed · uncolored = existing code"}
        </span>
        <div className="flex-1" />
        {(lo > 1 || hi < total) && (
          <button
            type="button"
            className="hover:text-foreground"
            onClick={() => {
              setPadAbove(total);
              setPadBelow(total);
            }}
          >
            Show whole file
          </button>
        )}
      </div>
    </div>
  );
}

/** Left: the finding's locations. Right: the selected file at the PR head, lines highlighted, notes inline. */
function FindingContext({
  rpc,
  refObj,
  id,
  refs,
  files,
  missing,
  attached = null,
  fixPatches,
  notesByPath,
  heading = "Where to look",
}: {
  rpc: Rpc;
  refObj: PrRef;
  /** Stable id of the finding or comment, for remembering the selected location. */
  id: string;
  refs: FindingRef[];
  files: PrFile[];
  /** Shown when only the flagged line is known: a hint plus a way to find related code. */
  missing: { hint: string; busy: boolean; busyLabel: string; actionLabel: string; onAction: () => void } | null;
  /** Index into refs of the lines the review comment attaches to, if any. */
  attached?: number | null;
  /** Per-file patches of a proposed fix: the right side shows each file with the fix applied. */
  fixPatches?: Map<string, string>;
  /** Per-file inline notes (all shown at once) instead of each location's single note. */
  notesByPath?: Map<string, Array<{ startLine: number; endLine: number; note: string }>>;
  heading?: string;
}) {
  const [index, setIndex] = useRemembered<number>(`ghpr:${prKey(refObj)}:loc:${id}`, 0);
  // When the attach target changes (picker or discussion), jump the view to it.
  const attachedRef = attached === null ? undefined : refs[attached];
  const attachedKey = attachedRef === undefined ? null : `${attachedRef.path}:${attachedRef.startLine}-${attachedRef.endLine}`;
  const seenAttached = useRef(attachedKey);
  useEffect(() => {
    if (attachedKey === seenAttached.current) return;
    seenAttached.current = attachedKey;
    if (attached !== null) setIndex(attached);
  }, [attachedKey, attached, setIndex]);
  const active = refs[Math.min(index, refs.length - 1)];
  const patch = files.find((f) => f.path === active.path)?.patch ?? null;
  const fixPatch = fixPatches?.get(active.path) ?? null;
  return (
    <div className="flex overflow-hidden rounded-md border border-border">
      <div className="w-60 shrink-0 space-y-0.5 overflow-y-auto border-r border-border bg-card py-1.5">
        <div className="px-3 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{heading}</div>
        {missing !== null && (
          <div className="mx-2 mb-1.5 space-y-1.5 rounded-md border border-dashed border-border p-2 text-[11px] text-muted-foreground">
            <p>{missing.hint}</p>
            <Button variant="outline" size="sm" className="h-7 w-full text-xs" disabled={missing.busy} onClick={missing.onAction}>
              <Icon name={missing.busy ? "Loader" : "Search"} className={cn("size-3.5", missing.busy && "animate-spin")} />
              {missing.busy ? missing.busyLabel : missing.actionLabel}
            </Button>
          </div>
        )}
        {refs.map((r, i) => {
          const name = r.path.split("/").pop() ?? r.path;
          const dir = r.path.slice(0, r.path.length - name.length);
          const changed = files.some((f) => f.path === r.path);
          return (
            <button
              key={i}
              type="button"
              onClick={() => setIndex(i)}
              title={r.path}
              className={cn(
                "flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-colors",
                r === active ? "bg-primary/10" : "hover:bg-accent",
              )}
            >
              <span className="flex items-center gap-1.5 text-xs">
                <span
                  className={cn(
                    "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold",
                    i === 0 ? "bg-yellow-500/30 text-yellow-700 dark:text-yellow-300" : "bg-muted text-muted-foreground",
                  )}
                >
                  {i + 1}
                </span>
                <span className={cn("min-w-0 flex-1 truncate font-mono", r === active && "font-semibold")}>{name}</span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  :{r.startLine}
                  {r.endLine !== r.startLine ? `–${r.endLine}` : ""}
                </span>
              </span>
              <span className="truncate pl-5 font-mono text-[10px] text-muted-foreground">{dir}</span>
              <span className="pl-5 text-[10px] text-muted-foreground">{fixPatches !== undefined ? (fixPatches.has(r.path) ? r.note : "context") : changed ? "changed in this PR" : "existing file"}</span>
              {i === attached && (
                <span className="ml-5 inline-flex w-fit items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  <Icon name="MessageSquare" className="size-3" />
                  Comment attaches here
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{active.path}</span>
          {attachedRef !== undefined && attachedRef === active && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              <Icon name="MessageSquare" className="size-3" />
              Comment attaches to lines {active.startLine}
              {active.endLine !== active.startLine ? `–${active.endLine}` : ""}
            </span>
          )}
          <Button variant="ghost" size="sm" className="h-5 px-1" disabled={index === 0} onClick={() => setIndex((i) => i - 1)} aria-label="Previous location">
            <Icon name="ChevronUp" className="size-3.5" />
          </Button>
          <span className="text-[10px] text-muted-foreground">
            {index + 1}/{refs.length}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-5 px-1"
            disabled={index >= refs.length - 1}
            onClick={() => setIndex((i) => i + 1)}
            aria-label="Next location"
          >
            <Icon name="ChevronDown" className="size-3.5" />
          </Button>
        </div>
        <FileContext
          key={fixPatch === null ? "pr" : "fix"}
          rpc={rpc}
          refObj={refObj}
          path={active.path}
          active={active}
          patch={patch}
          fixPatch={fixPatch}
          notes={notesByPath?.get(active.path)}
        />
      </div>
    </div>
  );
}

function PriorityChip({ priority }: { priority: Priority }) {
  const cls: Record<Priority, string> = {
    critical: "border-destructive bg-destructive text-white",
    high: "border-destructive/50 text-destructive",
    medium: "border-yellow-600/40 text-yellow-600 dark:text-yellow-400",
    low: "border-border text-muted-foreground",
  };
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase", cls[priority])}>
      {priority}
    </span>
  );
}

/** Open first; then priority (critical → low); then confirmed before plausible. */
function sortFindings(findings: Finding[]): Finding[] {
  const statusRank = (f: Finding) => (f.status === "open" ? 0 : f.status === "posted" ? 1 : 2);
  return findings
    .slice()
    .sort(
      (a, b) =>
        statusRank(a) - statusRank(b) ||
        PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
        (a.confidence === "confirmed" ? 0 : 1) - (b.confidence === "confirmed" ? 0 : 1),
    );
}

/** One finding at a time: a grouped dropdown plus previous/next. */
/** Dropdown suffix: where a finding the review couldn't confirm stands. */
function verifyTag(f: Finding): string {
  const v = f.verification ?? null;
  if (v?.verdict === "refuted") return " (refuted)";
  if (f.confidence === "confirmed") return "";
  if (v === null) return " (verifying…)";
  return v.verdict === "uncertain" ? " (couldn't confirm)" : "";
}

function FindingPager({
  rpc,
  refObj,
  findings,
  render,
  selectedId,
  setSelectedId,
}: {
  rpc: Rpc;
  refObj: PrRef;
  findings: Finding[];
  render: (f: Finding) => ReactNode;
  selectedId: string | null;
  setSelectedId: (id: string) => void;
}) {
  const sorted = useMemo(() => sortFindings(findings), [findings]);
  // Warm every "where to look" file up front so switching locations is instant.
  const pathsKey = useMemo(
    () => [...new Set(findings.flatMap((f) => refsOf(f).map((r) => r.path)))].sort().join("\n"),
    [findings],
  );
  useEffect(() => {
    const prefix = `${prKey(refObj)}:`;
    const paths = pathsKey === "" ? [] : pathsKey.split("\n").filter((p) => !fileMemo.has(prefix + p));
    if (paths.length === 0) return;
    rpc.call("files_at_head", { ref: refObj, paths }).then(
      (r) => {
        for (const [p, content] of Object.entries(r.files)) if (content !== null) fileMemo.set(prefix + p, content);
      },
      () => undefined,
    );
  }, [pathsKey, prKey(refObj)]); // eslint-disable-line react-hooks/exhaustive-deps
  const selected = sorted.find((f) => f.id === selectedId) ?? sorted[0];
  const index = sorted.findIndex((f) => f.id === selected?.id);
  if (selected === undefined) return null;
  const groups: Array<[string, Finding[]]> = [
    ["Open — confirmed", sorted.filter((f) => f.status === "open" && f.confidence === "confirmed")],
    ["Verifying…", sorted.filter((f) => f.status === "open" && f.confidence !== "confirmed" && (f.verification ?? null) === null)],
    ["Open — couldn't confirm", sorted.filter((f) => f.status === "open" && f.confidence !== "confirmed" && (f.verification ?? null) !== null)],
    ["Posted", sorted.filter((f) => f.status === "posted")],
    ["Dismissed", sorted.filter((f) => f.status === "dismissed")],
  ];
  const number = new Map(sorted.map((f, i) => [f.id, i + 1]));
  const glyph = (f: Finding) => (f.status === "posted" ? "💬" : f.status === "dismissed" ? "⊘" : f.confidence === "confirmed" ? "●" : "○");
  const label = (f: Finding) =>
    `${glyph(f)} #${number.get(f.id)} ${f.priority.toUpperCase()} · ${f.title} — ${f.path.split("/").pop()}${f.line === null ? "" : `:${f.line}`}${verifyTag(f)}`;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <select
          value={selected.id}
          onChange={(e) => setSelectedId(e.target.value)}
          aria-label="Select a finding"
          className="h-8 min-w-0 flex-1 truncate rounded-md border border-border bg-background px-2 text-sm outline-none focus:border-primary/50"
        >
          {groups
            .filter(([, list]) => list.length > 0)
            .map(([name, list]) => (
              <optgroup key={name} label={`${name} (${list.length})`}>
                {list.map((f) => (
                  <option key={f.id} value={f.id}>
                    {label(f)}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
        <Button variant="outline" size="sm" disabled={index <= 0} onClick={() => setSelectedId(sorted[index - 1].id)} aria-label="Previous finding">
          <Icon name="ChevronLeft" className="size-3.5" />
        </Button>
        <span className="text-xs text-muted-foreground">
          {index + 1}/{sorted.length}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={index >= sorted.length - 1}
          onClick={() => setSelectedId(sorted[index + 1].id)}
          aria-label="Next finding"
        >
          <Icon name="ChevronRight" className="size-3.5" />
        </Button>
      </div>
      {render(selected)}
    </div>
  );
}

/** One finding of a plugin-run review round: triage, discuss, edit, post. */
/** The suggested replacement as a small before → after diff on the head-side file. */
function SuggestionPreview({
  rpc,
  refObj,
  suggestion,
}: {
  rpc: Rpc;
  refObj: PrRef;
  suggestion: { path: string; startLine: number; endLine: number; replacement: string };
}) {
  const codeTheme = useCodeTheme();
  const memoKey = `${prKey(refObj)}:${suggestion.path}`;
  const [content, setContent] = useState<string | null>(() => fileMemo.get(memoKey) ?? null);
  useEffect(() => {
    if (fileMemo.has(memoKey)) {
      setContent(fileMemo.get(memoKey) ?? null);
      return;
    }
    rpc.call("files_at_head", { ref: refObj, paths: [suggestion.path] }).then(
      (r) => {
        const c = r.files[suggestion.path] ?? null;
        if (c !== null) fileMemo.set(memoKey, c);
        setContent(c);
      },
      () => undefined,
    );
  }, [memoKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const patch = useMemo(() => {
    if (content === null) return null;
    const lines = content.split("\n");
    const ctx = 2;
    const from = Math.max(1, suggestion.startLine - ctx);
    const to = Math.min(lines.length, suggestion.endLine + ctx);
    const before = lines.slice(suggestion.startLine - 1, suggestion.endLine);
    const after = suggestion.replacement.replace(/\n+$/, "").split("\n");
    const head = lines.slice(from - 1, suggestion.startLine - 1);
    const tail = lines.slice(suggestion.endLine, to);
    const body = [...head.map((l) => ` ${l}`), ...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`), ...tail.map((l) => ` ${l}`)];
    const oldN = head.length + before.length + tail.length;
    const newN = head.length + after.length + tail.length;
    return `diff --git a/${suggestion.path} b/${suggestion.path}\n--- a/${suggestion.path}\n+++ b/${suggestion.path}\n@@ -${from},${oldN} +${from},${newN} @@\n${body.join("\n")}\n`;
  }, [content, suggestion]);
  if (patch === null) return <Spinner label="Loading the lines it changes…" />;
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="border-b border-border bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
        {suggestion.path}:{suggestion.startLine}
        {suggestion.endLine !== suggestion.startLine ? `–${suggestion.endLine}` : ""} · suggested change
      </div>
      <RenderBoundary fallback={<pre className="overflow-x-auto p-2 font-mono text-[11px]">{suggestion.replacement}</pre>}>
        <PatchDiff<undefined, undefined>
          patch={patch}
          options={{
            theme: codeTheme.name as never,
            themeType: codeTheme.mode,
            diffStyle: "unified",
            disableFileHeader: true,
            overflow: "wrap",
            hunkSeparators: "simple",
            unsafeCSS: HIDE_SEPARATORS,
          }}
        />
      </RenderBoundary>
    </div>
  );
}

/** Only the hunks of one file's patch (drops diff --git / --- / +++ headers). */
function hunksOnly(p: string): string {
  if (p.startsWith("@@")) return p;
  const i = p.indexOf("\n@@");
  return i < 0 ? p : p.slice(i + 1);
}

/**
 * A proposed fix laid out like the Context tab: its changes listed on the left
 * (one per note, or per file), the file on the right with the fix applied on top
 * of the PR head, the changed lines colored and the note inline.
 */
function FixContextView({ rpc, refObj, findingId, fix, files }: { rpc: Rpc; refObj: PrRef; findingId: string; fix: Fix; files: PrFile[] }) {
  const perFile = useMemo(() => splitPatch(fix.patch), [fix.patch]);
  const fixPatches = useMemo(() => new Map(perFile.map((f) => [f.path, hunksOnly(f.patch)])), [perFile]);
  // One entry per changed file, spanning its hunks; the right side shows that file's whole diff with every note.
  const refs: FindingRef[] = useMemo(
    () =>
      perFile.map((f) => {
        let lo = Infinity;
        let hi = 0;
        let add = 0;
        let del = 0;
        for (const m of f.patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
          const start = Number(m[1]);
          const count = m[2] === undefined ? 1 : Number(m[2]);
          lo = Math.min(lo, Math.max(1, start));
          hi = Math.max(hi, start + Math.max(count, 1) - 1);
        }
        for (const l of f.patch.split("\n")) {
          if (l.startsWith("+") && !l.startsWith("+++")) add++;
          else if (l.startsWith("-") && !l.startsWith("---")) del++;
        }
        const n = fix.notes.filter((x) => x.path === f.path).length;
        return {
          path: f.path,
          startLine: lo === Infinity ? 1 : lo,
          endLine: Math.max(hi, lo === Infinity ? 1 : lo),
          note: `+${add} −${del}${n > 0 ? ` · ${n} note${n === 1 ? "" : "s"}` : ""}`,
        };
      }),
    [perFile, fix.notes],
  );
  const notesByPath = useMemo(() => {
    const m = new Map<string, Array<{ startLine: number; endLine: number; note: string }>>();
    for (const f of perFile) m.set(f.path, fix.notes.filter((x) => x.path === f.path));
    return m;
  }, [perFile, fix.notes]);
  if (refs.length === 0) return null;
  return (
    <FindingContext
      rpc={rpc}
      refObj={refObj}
      id={`fix:${findingId}`}
      refs={refs}
      files={files}
      missing={null}
      fixPatches={fixPatches}
      notesByPath={notesByPath}
      heading="Files changed by the fix"
    />
  );
}

/** Review tab bar: stage every accepted fix into the PR workspace, then commit & push them. */
function ReviewFixBar({
  rpc,
  refObj,
  detail,
  onChanged,
  onError,
  onOpenWorkspace,
}: {
  rpc: Rpc;
  refObj: PrRef;
  detail: PrDetail;
  onChanged: () => void;
  onError: (m: string) => void;
  onOpenWorkspace: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const [ws, setWs] = useState<{ staged: string[]; commitMessage: { status: string; message: string } | null; workspace: ReviewWorktree | null; integration: Integration | null } | null>(null);
  const key = prKey(refObj);
  const loadWs = useCallback(() => {
    rpc.call("workspace_get", refObj).then((d) => setWs(d), () => undefined);
  }, [rpc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => loadWs(), [loadWs]);
  useRealtime(CHANGED, (payload: unknown) => {
    if ((payload as { key?: string })?.key === key) loadWs();
  });
  const drafted = ws?.commitMessage?.status === "ready" ? ws.commitMessage.message : null;
  useEffect(() => {
    if (drafted !== null && message === "") setMessage(drafted);
  }, [drafted]); // eslint-disable-line react-hooks/exhaustive-deps
  const fixes = detail.review.findings
    .map((f) => ({ f, fix: detail.items[`f:${f.id}`]?.fix ?? null }))
    .filter((x): x is { f: Finding; fix: Fix } => x.fix !== null && x.fix.status !== "failed" && x.fix.patch.trim() !== "" && x.f.status !== "dismissed");
  if (fixes.length === 0) return null;
  const accepted = fixes.filter((x) => x.fix.status === "ready" && (x.fix.acceptedAt ?? null) !== null);
  const applied = fixes.filter((x) => x.fix.status === "applied" && (x.fix.pushedAt ?? null) === null);
  const unstaged = applied.filter((x) => (x.fix.stage ?? "unstaged") === "unstaged");
  const staged = applied.filter((x) => x.fix.stage === "staged");
  const committed = applied.filter((x) => x.fix.stage === "committed");
  const pushed = fixes.filter((x) => (x.fix.pushedAt ?? null) !== null);
  const integrating = ws?.integration?.status === "running";
  const allIn = accepted.length === 0 && unstaged.length === 0 && (staged.length > 0 || committed.length > 0);
  const mine = detail.summary.role === "author";
  const act = (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    work()
      .then(() => {
        onChanged();
        loadWs();
      })
      .catch((c) => onError(describe(c)))
      .finally(() => setBusy(null));
  };
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Icon name="Code" className="size-4 text-muted-foreground" />
        <span className="font-medium">Fixes</span>
        <span className="text-muted-foreground">
          {fixes.length} proposed · {accepted.length} accepted, not staged · {staged.length + unstaged.length} in the workspace · {committed.length} committed · {pushed.length} pushed
        </span>
        <div className="flex-1" />
        {integrating ? (
          <Spinner label="Staging accepted fixes — merging overlaps…" />
        ) : (
          <Button size="sm" disabled={busy !== null || accepted.length === 0} onClick={() => act("stage", () => rpc.call("integrate_start", { ref: refObj, validateAfter: false }))}>
            {busy === "stage" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Download" className="size-3.5" />}
            Stage {accepted.length > 0 ? accepted.length : ""} accepted fix{accepted.length === 1 ? "" : "es"}
          </Button>
        )}
        {unstaged.length > 0 && (
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => act("stageall", () => rpc.call("workspace_stage", { ref: refObj, items: unstaged.map((x) => `f:${x.f.id}`), stage: true }))}>
            Stage {unstaged.length} changed
          </Button>
        )}
        <Button size="sm" variant={allIn ? "default" : "outline"} disabled={busy !== null || !allIn || integrating} onClick={() => setConfirm(true)}>
          <Icon name="Send" className="size-3.5" />
          Commit & push
        </Button>
        <Button size="sm" variant="ghost" onClick={onOpenWorkspace}>
          Workspace <Icon name="ChevronRight" className="size-3" />
        </Button>
      </div>
      {!allIn && (staged.length > 0 || unstaged.length > 0 || accepted.length > 0) && (
        <p className="text-[11px] text-muted-foreground">Commit & push unlocks once every accepted fix is staged.</p>
      )}
      {confirm && ws?.workspace != null && (
        <div className="space-y-2 rounded-md border border-primary/40 bg-primary/5 p-2">
          <div>
            {staged.length > 0 ? `Commit ${staged.length} staged fix${staged.length === 1 ? "" : "es"} and push` : "Push the committed fixes"} to{" "}
            <span className="font-mono">{ws.workspace.headRefName}</span>
            {mine ? "" : <span className="text-yellow-600 dark:text-yellow-400"> — {detail.author}'s branch; they'll see the commit on their PR</span>}.
          </div>
          {staged.length > 0 && (
            <Textarea
              value={message}
              onChange={setMessage}
              placeholder={ws.commitMessage?.status === "running" ? "Writing the commit message from the staged diff…" : "Commit message"}
              rows={3}
            />
          )}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={busy !== null || (staged.length > 0 && message.trim() === "") || ws.workspace.behind}
              onClick={() =>
                act("push", async () => {
                  if (staged.length > 0) await rpc.call("workspace_commit", { ref: refObj, message: message.trim() });
                  await rpc.call("workspace_push", refObj);
                  setConfirm(false);
                  setMessage("");
                })
              }
            >
              {busy === "push" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Send" className="size-3.5" />}
              Yes, commit & push
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            {ws.workspace.behind && <span className="text-yellow-600 dark:text-yellow-400">The branch moved on GitHub — re-stage on the new head first.</span>}
          </div>
        </div>
      )}
    </div>
  );
}

const autoCodeRequested = new Set<string>();
const autoVerifyRequested = new Set<string>();

/**
 * The fix's path to the PR branch, one button per step: make the changes in the
 * PR workspace → stage them → commit (message written from the staged diff) → push.
 */
function FixPipeline({
  rpc,
  refObj,
  item,
  fix,
  branchOwner,
  mine,
  onChanged,
  onError,
}: {
  rpc: Rpc;
  refObj: PrRef;
  item: string;
  fix: Fix;
  branchOwner: string;
  mine: boolean;
  onChanged: () => void;
  onError: (m: string) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [ws, setWs] = useState<{ staged: string[]; workspace: ReviewWorktree | null; commitMessage: { status: string; message: string } | null } | null>(null);
  const [message, setMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [confirmPush, setConfirmPush] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const key = prKey(refObj);
  const loadWs = useCallback(() => {
    rpc.call("workspace_get", refObj).then((d) => setWs(d), () => undefined);
  }, [rpc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => loadWs(), [loadWs]);
  useRealtime(CHANGED, (payload: unknown) => {
    if ((payload as { key?: string })?.key === key) loadWs();
  });
  const drafted = ws?.commitMessage?.status === "ready" ? ws.commitMessage.message : null;
  useEffect(() => {
    if (drafted !== null) setMessage(drafted);
  }, [drafted]);
  const act = (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setDone(null);
    work()
      .then(() => {
        onChanged();
        loadWs();
      })
      .catch((c) => onError(describe(c)))
      .finally(() => setBusy(null));
  };
  const pushed = (fix.pushedAt ?? null) !== null;
  const stage = pushed ? "pushed" : fix.status === "applied" ? (fix.stage ?? "unstaged") : "proposed";
  const branch = ws?.workspace?.headRefName ?? "the PR branch";
  const ahead = ws?.workspace?.ahead ?? 0;
  const stagedCount = ws?.staged.length ?? 0;
  const steps: Array<{ id: string; label: string; done: boolean; current: boolean }> = [
    { id: "apply", label: "Make the changes", done: stage !== "proposed", current: stage === "proposed" },
    { id: "stage", label: "Stage", done: stage === "staged" || stage === "committed" || stage === "pushed", current: stage === "unstaged" },
    { id: "commit", label: "Commit", done: stage === "committed" || stage === "pushed", current: stage === "staged" },
    { id: "push", label: "Push", done: stage === "pushed", current: stage === "committed" },
  ];
  const spin = (id: string) => (busy === id ? <Icon name="Loader" className="size-3.5 animate-spin" /> : null);
  return (
    <div className="space-y-2 rounded-md border border-border bg-card px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        {steps.map((st, i) => (
          <span key={st.id} className="inline-flex items-center gap-1.5">
            {i > 0 && <Icon name="ChevronRight" className="size-3 text-muted-foreground" />}
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5",
                st.done ? "bg-green-600/15 text-green-700 dark:text-green-400" : st.current ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground",
              )}
            >
              {st.done ? <Icon name="Check" className="size-3" /> : <span className="text-[10px]">{i + 1}</span>}
              {st.label}
            </span>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {stage === "proposed" && (
          <Button
            size="sm"
            disabled={busy !== null || (fix.conflict ?? null) !== null}
            onClick={() =>
              act("apply", () =>
                rpc.call("fix_apply", { ref: refObj, item }).then((r) => {
                  if (!r.applied) throw new Error(`The patch did not apply: ${r.detail}`);
                  setDone("Changes made in the PR workspace (not staged).");
                }),
              )
            }
          >
            {spin("apply") ?? <Icon name="Download" className="size-3.5" />}
            Make the changes
          </Button>
        )}
        {stage === "proposed" && (fix.conflict ?? null) !== null && <span className="text-[11px] text-yellow-600 dark:text-yellow-400">{fix.conflict}</span>}
        {stage === "unstaged" && (
          <Button size="sm" disabled={busy !== null} onClick={() => act("stage", () => rpc.call("workspace_stage", { ref: refObj, items: [item], stage: true }))}>
            {spin("stage") ?? <Icon name="Check" className="size-3.5" />}
            Stage changes
          </Button>
        )}
        {stage === "staged" && !committing && (
          <>
            <Button size="sm" disabled={busy !== null} onClick={() => setCommitting(true)}>
              <Icon name="Check" className="size-3.5" />
              Commit…
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => act("unstage", () => rpc.call("workspace_stage", { ref: refObj, items: [item], stage: false }))}>
              Unstage
            </Button>
          </>
        )}
        {stage === "committed" && !confirmPush && (
          <Button size="sm" disabled={busy !== null || ahead === 0 || ws?.workspace?.behind === true} onClick={() => setConfirmPush(true)}>
            <Icon name="Send" className="size-3.5" />
            Push to {branch}
          </Button>
        )}
        {stage === "pushed" && <span className="text-[11px] text-green-700 dark:text-green-400">Pushed to {branch}.</span>}
        {done !== null && <span className="text-[11px] text-muted-foreground">{done}</span>}
      </div>
      {stage === "staged" && committing && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <span>
              Commit message for the {stagedCount} staged file{stagedCount === 1 ? "" : "s"}
              {stagedCount > (fix.patch.match(/^diff --git |^\+\+\+ /gm)?.length ?? 0) ? " (includes other staged changes)" : ""}
            </span>
            <div className="flex-1" />
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px]"
              disabled={busy !== null || ws?.commitMessage?.status === "running"}
              onClick={() => act("draft", () => rpc.call("commit_message_draft", refObj))}
            >
              {ws?.commitMessage?.status === "running" ? <Icon name="Loader" className="size-3 animate-spin" /> : <Icon name="Bot" className="size-3" />}
              {ws?.commitMessage?.status === "running" ? "Writing…" : "Regenerate message"}
            </Button>
          </div>
          <Textarea
            value={message}
            onChange={setMessage}
            placeholder={ws?.commitMessage?.status === "running" ? "Writing the commit message from the staged diff…" : "Commit message"}
            rows={3}
          />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={busy !== null || message.trim() === ""}
              onClick={() =>
                act("commit", () =>
                  rpc.call("workspace_commit", { ref: refObj, message: message.trim() }).then((r) => {
                    setDone(r.detail);
                    setCommitting(false);
                  }),
                )
              }
            >
              {spin("commit") ?? <Icon name="Check" className="size-3.5" />}
              Commit
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCommitting(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {stage === "committed" && confirmPush && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span>
            Push {ahead} commit{ahead === 1 ? "" : "s"} to <span className="font-mono">{branch}</span>
            {mine ? "" : <span className="text-yellow-600 dark:text-yellow-400"> — {branchOwner}'s branch; they'll see it on their PR</span>}?
          </span>
          <Button
            size="sm"
            disabled={busy !== null}
            onClick={() =>
              act("push", () =>
                rpc.call("workspace_push", refObj).then((r) => {
                  setDone(r.detail);
                  setConfirmPush(false);
                }),
              )
            }
          >
            {spin("push") ?? <Icon name="Send" className="size-3.5" />}
            Yes, push
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmPush(false)}>
            Cancel
          </Button>
        </div>
      )}
      {ws?.workspace?.behind === true && stage === "committed" && (
        <p className="text-[11px] text-yellow-600 dark:text-yellow-400">The branch moved on GitHub since this was committed; pushing would be rejected.</p>
      )}
    </div>
  );
}

function FindingCard({
  rpc,
  refObj,
  finding,
  state,
  files,
  locating,
  onLocate,
  suggesting,
  onSuggest,
  verifying,
  onVerify,
  branchOwner,
  mine,
  onChanged,
  onError,
  onDiscuss,
  discussBusy,
  discussActive,
}: {
  rpc: Rpc;
  refObj: PrRef;
  finding: Finding;
  state: ItemState;
  files: PrFile[];
  locating: boolean;
  onLocate: () => void;
  suggesting: boolean;
  onSuggest: (ids?: string[]) => void;
  verifying: boolean;
  onVerify: (ids?: string[]) => void;
  branchOwner: string;
  mine: boolean;
  onChanged: () => void;
  onError: (message: string) => void;
  onDiscuss: (item: string, label: string) => void;
  discussBusy: boolean;
  discussActive: boolean;
}) {
  const [text, setText] = useState(state.draft ?? "");
  const [busy, setBusy] = useState(false);
  const lastDraft = useRef(state.draft);
  const adoptNext = useRef(false);
  useEffect(() => {
    if (state.draft !== lastDraft.current) {
      if (adoptNext.current || text === "" || text === lastDraft.current) setText(state.draft ?? "");
      adoptNext.current = false;
      lastDraft.current = state.draft;
    }
  }, [state.draft, text]);
  const item = `f:${finding.id}`;
  const where = `${finding.path}${finding.line === null ? "" : `:${finding.line}`}`;
  // Where Post attaches the comment: the saved target (yours or the discussion's), else the best inline location.
  const sameLoc = (x: { path: string; startLine: number; endLine: number }, y: { path: string; startLine: number; endLine: number }) =>
    x.path === y.path && x.startLine === y.startLine && x.endLine === y.endLine;
  const baseLocations = refsOf(finding);
  const saved = finding.target;
  const locations =
    saved !== null && !baseLocations.some((r) => sameLoc(r, saved))
      ? [...baseLocations, { ...saved, note: "chosen in the discussion" }]
      : baseLocations;
  const targets = locations.map((r) => commentTarget(files, r));
  const bestIndex = Math.max(0, targets.findIndex((t) => t.mode === "inline"));
  const savedIndex = saved === null ? -1 : locations.findIndex((r) => sameLoc(r, saved));
  const chosen = Math.min(savedIndex >= 0 ? savedIndex : bestIndex, locations.length - 1);
  const setTarget = (i: number) => {
    const r = locations[i];
    rpc
      .call("finding_set_target", { ref: refObj, findingId: finding.id, target: { path: r.path, startLine: r.startLine, endLine: r.endLine } })
      .then(onChanged, (c) => onError(describe(c)));
  };
  const posted = finding.posted;
  const postedText = posted === null ? null : posted.mode === "inline" ? posted.body : posted.body.split("\n").slice(2).join("\n");
  // A one-click GitHub suggestion goes in a ```suggestion block and must attach to exactly the lines it replaces.
  const sug = finding.suggestion ?? null;
  const sugInline = sug !== null && commentTarget(files, { path: sug.path, startLine: sug.startLine, endLine: sug.endLine }).mode === "inline";
  const [withSuggestion, setWithSuggestion] = useRemembered<boolean>(`ghpr:${prKey(refObj)}:sug:${finding.id}`, true);
  const [findingTab, setFindingTab] = useRemembered<"context" | "fix">(`ghpr:${prKey(refObj)}:findingtab:${finding.id}`, "context");
  // A finding the review couldn't confirm gets checked as soon as it's shown (older rounds included; once per PR per session).
  useEffect(() => {
    if (finding.status !== "open" || finding.confidence === "confirmed" || (finding.verification ?? null) !== null || verifying) return;
    const k = prKey(refObj);
    if (autoVerifyRequested.has(k)) return;
    autoVerifyRequested.add(k);
    onVerify();
  }, [finding.id, verifying]); // eslint-disable-line react-hooks/exhaustive-deps
  // Opening a fix with no code yet writes the code for every finding on the PR that lacks it (once per PR per session).
  const hasCode = state.fix !== null && state.fix.status !== "failed" && state.fix.patch.trim() !== "";
  useEffect(() => {
    if (findingTab !== "fix" || hasCode || suggesting || state.fix?.status === "pending" || finding.status === "dismissed") return;
    const k = prKey(refObj);
    if (autoCodeRequested.has(k)) return;
    autoCodeRequested.add(k);
    onSuggest();
  }, [findingTab, hasCode, suggesting]); // eslint-disable-line react-hooks/exhaustive-deps
  const useSug = sug !== null && sugInline && withSuggestion;
  const outBody = useSug ? `${text.trim()}\n\n\`\`\`suggestion\n${sug.replacement.replace(/\n+$/, "")}\n\`\`\`` : text;
  const outTarget = useSug
    ? { path: sug.path, startLine: sug.startLine, endLine: sug.endLine }
    : { path: locations[chosen].path, startLine: locations[chosen].startLine, endLine: locations[chosen].endLine };
  const moving = posted !== null && !sameLoc(posted, outTarget);
  const edited = posted !== null && (moving || outBody.trim() !== (postedText ?? "").trim());
  const [postedWhere, setPostedWhere] = useState<string | null>(null);
  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    work()
      .then(onChanged)
      .catch((cause) => onError(describe(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <div className={cn("rounded-lg border border-border bg-card", finding.status === "dismissed" && "opacity-60")}>
      <div className="flex w-full items-center gap-2 px-3 py-2">
        <PriorityChip priority={finding.priority} />
        <Chip tone={SEVERITY_TONE[finding.severity] ?? "muted"}>{finding.severity}</Chip>
        {finding.confidence === "plausible" && <Chip tone="muted">unverified</Chip>}
        <span className="min-w-0 flex-1 truncate text-xs">
          <span className="font-medium">{finding.title}</span>
          <span className="ml-2 font-mono text-muted-foreground">{where}</span>
        </span>
        {finding.status === "posted" && <Chip tone="good">posted{finding.postedAt === null ? "" : ` ${ago(finding.postedAt)}`}</Chip>}
        {finding.status === "dismissed" && <Chip>dismissed</Chip>}
      </div>

        <div className="space-y-2 border-t border-border px-3 py-3">
          {finding.scenario !== null && finding.scenario !== "" && (
            <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
              <span className="font-medium">Failure scenario: </span>
              {finding.scenario}
            </div>
          )}
          {(() => {
            const v = finding.verification ?? null;
            if (v === null) {
              return finding.confidence !== "confirmed" ? (
                <div className="flex items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                  {verifying ? (
                    <Spinner label="Verifying against the code — confirming or refuting before you spend time on it…" />
                  ) : (
                    <>
                      <span>The review couldn't confirm this one.</span>
                      <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => onVerify([finding.id])}>
                        Verify it
                      </Button>
                    </>
                  )}
                </div>
              ) : null;
            }
            const look =
              v.verdict === "confirmed"
                ? { cls: "border-green-600/40 bg-green-600/5", label: "Verified", tone: "text-green-700 dark:text-green-400" }
                : v.verdict === "refuted"
                  ? { cls: "border-border bg-muted/30", label: "Refuted — dismissed", tone: "text-muted-foreground" }
                  : { cls: "border-yellow-500/50 bg-yellow-500/5", label: "Couldn't confirm", tone: "text-yellow-700 dark:text-yellow-400" };
            return (
              <div className={cn("rounded-md border px-3 py-2 text-xs", look.cls)}>
                <span className={cn("font-medium", look.tone)}>{look.label}: </span>
                <Markdown content={v.evidence} className="inline text-xs [&>p]:inline" />
              </div>
            );
          })()}
          {postedWhere !== null && <p className="text-[11px] text-green-600 dark:text-green-400">Posted {postedWhere}.</p>}
          <Markdown content={finding.body} className="text-sm" />
          {(() => {
            const hasFix = (finding.fix ?? null) !== null || finding.suggestion !== null || (state.fix !== null && state.fix.status !== "failed");
            return (
              <div className="flex items-center gap-1 border-b border-border">
                {(
                  [
                    ["context", "Context"],
                    ["fix", "Proposed fix"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setFindingTab(id)}
                    className={cn(
                      "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-xs transition-colors hover:text-foreground",
                      findingTab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground",
                    )}
                  >
                    <Icon name={id === "context" ? "FileText" : "Code"} className="size-3.5" />
                    {label}
                    {id === "fix" && state.fix?.status === "pending" && <Icon name="Loader" className="size-3 animate-spin" />}
                    {id === "fix" && hasFix && state.fix?.status !== "pending" && <span className="size-1.5 rounded-full bg-green-600" />}
                  </button>
                ))}
              </div>
            );
          })()}
          {findingTab === "context" && (
            <>
          <FindingContext
            rpc={rpc}
            refObj={refObj}
            id={finding.id}
            refs={locations}
            attached={chosen}
            files={files}
            missing={
              finding.refs.length === 0
                ? {
                    hint: "Only the flagged line is known for this finding — it predates related-code locations.",
                    busy: locating,
                    busyLabel: "Finding related code…",
                    actionLabel: "Find related code",
                    onAction: onLocate,
                  }
                : null
            }
          />
            </>
          )}
          {findingTab === "fix" && (
            <div className="space-y-2">
              {(() => {
                const code = state.fix !== null && state.fix.status !== "failed" && state.fix.patch.trim() !== "" ? state.fix : null;
                const prose = (finding.fix ?? null) !== null ? (finding.fix ?? "") : (code?.summary ?? "");
                return (
                  <>
                    {prose !== "" && (
                      <div className="flex gap-2 rounded-md border border-green-600/30 bg-green-600/5 px-3 py-2">
                        <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-green-700 dark:text-green-400" />
                        <Markdown content={prose} className="text-sm" />
                      </div>
                    )}
                    {code !== null ? (
                      <FixContextView rpc={rpc} refObj={refObj} findingId={finding.id} fix={code} files={files} />
                    ) : suggesting || state.fix?.status === "pending" ? (
                      <div className="rounded-md border border-dashed border-border px-3 py-6 text-center">
                        <Spinner label="Writing the fix as code — the changed files with a note on each change…" />
                      </div>
                    ) : (
                      <div className="space-y-2 rounded-md border border-dashed border-border px-3 py-3">
                        {sug !== null && <SuggestionPreview rpc={rpc} refObj={refObj} suggestion={sug} />}
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span>{prose === "" ? "No proposed fix yet." : "No code for this fix yet."}</span>
                          <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => onSuggest([finding.id])}>
                            <Icon name="Code" className="size-3" />
                            Show the fix as code
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                );
              })()}
              {hasCode && state.fix !== null && (
                <FixPipeline
                  rpc={rpc}
                  refObj={refObj}
                  item={item}
                  fix={state.fix}
                  branchOwner={branchOwner}
                  mine={mine}
                  onChanged={onChanged}
                  onError={onError}
                />
              )}
              {sug !== null &&
                (sugInline ? (
                  <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <input type="checkbox" checked={withSuggestion} onChange={(e) => setWithSuggestion(e.target.checked)} />
                    Post the comment as a one-click GitHub suggestion (attaches to lines {sug.startLine}
                    {sug.endLine !== sug.startLine ? `–${sug.endLine}` : ""} of {sug.path.split("/").pop()})
                  </label>
                ) : (
                  <p className="text-[11px] text-muted-foreground">The suggested lines aren't in the PR diff, so it can't be a GitHub suggestion; the comment describes the fix.</p>
                ))}
              <div className="flex flex-wrap items-center gap-2">
                {state.fix !== null && state.fix.status === "ready" && state.fix.patch.trim() !== "" &&
                  ((state.fix.acceptedAt ?? null) !== null ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 border-green-600/50 text-xs text-green-700 dark:text-green-400"
                      onClick={() => rpc.call("fix_accept", { ref: refObj, item, accepted: false }).then(onChanged, (c) => onError(describe(c)))}
                    >
                      <Icon name="Check" className="size-3.5" /> Accepted — undo
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => rpc.call("fix_accept", { ref: refObj, item, accepted: true }).then(onChanged, (c) => onError(describe(c)))}
                    >
                      <Icon name="Check" className="size-3.5" /> Accept fix
                    </Button>
                  ))}
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onDiscuss(item, where)}>
                  <Icon name="MessagesSquare" className="size-3.5" />
                  {state.discussThreadId !== null ? "Revise in discussion" : "Discuss the fix"}
                </Button>
                {state.fix !== null && state.fix.status !== "pending" && (
                  <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={suggesting} onClick={() => onSuggest([finding.id])}>
                    <Icon name="RefreshCw" className="size-3.5" /> Regenerate code
                  </Button>
                )}
                <span className="text-[11px] text-muted-foreground">A preview — nothing is applied. Update from discussion refreshes it.</span>
              </div>
            </div>
          )}
          {(
            <>
              <Textarea
                value={text}
                onChange={setText}
                onBlur={() => {
                  if (text !== (state.draft ?? "")) rpc.call("draft_save", { ref: refObj, item, text }).catch(() => undefined);
                }}
                placeholder={posted === null ? "The review comment to post…" : "Edit the posted comment…"}
                rows={3}
              />
              {posted !== null && (
                <p className="text-[11px] text-muted-foreground">
                  Posted {describeTarget({ path: posted.path, startLine: posted.startLine, endLine: posted.endLine, mode: posted.mode })}
                  {" · "}
                  <UrlLink href={posted.url} className="underline-offset-2 hover:text-foreground hover:underline">
                    view on GitHub
                  </UrlLink>
                  {edited && <span className="text-yellow-600 dark:text-yellow-400"> · changed since posting</span>}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span>Attach to</span>
                <select
                  value={chosen}
                  onChange={(e) => setTarget(Number(e.target.value))}
                  aria-label="Where to attach the comment"
                  className="h-7 min-w-0 max-w-full flex-1 truncate rounded-md border border-border bg-background px-2 font-mono text-[11px] outline-none focus:border-primary/50"
                >
                  {locations.map((r, i) => (
                    <option key={i} value={i}>
                      {r.path.split("/").pop()}:{r.startLine}
                      {r.endLine !== r.startLine ? `–${r.endLine}` : ""}
                      {targets[i].mode === "inline" ? "" : targets[i].mode === "file" ? " (file comment)" : " (not in diff)"}
                      {r.note === "chosen in the discussion" ? " — from discussion" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <p className="text-[11px] text-muted-foreground">
                {useSug
                  ? `Posts as a GitHub suggestion on the lines it replaces (${sug.path.split("/").pop()}:${sug.startLine}${sug.endLine !== sug.startLine ? `–${sug.endLine}` : ""}); untick it above to attach elsewhere.`
                  : posted === null
                  ? `Posts ${describeTarget(targets[chosen])}.`
                  : moving
                    ? `Update moves it: deletes the comment on GitHub and reposts ${describeTarget(targets[chosen])}.`
                    : "Update edits the comment on GitHub in place."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={discussActive ? "secondary" : "outline"}
                  size="sm"
                  disabled={discussBusy}
                  onClick={() => onDiscuss(item, where)}
                >
                  <Icon name={discussBusy ? "Loader" : "MessagesSquare"} className={cn("size-3.5", discussBusy && "animate-spin")} />
                  {state.discussThreadId !== null ? "Resume discussion" : "Discuss"}
                </Button>
                <SyncFromDiscussionButton
                  rpc={rpc}
                  refObj={refObj}
                  item={item}
                  state={state}
                  label="Update from discussion"
                  onRequested={() => (adoptNext.current = true)}
                  onChanged={onChanged}
                  onError={onError}
                />
                <div className="flex-1" />
                {finding.status === "posted" ? null : finding.status === "open" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    disabled={busy}
                    onClick={() => act(() => rpc.call("finding_set", { ref: refObj, findingId: finding.id, status: "dismissed" }))}
                  >
                    Dismiss
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    disabled={busy}
                    onClick={() => act(() => rpc.call("finding_set", { ref: refObj, findingId: finding.id, status: "open" }))}
                  >
                    Restore
                  </Button>
                )}
                {finding.status === "posted" && posted === null ? (
                  <span className="text-[11px] text-muted-foreground">
                    Posted before comment edits were supported — edit it on GitHub.
                  </span>
                ) : posted !== null ? (
                  <Button
                    size="sm"
                    disabled={busy || text.trim() === "" || !edited}
                    onClick={() =>
                      act(() =>
                        rpc
                          .call("finding_update_posted", {
                            ref: refObj,
                            findingId: finding.id,
                            body: outBody,
                            target: outTarget,
                          })
                          .then((r) => setPostedWhere(r.where)),
                      )
                    }
                  >
                    {busy ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="RefreshCw" className="size-3.5" />}
                    {moving ? "Move & update on GitHub" : "Update on GitHub"}
                  </Button>
                ) : (
                <Button
                  size="sm"
                  disabled={busy || text.trim() === ""}
                  onClick={() =>
                    act(() =>
                      rpc
                        .call("finding_post", {
                          ref: refObj,
                          findingId: finding.id,
                          body: outBody,
                          target: outTarget,
                        })
                        .then((r) => setPostedWhere(r.where)),
                    )
                  }
                >
                  {busy ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Send" className="size-3.5" />}
                  Post comment
                </Button>
                )}
              </div>
            </>
          )}
        </div>

    </div>
  );
}

/** Last detail per PR for this window, so re-opening renders instantly. */
const detailMemo = new Map<string, PrDetail>();

/**
 * The PR workspace: the one copy of the PR's code every review, discussion, and
 * fix shares. Fixes are applied here; this bar shows what's applied, re-reviews
 * and tests it, commits it, and (separately) pushes it to the PR branch.
 */
function WorkspaceBar({
  rpc,
  refObj,
  hasCheckout,
  onError,
  compact = false,
  onOpen,
  onOpenRun,
}: {
  rpc: Rpc;
  refObj: PrRef;
  hasCheckout: boolean;
  onError: (m: string) => void;
  /** Show a workspace worker's thread in the discussion pane. */
  onOpenRun?: (item: string, threadId: string, label: string) => void;
  /** One-line summary (top of every tab) that links to the Workspace tab. */
  compact?: boolean;
  onOpen?: () => void;
}) {
  type Data = {
    workspace: ReviewWorktree | null;
    patch: string;
    unpushedPatch: string;
    fingerprint: string;
    validation: ValidationState;
    accepted: Array<{ item: string; title: string; priority: string | null; summary: string }>;
    integration: Integration | null;
    applied: Array<{ item: string; title: string; stage: "unstaged" | "staged" | "committed" | null; files: string[]; sharesWith: string[] }>;
    staged: string[];
    commitMessage: { status: "running" | "ready" | "failed"; message: string; threadId: string | null } | null;
    workspaceError: string | null;
    merge: {
      from: "base" | "head";
      target: string;
      status: "conflicted" | "resolving" | "resolved" | "failed";
      threadId: string | null;
      summary: string;
      build: "pass" | "fail" | "skipped" | null;
      error: string | null;
    } | null;
    strays: Array<{ path: string; changes: number; ahead: number; inWorkspace: boolean }>;
  };
  const [data, setData] = useState<Data | null>(null);
  const key = prKey(refObj);
  const open = !compact;
  const [view, setView] = useState<"uncommitted" | "unpushed">("uncommitted");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"discard" | "push" | "abort" | null>(null);
  const [mergeGuidance, setMergeGuidance] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [validateAfter, setValidateAfter] = useRemembered<boolean>("ghpr:integrate:validateAfter", true);
  const load = useCallback(() => {
    rpc.call("workspace_get", refObj).then((d) => setData(d as Data), () => undefined);
  }, [rpc, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => load(), [load]);
  useRealtime(CHANGED, (payload: unknown) => {
    if ((payload as { key?: string })?.key === key) load();
  });
  const drafted = data?.commitMessage?.status === "ready" ? data.commitMessage.message : null;
  const lastDrafted = useRef<string | null>(null);
  useEffect(() => {
    if (drafted !== null && drafted !== lastDrafted.current) {
      lastDrafted.current = drafted;
      setMessage(drafted);
    }
  }, [drafted]);
  const ws = data?.workspace ?? null;
  if (ws === null) {
    if ((data?.workspaceError ?? null) !== null) {
      return (
        <p className="mt-1 text-[11px] text-yellow-600 dark:text-yellow-400">
          PR workspace couldn't be set up: {data?.workspaceError} Fixes are only ever applied in the PR workspace, never in your checkouts.
        </p>
      );
    }
    return hasCheckout ? (
      <p className="mt-1 text-[11px] text-muted-foreground">PR workspace: set up on the first review, discussion, or fix.</p>
    ) : (
      <p className="mt-1 text-[11px] text-muted-foreground">No local clone of this repo under the repos directory, so there's no PR workspace.</p>
    );
  }
  const files = ws.changes.length;
  const accepted = data?.accepted ?? [];
  const integration = data?.integration ?? null;
  const integrating = integration?.status === "running";
  const merge = data?.merge ?? null;
  const strays = data?.strays ?? [];
  const missing = strays.filter((x) => !x.inWorkspace);
  const pending = files > 0 || ws.ahead > 0 || accepted.length > 0 || integrating || ws.merging;
  const validation = data?.validation ?? { review: null, tests: null };
  const fresh = (r: ValidationRun | null) => r !== null && r.status === "done" && r.fingerprint === data?.fingerprint;
  const act = (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setDone(null);
    work()
      .then(() => load())
      .catch((c) => onError(describe(c)))
      .finally(() => setBusy(null));
  };
  const validate = (kind: ValidationKind) => act(kind, () => rpc.call("validate_start", { ref: refObj, kind }));
  const notes: FixNote[] = [validation.review, validation.tests]
    .filter((r): r is ValidationRun => fresh(r))
    .flatMap((r) => r.findings.map((f) => ({ path: f.path, startLine: f.startLine, endLine: f.endLine, note: `${f.severity.toUpperCase()}: ${f.note}` })));
  const shownPatch = view === "unpushed" ? (data?.unpushedPatch ?? "") : (data?.patch ?? "");
  const pushWarnings = [
    !fresh(validation.review) && "not re-reviewed since the last change",
    !fresh(validation.tests) && "checks not run since the last change",
    fresh(validation.review) && validation.review?.verdict === "fail" && "re-review says don't push as is",
    fresh(validation.tests) && validation.tests?.verdict === "fail" && "checks failed",
  ].filter((x): x is string => typeof x === "string");

  return (
    <div className={cn("mt-2 rounded-md border px-3 py-2 text-[11px]", pending ? "border-primary/40 bg-primary/5" : "border-border")}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon name="Folder" className="size-3.5 text-muted-foreground" />
        <span className="font-medium">PR workspace</span>
        <span className="font-mono text-muted-foreground">
          {ws.headRefName} @ {ws.headSha.slice(0, 10)}
        </span>
        <span className="min-w-0 truncate font-mono text-muted-foreground/70">{ws.path}</span>
        <div className="flex-1" />
        {pending ? (
          <>
            {integrating && <Chip tone="accent">applying fixes…</Chip>}
            {accepted.length > 0 && !integrating && <Chip tone="good">{accepted.length} accepted, not applied</Chip>}
            {ws.merging && <Chip tone="warn">merge in progress{ws.conflicts.length > 0 ? ` · ${ws.conflicts.length} conflicted` : ""}</Chip>}
            {files > 0 && !ws.merging && <Chip tone="accent">{files} file{files === 1 ? "" : "s"} uncommitted</Chip>}
            {ws.ahead > 0 && <Chip tone="accent">{ws.ahead} commit{ws.ahead === 1 ? "" : "s"} not pushed</Chip>}
            <ValidationChip label="re-review" run={validation.review} fresh={fresh(validation.review)} />
            <ValidationChip label="checks" run={validation.tests} fresh={fresh(validation.tests)} />
          </>
        ) : (
          <span className="text-muted-foreground">in sync with the PR — every discussion and fix reads this copy</span>
        )}
        {ws.baseBehind > 0 && !ws.merging && <Chip tone="warn">{ws.baseBehind} behind {ws.baseRefName}</Chip>}
        {missing.length > 0 && <Chip tone="warn">changes in {missing.length} other checkout{missing.length === 1 ? "" : "s"}</Chip>}
        {compact && onOpen !== undefined && (
          <Button variant={pending ? "default" : "outline"} size="sm" className="h-6 text-[11px]" onClick={onOpen}>
            {pending ? "Stage, validate & push" : "Open workspace"} <Icon name="ChevronRight" className="size-3" />
          </Button>
        )}
      </div>
      {ws.behind && !ws.merging && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-yellow-600 dark:text-yellow-400">
          <span>
            The PR branch moved on GitHub ({ws.upstreamSha.slice(0, 10)}) after these changes were made, so a push would be rejected. Merge it into the
            workspace first{files > 0 ? " (commit or discard the uncommitted changes before merging)" : ""}.
          </span>
          <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null || files > 0} onClick={() => act("update", () => rpc.call("workspace_update", { ref: refObj, from: "head" }).then((r) => setDone(r.detail)))}>
            {busy === "update" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="GitMerge" className="size-3.5" />}
            Merge PR branch
          </Button>
        </div>
      )}
      {ws.baseBehind > 0 && !ws.merging && open && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
          <span>
            {ws.baseRefName} has {ws.baseBehind} commit{ws.baseBehind === 1 ? "" : "s"} this PR doesn't. Merging them in here (then committing and pushing) clears GitHub's
            conflicts; conflicts are resolved in the workspace.{files > 0 ? " Commit or discard the uncommitted changes first." : ""}
          </span>
          <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null || files > 0} onClick={() => act("update", () => rpc.call("workspace_update", { ref: refObj, from: "base" }).then((r) => setDone(r.detail)))}>
            {busy === "update" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="GitMerge" className="size-3.5" />}
            Update from {ws.baseRefName}
          </Button>
        </div>
      )}
      {strays.length > 0 && (
        <div className={cn("mt-1 space-y-1 rounded-md border px-2 py-1.5", missing.length > 0 ? "border-yellow-500/50 bg-yellow-500/10" : "border-border")}>
          <p className={missing.length > 0 ? "text-yellow-700 dark:text-yellow-300" : "text-muted-foreground"}>
            {missing.length > 0 ? (
              <>
                Other checkouts on <span className="font-mono">{ws.headRefName}</span> hold changes this PR doesn't have. They aren't in the workspace, so they won't be pushed
                from here. Import them (the checkout is left as is), or push or discard them there.
              </>
            ) : (
              <>
                Other checkouts on <span className="font-mono">{ws.headRefName}</span> still hold copies of changes that are already in the workspace. Discard them there once
                the workspace is pushed.
              </>
            )}
          </p>
          {strays.map((x) => (
            <div key={x.path} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono" title={x.path}>
                {x.path}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {x.changes > 0 ? `${x.changes} uncommitted` : ""}
                {x.changes > 0 && x.ahead > 0 ? " · " : ""}
                {x.ahead > 0 ? `${x.ahead} unpushed commit${x.ahead === 1 ? "" : "s"}` : ""}
              </span>
              {x.inWorkspace ? (
                <Chip tone="good">✓ already in the workspace</Chip>
              ) : (
                <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null || ws.merging} onClick={() => act("import", () => rpc.call("workspace_import", { ref: refObj, path: x.path }).then((r) => setDone(r.detail)))}>
                  Import into workspace
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {done !== null && <p className="mt-1 text-green-600 dark:text-green-400">{done}</p>}
      {open && (
        <div className="mt-3 space-y-4">
          {ws.merging && (
            <section className="space-y-2 rounded-md border border-yellow-500/50 bg-yellow-500/5 p-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Merge in progress · {merge?.target ?? "merge"}</div>
              {ws.conflicts.length > 0 ? (
                <div>
                  <p>{ws.conflicts.length} file{ws.conflicts.length === 1 ? "" : "s"} still conflicted:</p>
                  <ul className="ml-4 list-disc font-mono">
                    {ws.conflicts.map((c) => (
                      <li key={c}>{c}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-green-600 dark:text-green-400">No conflicts left. Review the merge result below, then commit it.</p>
              )}
              {merge?.status === "resolving" && <Spinner label="Claude is resolving the conflicts in the workspace…" />}
              {merge?.threadId !== null && merge?.threadId !== undefined && onOpenRun !== undefined && (
                <Button size="sm" variant="outline" className="h-6 text-[11px]" onClick={() => onOpenRun("w:merge", merge.threadId as string, `Resolve merge of ${merge.target}`)}>
                  <Icon name="MessagesSquare" className="size-3.5" />
                  Open worker thread
                </Button>
              )}
              {merge?.status === "failed" && <p className="text-destructive">{merge.error}</p>}
              {merge?.status === "resolved" && (
                <div className="space-y-1">
                  <Markdown content={merge.summary} className="text-xs" />
                  {merge.build !== null && <Chip tone={merge.build === "pass" ? "good" : merge.build === "fail" ? "bad" : "warn"}>build: {merge.build}</Chip>}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {ws.conflicts.length > 0 && merge?.status !== "resolving" && (
                  <>
                    <input
                      value={mergeGuidance}
                      onChange={(e) => setMergeGuidance(e.target.value)}
                      placeholder="Optional guidance for resolving"
                      className="h-6 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[11px] outline-none focus:border-primary/50"
                    />
                    <Button size="sm" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("resolve", () => rpc.call("merge_resolve", { ref: refObj, guidance: mergeGuidance }))}>
                      <Icon name="Bot" className="size-3.5" />
                      Resolve conflicts with Claude
                    </Button>
                  </>
                )}
                {ws.conflicts.length === 0 && (
                  <Button size="sm" className="h-6 text-[11px]" disabled={busy !== null || merge?.status === "resolving"} onClick={() => act("mergecommit", () => rpc.call("merge_commit", refObj).then((r) => setDone(r.detail)))}>
                    {busy === "mergecommit" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Check" className="size-3.5" />}
                    Commit merge
                  </Button>
                )}
                {confirm === "abort" ? (
                  <>
                    <span className="text-destructive">Abort the merge and drop its resolutions?</span>
                    <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("abort", () => rpc.call("merge_abort", refObj).then(() => setConfirm(null)))}>
                      Yes, abort
                    </Button>
                    <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={() => setConfirm(null)}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" className="h-6 text-[11px] text-muted-foreground" disabled={busy !== null || merge?.status === "resolving"} onClick={() => setConfirm("abort")}>
                    Abort merge
                  </Button>
                )}
              </div>
              <p className="text-muted-foreground">You can also edit the conflicted files in {ws.path} yourself; the panel picks up what you resolve.</p>
            </section>
          )}
          {/* 0. accepted fixes */}
          {(accepted.length > 0 || integration !== null) && (
            <section className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Apply accepted fixes</div>
              {accepted.length > 0 && !integrating && (
                <>
                  <ol className="space-y-0.5">
                    {accepted.map((a, i) => (
                      <li key={a.item} className="flex gap-2">
                        <span className="w-4 text-right text-muted-foreground">{i + 1}.</span>
                        {a.priority !== null && <span className="font-mono text-[10px] uppercase text-muted-foreground">{a.priority}</span>}
                        <span className="min-w-0 flex-1 truncate">{a.title}</span>
                      </li>
                    ))}
                  </ol>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => act("integrate", () => rpc.call("integrate_start", { ref: refObj, validateAfter }))}
                    >
                      {busy === "integrate" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Download" className="size-3.5" />}
                      Apply {accepted.length} accepted fix{accepted.length === 1 ? "" : "es"}
                    </Button>
                    <label className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <input type="checkbox" checked={validateAfter} onChange={(e) => setValidateAfter(e.target.checked)} />
                      then re-review and run build & tests
                    </label>
                  </div>
                  <p className="text-muted-foreground">
                    One Claude run applies them in this order (highest priority first) and merges any that overlap, then compile-checks the result.
                    Nothing is committed or pushed.
                  </p>
                </>
              )}
              {integration !== null && (
                <IntegrationResult run={integration} onShowWorker={onOpenRun === undefined ? undefined : (t) => onOpenRun("w:integrate", t, "Apply accepted fixes")} />
              )}
            </section>
          )}

          {/* 1. changes */}
          {(files > 0 || ws.ahead > 0) && (
            <section className="space-y-2">
              {(data?.applied.length ?? 0) > 0 && (
                <div className="space-y-1 rounded-md border border-border bg-card p-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Fixes in the workspace</span>
                    <div className="flex-1" />
                    <Button variant="outline" size="sm" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("stage", () => rpc.call("workspace_stage", { ref: refObj, items: null, stage: true }))}>
                      Stage all
                    </Button>
                    <Button variant="ghost" size="sm" className="h-6 text-[11px]" disabled={busy !== null || (data?.staged.length ?? 0) === 0} onClick={() => act("stage", () => rpc.call("workspace_stage", { ref: refObj, items: null, stage: false }))}>
                      Unstage all
                    </Button>
                  </div>
                  {data?.applied.map((a) => {
                    const stage = a.stage ?? "missing";
                    return (
                      <div key={a.item} className="flex items-center gap-2">
                        <StageChip stage={stage} />
                        <span className="min-w-0 flex-1 truncate" title={a.files.join("\n")}>
                          {a.title}
                          <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">{a.files.map((f) => f.split("/").pop()).join(", ")}</span>
                        </span>
                        {a.sharesWith.length > 0 && stage !== "committed" && (
                          <span className="shrink-0 text-[10px] text-yellow-600 dark:text-yellow-400" title="Staging is per file, so these go together">
                            shares files with {a.sharesWith.length} other
                          </span>
                        )}
                        {stage === "unstaged" && (
                          <Button size="sm" variant="outline" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("stage", () => rpc.call("workspace_stage", { ref: refObj, items: [a.item], stage: true }))}>
                            Stage
                          </Button>
                        )}
                        {stage === "staged" && (
                          <Button size="sm" variant="ghost" className="h-6 text-[11px]" disabled={busy !== null} onClick={() => act("stage", () => rpc.call("workspace_stage", { ref: refObj, items: [a.item], stage: false }))}>
                            Unstage
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">1 · Changes</span>
                <div className="inline-flex overflow-hidden rounded-md border border-border">
                  {(
                    [
                      ["uncommitted", `Uncommitted (${files})`, files > 0],
                      ["unpushed", `Committed, not pushed (${ws.ahead})`, ws.ahead > 0],
                    ] as const
                  ).map(([id, label, enabled]) => (
                    <button
                      key={id}
                      type="button"
                      disabled={!enabled}
                      onClick={() => setView(id)}
                      className={cn(
                        "px-2 py-0.5 text-[11px]",
                        view === id ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-accent",
                        !enabled && "cursor-not-allowed opacity-40",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {notes.length > 0 && <span className="text-muted-foreground">validation notes shown inline</span>}
              </div>
              {shownPatch.trim() !== "" ? (
                <FixFiles patch={shownPatch} notes={notes} storageKey={`ghpr:${key}:workspace:${view}`} />
              ) : (
                <p className="text-muted-foreground">{view === "uncommitted" ? "No uncommitted changes." : "Nothing committed locally."}</p>
              )}
            </section>
          )}

          {/* 2. validate */}
          <section className="space-y-2">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{pending ? "2 · " : ""}Validate</div>
            <div className="grid gap-2 lg:grid-cols-2">
              <ValidationCard
                title="Re-review"
                blurb="Runs /code-review on the changes, checks each applied fix addresses its comment and doesn't break the rest of the PR."
                run={validation.review}
                fresh={fresh(validation.review)}
                busy={busy === "review"}
                onRun={() => validate("review")}
                onShowWorker={onOpenRun === undefined ? undefined : (t) => onOpenRun("w:review", t, "Re-review")}
              />
              <ValidationCard
                title="Build & tests"
                blurb="Works out the project's build, lint, and test commands and runs them in the workspace; anything it can't run is listed with the command."
                run={validation.tests}
                fresh={fresh(validation.tests)}
                busy={busy === "tests"}
                onRun={() => validate("tests")}
                onShowWorker={onOpenRun === undefined ? undefined : (t) => onOpenRun("w:tests", t, "Build & tests")}
              />
            </div>
            <div className="flex justify-end">
              <WorkerModelControl />
            </div>
          </section>

          {/* 3. commit */}
          {files > 0 && !ws.merging && (
            <section className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">3 · Commit</span>
                <span className="text-muted-foreground">
                  {(data?.staged.length ?? 0) === 0
                    ? "nothing staged yet — stage the fixes to include"
                    : `${data?.staged.length} staged file${data?.staged.length === 1 ? "" : "s"}: ${data?.staged.map((f) => f.split("/").pop()).join(", ")}`}
                </span>
                <div className="flex-1" />
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 text-[11px]"
                  disabled={busy !== null || (data?.staged.length ?? 0) === 0 || data?.commitMessage?.status === "running"}
                  onClick={() => act("draftmsg", () => rpc.call("commit_message_draft", refObj))}
                >
                  {data?.commitMessage?.status === "running" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Bot" className="size-3.5" />}
                  {data?.commitMessage?.status === "running" ? "Drafting…" : "Redraft"}
                </Button>
              </div>
              {data?.commitMessage?.status === "failed" && <p className="text-destructive">Drafting the message didn't finish — try again.</p>}
              <Textarea
                value={message}
                onChange={setMessage}
                placeholder={
                  data?.commitMessage?.status === "running"
                    ? "Writing the commit message from the staged diff…"
                    : "Stage changes and the commit message is written for you"
                }
                rows={3}
              />
              <p className="text-[10px] text-muted-foreground">Written automatically from the staged diff and the repo's commit style; rewritten when what's staged changes. Edit freely.</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null || message.trim() === "" || (data?.staged.length ?? 0) === 0}
                  onClick={() =>
                    act("commit", () =>
                      rpc.call("workspace_commit", { ref: refObj, message: message.trim() }).then((r) => {
                        setDone(r.detail);
                        setMessage("");
                        setView("unpushed");
                      }),
                    )
                  }
                >
                  {busy === "commit" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Check" className="size-3.5" />}
                  Commit staged changes
                </Button>
                <span className="text-muted-foreground">Commits in the PR workspace only — nothing leaves your machine until you push.</span>
              </div>
            </section>
          )}

          {/* 4. push */}
          {pending && (
            <section className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{files > 0 ? "4" : "3"} · Push</div>
              {ws.ahead === 0 ? (
                <p className="text-muted-foreground">Commit the changes first; then push them to {ws.headRefName} here.</p>
              ) : (
                <div className="space-y-1.5">
                  {pushWarnings.length > 0 && (
                    <p className="text-yellow-600 dark:text-yellow-400">Heads up: {pushWarnings.join(" · ")}.</p>
                  )}
                  {files > 0 && <p className="text-muted-foreground">Uncommitted changes stay behind — only the {ws.ahead} commit(s) get pushed.</p>}
                  <div className="flex flex-wrap items-center gap-2">
                    {confirm === "push" ? (
                      <>
                        <span>
                          Push {ws.ahead} commit{ws.ahead === 1 ? "" : "s"} to <span className="font-mono">{ws.headRefName}</span> on GitHub?
                        </span>
                        <Button
                          size="sm"
                          disabled={busy !== null || ws.behind}
                          onClick={() =>
                            act("push", () =>
                              rpc.call("workspace_push", refObj).then((r) => {
                                setDone(r.detail);
                                setConfirm(null);
                              }),
                            )
                          }
                        >
                          {busy === "push" ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="Send" className="size-3.5" />}
                          Yes, push
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" disabled={busy !== null || ws.behind || files > 0 && ws.ahead === 0} onClick={() => setConfirm("push")}>
                        <Icon name="Send" className="size-3.5" />
                        Push to {ws.headRefName}
                      </Button>
                    )}
                  </div>
                  <p className="text-muted-foreground">A normal (never forced) push. Your own checkout isn't touched — pull the branch there if you want it locally.</p>
                </div>
              )}
            </section>
          )}

          {pending && (
            <div className="flex items-center gap-2 border-t border-border pt-2">
              {confirm === "discard" ? (
                <>
                  <span className="text-destructive">Throw away all uncommitted changes and unpushed commits in the workspace?</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => act("discard", () => rpc.call("workspace_discard", refObj).then(() => setConfirm(null)))}
                  >
                    Yes, discard
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button variant="ghost" size="sm" className="text-muted-foreground" disabled={busy !== null} onClick={() => setConfirm("discard")}>
                  Discard workspace changes
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function IntegrationResult({ run, onShowWorker }: { run: Integration; onShowWorker?: (threadId: string) => void }) {
  const [showWorker, setShowWorker] = useState(false);
  const tone = { applied: "good", merged: "accent", partial: "warn", skipped: "bad" } as const;
  return (
    <div className="space-y-1.5 rounded-md border border-border bg-card p-2.5">
      <div className="flex items-center gap-2">
        {run.status === "running" ? (
          <Spinner label={`Applying ${run.items.length} fix${run.items.length === 1 ? "" : "es"} — merging overlaps and compile-checking…`} />
        ) : (
          <span className="text-xs font-medium">
            {run.status === "failed" ? "Applying fixes didn't finish" : "Accepted fixes applied"}
            <span className="ml-2 font-normal text-muted-foreground">
              {run.finishedAt !== null ? ago(run.finishedAt) : ""}
              {runModelLabel(run.model) !== null && ` · ${runModelLabel(run.model)}`}
            </span>
          </span>
        )}
      </div>
      {run.error !== null && <p className="text-destructive">{run.error}</p>}
      {run.results.length > 0 && (
        <ul className="space-y-0.5">
          {run.results.map((r) => (
            <li key={r.item} className="flex gap-2">
              <Chip tone={tone[r.status]}>{r.status}</Chip>
              <span className="min-w-0 flex-1">{r.note}</span>
            </li>
          ))}
        </ul>
      )}
      {run.summary !== "" && <Markdown content={run.summary} className="text-xs" />}
      {run.threadId !== null && (
        <button
          type="button"
          className="text-[10px] text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => (onShowWorker !== undefined && run.threadId !== null ? onShowWorker(run.threadId) : setShowWorker((v) => !v))}
        >
          {onShowWorker !== undefined ? "Open worker thread" : showWorker ? "Hide worker" : "Show worker"}
        </button>
      )}
      {showWorker && run.threadId !== null && (
        <div className="h-96 overflow-hidden rounded border border-border">
          <ThreadChat threadId={run.threadId} variant="compact" layout="contained" permissionPolicy="editable" className="h-full" />
        </div>
      )}
    </div>
  );
}

/**
 * Attach a change already in the PR workspace (imported from another checkout,
 * or edited by hand) to a comment as its fix, so the comment tracks it through
 * staged, committed and pushed like a proposed fix.
 */
function LinkWorkspaceChange({
  rpc,
  refObj,
  item,
  onChanged,
  onError,
}: {
  rpc: Rpc;
  refObj: PrRef;
  item: string;
  onChanged: (s: ItemState) => void;
  onError: (m: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const toggle = () => {
    if (!open) rpc.call("workspace_files", refObj).then(setFiles, (c) => onError(describe(c)));
    setOpen((v) => !v);
  };
  return (
    <div className="relative">
      <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={toggle}>
        <Icon name="Link" className="size-3.5" />
        Link a workspace change
      </Button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 w-[28rem] space-y-2 rounded-md border border-border bg-popover p-2 text-xs shadow-lg">
          <p className="text-muted-foreground">Pick the files in the PR workspace that hold this comment's change (compared to the PR branch on GitHub).</p>
          {files === null ? (
            <Spinner label="Reading the workspace…" />
          ) : files.length === 0 ? (
            <p>The workspace has no changes compared to the PR branch.</p>
          ) : (
            <ul className="max-h-60 space-y-0.5 overflow-y-auto">
              {files.map((f) => (
                <li key={f}>
                  <label className="flex items-center gap-2 font-mono">
                    <input
                      type="checkbox"
                      checked={picked.has(f)}
                      onChange={(e) => {
                        const next = new Set(picked);
                        if (e.target.checked) next.add(f);
                        else next.delete(f);
                        setPicked(next);
                      }}
                    />
                    <span className="truncate" title={f}>
                      {f}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              className="h-6 text-[11px]"
              disabled={busy || picked.size === 0}
              onClick={() => {
                setBusy(true);
                rpc
                  .call("fix_attach", { ref: refObj, item, paths: [...picked], summary: "" })
                  .then((st) => {
                    onChanged(st);
                    setOpen(false);
                  })
                  .catch((c) => onError(describe(c)))
                  .finally(() => setBusy(false));
              }}
            >
              Attach {picked.size > 0 ? `${picked.size} file${picked.size === 1 ? "" : "s"}` : ""}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

type FixStage = "unstaged" | "staged" | "committed" | "pushed" | "missing";
/** Where an applied fix's change is: in the workspace only (and how far), on the PR branch, or gone. */
function StageChip({ stage }: { stage: FixStage }) {
  const look = {
    unstaged: { tone: "warn", text: "◔ applied locally · not staged", title: "Changed in the PR workspace only — not committed or pushed" },
    staged: { tone: "accent", text: "◑ applied locally · staged", title: "Staged in the PR workspace — not committed or pushed" },
    committed: { tone: "accent", text: "◕ committed locally · not pushed", title: "Committed in the PR workspace — not on GitHub yet" },
    pushed: { tone: "good", text: "✓ pushed to the PR", title: "On the PR branch on GitHub" },
    missing: { tone: "warn", text: "⚠ not in the workspace", title: "Marked applied, but its change is no longer in the PR workspace and was never pushed" },
  } as const;
  return (
    <span title={look[stage].title}>
      <Chip tone={look[stage].tone}>{look[stage].text}</Chip>
    </span>
  );
}
function fixStage(fix: { pushedAt?: string | null; stage?: "unstaged" | "staged" | "committed" | null }): FixStage {
  return (fix.pushedAt ?? null) !== null ? "pushed" : (fix.stage ?? "missing");
}

function ValidationChip({ label, run, fresh }: { label: string; run: ValidationRun | null; fresh: boolean }) {
  if (run === null) return <Chip>{label}: not run</Chip>;
  if (run.status === "running") return <Chip tone="accent">{label}: running…</Chip>;
  if (run.status === "failed") return <Chip tone="bad">{label}: errored</Chip>;
  if (!fresh) return <Chip tone="warn">{label}: stale</Chip>;
  const tone = run.verdict === "pass" ? "good" : run.verdict === "fail" ? "bad" : "warn";
  return (
    <Chip tone={tone}>
      {label}: {run.verdict === "pass" ? "✓ pass" : run.verdict === "fail" ? "✕ fail" : "⚠ warn"}
    </Chip>
  );
}

function ValidationCard({
  title,
  blurb,
  run,
  fresh,
  busy,
  onRun,
  onShowWorker,
}: {
  title: string;
  blurb: string;
  run: ValidationRun | null;
  fresh: boolean;
  busy: boolean;
  onRun: () => void;
  /** Open the worker's thread in the discussion pane instead of inline. */
  onShowWorker?: (threadId: string) => void;
}) {
  const [showWorker, setShowWorker] = useState(false);
  const [openCheck, setOpenCheck] = useState<number | null>(null);
  const running = run?.status === "running";
  return (
    <div className="space-y-2 rounded-md border border-border bg-card p-2.5">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium">{title}</span>
        <ValidationChip label="result" run={run} fresh={fresh} />
        <div className="flex-1" />
        <Button size="sm" variant={run === null || !fresh ? "default" : "outline"} className="h-6 text-[11px]" disabled={busy || running} onClick={onRun}>
          {busy || running ? <Icon name="Loader" className="size-3.5 animate-spin" /> : <Icon name="RefreshCw" className="size-3.5" />}
          {running ? "Running…" : run === null ? "Run" : "Run again"}
        </Button>
      </div>
      {run === null && <p className="text-muted-foreground">{blurb}</p>}
      {run !== null && (
        <>
          <div className="text-[10px] text-muted-foreground">
            {running ? `started ${ago(run.startedAt)}` : run.finishedAt !== null ? `finished ${ago(run.finishedAt)}` : ""}
            {runModelLabel(run.model) !== null && ` · ${runModelLabel(run.model)}`}
            {!fresh && run.status === "done" && " · the code changed since — run again"}
          </div>
          {run.error !== null && <p className="text-destructive">{run.error}</p>}
          {run.summary !== "" && <Markdown content={run.summary} className="text-xs" />}
          {run.checks.length > 0 && (
            <div className="divide-y divide-border rounded border border-border">
              {run.checks.map((c, i) => (
                <div key={i}>
                  <button type="button" onClick={() => setOpenCheck(openCheck === i ? null : i)} className="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-accent">
                    <span className={cn("w-4 text-center", c.status === "pass" ? "text-green-600 dark:text-green-400" : c.status === "fail" ? "text-destructive" : "text-yellow-600 dark:text-yellow-400")}>
                      {c.status === "pass" ? "✓" : c.status === "fail" ? "✕" : "–"}
                    </span>
                    <span className="flex-1 truncate">{c.name}</span>
                    <span className="max-w-[45%] truncate font-mono text-[10px] text-muted-foreground">{c.command}</span>
                  </button>
                  {openCheck === i && (c.output !== "" || c.command !== "") && (
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap bg-muted/30 px-2 py-1.5 font-mono text-[10px]">
                      {c.command !== "" ? `$ ${c.command}\n` : ""}
                      {c.output}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
          {run.findings.length > 0 && (
            <ul className="space-y-1">
              {run.findings.map((f, i) => (
                <li key={i} className="flex gap-2">
                  <Chip tone={f.severity === "blocker" ? "bad" : f.severity === "issue" ? "warn" : "muted"}>{f.severity}</Chip>
                  <span className="min-w-0 flex-1">
                    <span className="font-mono text-muted-foreground">
                      {f.path.split("/").pop()}:{f.startLine}
                      {f.endLine !== f.startLine ? `–${f.endLine}` : ""}
                    </span>{" "}
                    {f.note}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {run.threadId !== null && (
            <button
              type="button"
              className="text-[10px] text-muted-foreground underline-offset-2 hover:underline"
              onClick={() => (onShowWorker !== undefined && run.threadId !== null ? onShowWorker(run.threadId) : setShowWorker((v) => !v))}
            >
              {onShowWorker !== undefined ? "Open worker thread" : showWorker ? "Hide worker" : "Show worker"}
            </button>
          )}
          {showWorker && run.threadId !== null && (
            <div className="h-96 overflow-hidden rounded border border-border">
              <ThreadChat threadId={run.threadId} variant="compact" layout="contained" permissionPolicy="editable" className="h-full" />
            </div>
          )}
        </>
      )}
    </div>
  );
}

function PrDetailPage({ refObj, onBack }: { refObj: PrRef; onBack: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [detail, setDetail] = useState<PrDetail | null>(() => detailMemo.get(prKey(refObj)) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useRemembered<Tab>(`ghpr:${prKey(refObj)}:tab`, "comments");
  const tabWasSaved = useRef(window.localStorage.getItem(`ghpr:${prKey(refObj)}:tab`) !== null);
  const [syncing, setSyncing] = useState(false);
  const [discuss, setDiscussState] = useState<{ item: string; threadId: string; label: string } | null>(null);
  const [savedDiscuss, setSavedDiscuss] = useRemembered<{ item: string; label: string } | null>(
    `ghpr:${prKey(refObj)}:discuss`,
    null,
  );
  const setDiscuss = useCallback(
    (d: { item: string; threadId: string; label: string } | null) => {
      setDiscussState(d);
      setSavedDiscuss(d === null ? null : { item: d.item, label: d.label });
    },
    [setSavedDiscuss],
  );
  const [discussBusy, setDiscussBusy] = useState<string | null>(null);
  type Run = { item: string; label: string; threadId: string; status: string };
  const [runs, setRuns] = useState<Run[]>([]);
  const loadRuns = useCallback(() => {
    rpc.call("workspace_runs", refObj).then(setRuns, () => undefined);
  }, [rpc, refObj.owner, refObj.repo, refObj.number]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => loadRuns(), [loadRuns]);
  useRealtime(CHANGED, (payload: unknown) => {
    if ((payload as { key?: string })?.key === prKey(refObj)) loadRuns();
  });
  /** Show a workspace worker's thread in the discussion pane. */
  const openRun = useCallback(
    (item: string, threadId: string, label: string) => setDiscuss({ item, threadId, label }),
    [setDiscuss],
  );
  const [selectedFinding, setSelectedFindingState] = useRemembered<string | null>(`ghpr:${prKey(refObj)}:finding`, null);
  const [selectedComment, setSelectedCommentState] = useRemembered<string | null>(`ghpr:${prKey(refObj)}:comment`, null);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem("ghpr:paneWidth"));
    return Number.isFinite(saved) && saved >= 320 ? saved : 480;
  });
  const key = prKey(refObj);

  const startPaneResize = useCallback(
    (e: ReactPointerEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = paneWidth;
      // Leave the PR view at least 280px; otherwise the pane can take the whole page.
      const maxW = Math.max(320, (splitRef.current?.clientWidth ?? window.innerWidth) - 280);
      const move = (ev: PointerEvent) => {
        setPaneWidth(Math.min(maxW, Math.max(320, startW + (startX - ev.clientX))));
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        setPaneWidth((w) => {
          window.localStorage.setItem("ghpr:paneWidth", String(w));
          return w;
        });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    },
    [paneWidth],
  );

  const openDiscuss = useCallback(
    (item: string, label: string) => {
      setDiscussBusy(item);
      rpc
        .call("discuss_open", { ref: refObj, item })
        .then(({ threadId }) => {
          setDiscuss({ item, threadId: threadId ?? "", label });
          if (item.startsWith("f:")) setSelectedFindingState(item.slice(2));
          else setSelectedCommentState(item);
        })
        .catch((cause) => setError(describe(cause)))
        .finally(() => setDiscussBusy(null));
    },
    [rpc, refObj.owner, refObj.repo, refObj.number], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Picking a finding in the main view swaps an open discussion pane to that finding's thread, if it has one.
  const selectFinding = useCallback(
    (id: string) => {
      setSelectedFindingState(id);
      const item = `f:${id}`;
      const threadId = detail?.items[item]?.discussThreadId ?? null;
      const f = detail?.review.findings.find((x) => x.id === id);
      if (discuss !== null && discuss.item !== item && threadId !== null && f !== undefined) {
        setDiscuss({ item, threadId, label: `${f.path}${f.line === null ? "" : `:${f.line}`}` });
      }
    },
    [detail, discuss, setDiscuss, setSelectedFindingState],
  );

  // Same for review comments on your PR.
  const selectComment = useCallback(
    (item: string) => {
      setSelectedCommentState(item);
      const threadId = detail?.items[item]?.discussThreadId ?? null;
      if (discuss !== null && discuss.item !== item && threadId !== null) {
        const t = detail?.threads.find((x) => x.id === item);
        const label = t !== undefined ? `${t.path}${t.line === null ? "" : `:${t.line}`}` : "PR comment";
        setDiscuss({ item, threadId, label });
      }
    },
    [detail, discuss, setDiscuss, setSelectedCommentState],
  );

  // Reopen the discussion that was open when you last left this PR.
  useEffect(() => {
    setDiscussState(null);
    try {
      const raw = window.localStorage.getItem(`ghpr:${key}:discuss`);
      const saved = raw === null ? null : (JSON.parse(raw) as { item: string; label: string });
      if (saved !== null && typeof saved.item === "string" && saved.item.startsWith("w:")) {
        rpc.call("workspace_runs", refObj).then(
          (list) => {
            const run = list.find((r) => r.item === saved.item);
            if (run !== undefined) setDiscussState({ item: run.item, threadId: run.threadId, label: run.label });
          },
          () => undefined,
        );
      } else if (saved !== null && typeof saved.item === "string") {
        const label = saved.label ?? saved.item;
        // Coming back to a PR reopens the pane without starting anything new.
        rpc.call("discuss_open", { ref: refObj, item: saved.item, create: false }).then(
          ({ threadId }) => setDiscussState({ item: saved.item, threadId: threadId ?? "", label }),
          () => undefined,
        );
      }
    } catch {
      /* ignore a malformed entry */
    }
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(() => {
    rpc
      .call("pr_get", refObj)
      .then((r) => {
        detailMemo.set(prKey(refObj), r.detail);
        setDetail(r.detail);
        setSyncing(r.syncing);
        setError(null);
      })
      .catch((cause) => setError(describe(cause)));
  }, [rpc, refObj.owner, refObj.repo, refObj.number]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setDetail(detailMemo.get(key) ?? null);
    load();
  }, [key, load]); // eslint-disable-line react-hooks/exhaustive-deps
  const sync = useCallback(() => {
    setSyncing(true);
    rpc.call("pr_refresh", refObj).catch((cause) => {
      setSyncing(false);
      setError(describe(cause));
    });
  }, [rpc, refObj.owner, refObj.repo, refObj.number]); // eslint-disable-line react-hooks/exhaustive-deps
  useRealtime(CHANGED, (payload: unknown) => {
    const p = payload as { key?: string; kind?: string; message?: string };
    if (p?.key !== key) return;
    if (p.kind === "error") {
      setSyncing(false);
      setError(p.message ?? "Background refresh failed.");
    } else {
      load();
    }
  });

  const onError = useCallback((message: string) => setError(message), []);
  const item = (id: string): ItemState => detail?.items[id] ?? emptyItem();

  // The PR's stack (if any), from the cached list: siblings sharing a branch chain.
  const [stack, setStack] = useState<PrSummary[] | null>(null);
  useEffect(() => {
    rpc
      .call("prs_list", { refresh: false })
      .then((r) => {
        const block = stackBlocks(r.prs).find((b) => b.some((p) => prKey(p) === key));
        setStack(block !== undefined && block.length > 1 ? block : null);
      })
      .catch(() => setStack(null));
  }, [rpc, key]);

  // PRs you were asked to review open on the Review tab.
  const tabSeeded = useRef(false);
  useEffect(() => {
    if (detail !== null && !tabSeeded.current) {
      tabSeeded.current = true;
      if (tabWasSaved.current) return;
      if (detail.summary.role === "reviewer") setTab("review");
    }
  }, [detail]);

  const commentList = useMemo(() => (detail === null ? [] : commentEntries(detail)), [detail]);

  /** Every discussable comment, for the pane's thread-switcher dropdown. */
  const discussTargets = useMemo(() => {
    const short = (s: string) => {
      const text = s.replace(/\s+/g, " ").trim();
      return text.length > 48 ? `${text.slice(0, 47)}…` : text;
    };
    const mark = (id: string) => (detail?.items[id]?.discussThreadId ? "● " : "");
    // Same numbering, order, and priority as the Comments tab's dropdown.
    const sortedComments = sortComments(commentList);
    const commentOption = (e: CommentEntry, n: number) => {
      const a = e.state.assessment;
      return `${mark(e.item)}#${n} ${a === null ? "" : `${a.priority.toUpperCase()} ${a.severity} · `}${commentWhere(e)}${e.resolved ? " (resolved)" : ""} — ${short(commentTitle(e))}`;
    };
    const fromThreads = sortedComments
      .map((e, i) => ({ e, n: i + 1 }))
      .filter(({ e }) => e.thread !== null)
      .map(({ e, n }) => ({
        item: e.item,
        label: `${e.path ?? ""}${e.line === null ? "" : `:${e.line}`}`,
        group: "thread" as const,
        option: commentOption(e, n),
      }));
    const fromComments = sortedComments
      .map((e, i) => ({ e, n: i + 1 }))
      .filter(({ e }) => e.thread === null)
      .map(({ e, n }) => ({
        item: e.item,
        label: `${e.author}'s comment`,
        group: "comment" as const,
        option: commentOption(e, n),
      }));
    // Same numbering and order as the Review tab's dropdown.
    const ordered = sortFindings(detail?.review.findings ?? []);
    const fromFindings = ordered
      .map((f, i) => ({ f, n: i + 1 }))
      .filter(({ f }) => f.status !== "dismissed")
      .map(({ f, n }) => ({
        item: `f:${f.id}`,
        label: `${f.path}${f.line === null ? "" : `:${f.line}`}`,
        group: "finding" as const,
        option: `${mark(`f:${f.id}`)}#${n} ${f.priority.toUpperCase()} ${f.severity}${verifyTag(f)} · ${f.path.split("/").pop()}${f.line === null ? "" : `:${f.line}`} — ${short(f.title)}`,
      }));
    return [...fromThreads, ...fromComments, ...fromFindings];
  }, [detail, commentList]);

  if (detail === null) {
    return (
      <div className="h-full min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border w-full max-w-[1800px] space-y-3 px-4 pb-6 pt-3 md:px-5 md:pt-4">
          <Button variant="ghost" size="sm" onClick={onBack}>
            <Icon name="ArrowLeft" className="size-3.5" /> All PRs
          </Button>
          {error === null ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              Loading {key}…
            </div>
          ) : (
            <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </div>
    );
  }

  const s = detail.summary;
  const canFix = detail.checkout !== null;
  const unresolvedCount = detail.threads.filter((t) => !t.isResolved).length;

  return (
    <div ref={splitRef} className="flex h-full min-h-0 flex-1">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="box-border w-full px-4 pb-6 pt-3 md:px-5 md:pt-4">
    <div className="mx-auto w-full max-w-[1800px] space-y-3">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <Icon name="ArrowLeft" className="size-3.5" /> All PRs
        </Button>
        <div className="flex-1" />
        <SyncBadge syncing={syncing} fetchedAt={detail?.fetchedAt ?? null} />
        <Button variant="ghost" size="sm" onClick={sync} disabled={syncing} aria-label="Refresh from GitHub">
          <Icon name="RefreshCw" className="size-3.5" />
        </Button>
        <UrlLink href={s.url} className="text-xs text-muted-foreground hover:text-foreground">
          <Icon name="ExternalLink" className="inline size-3.5" /> Open on GitHub
        </UrlLink>
      </div>
      <div>
        <h2 className="text-base font-semibold leading-snug">{s.title}</h2>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{key}</span>
          <span className="font-mono">
            {s.headRefName} → {s.baseRefName}
          </span>
          {s.isDraft && <Chip>draft</Chip>}
          <Chip tone={detail.state === "OPEN" ? "good" : "muted"}>{detail.state.toLowerCase()}</Chip>
          {decisionChip(s.reviewDecision)}
          {checksChip(s.checksState)}
          <span className="text-green-600 dark:text-green-400">+{s.additions}</span>
          <span className="text-destructive">−{s.deletions}</span>
        </div>
        {stack !== null && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <Icon name="Layers" className="size-3" />
            <span>Stack (review order):</span>
            {stack.map((p, i) => {
              const current = prKey(p) === key;
              return (
                <button
                  key={prKey(p)}
                  type="button"
                  title={p.title}
                  disabled={current}
                  onClick={() => navigate.toPluginPanel("prs", { subPath: `${p.owner}/${p.repo}/${p.number}` })}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono",
                    current
                      ? "border-primary/50 bg-primary/10 font-semibold text-primary"
                      : "border-border hover:border-primary/40 hover:text-foreground",
                  )}
                >
                  {i + 1}. #{p.number}
                  {current && " (this)"}
                </button>
              );
            })}
          </div>
        )}
        <RiskPanel rpc={rpc} refObj={refObj} title={detail.summary.title} mine={detail.summary.role === "author"} onError={setError} />
        {tab !== "workspace" && (
          <WorkspaceBar rpc={rpc} refObj={refObj} hasCheckout={detail.checkout !== null} onError={setError} compact onOpen={() => setTab("workspace")} />
        )}
      </div>
      {error !== null && (
        <p role="alert" className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-1 border-b border-border">
        {(
          [
            ["overview", "Overview", null],
            ["files", "Files", detail.files.length],
            ["comments", "Comments", unresolvedCount],
            ["review", "Review", detail.review.findings.filter((f) => f.status === "open").length || null],
            ["walkthrough", "Walkthrough", detail.walkthrough.steps.length || null],
            [
              "workspace",
              "Workspace",
              Object.values(detail.items).filter(
                (it) => it.fix !== null && (it.fix.pushedAt ?? null) === null && (it.fix.status === "applied" || (it.fix.status === "ready" && (it.fix.acceptedAt ?? null) !== null)),
              ).length || null,
            ],
          ] as Array<[Tab, string, number | null]>
        ).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={cn(
              "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-sm transition-colors",
              tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
            {count !== null && count > 0 && (
              <span className="rounded-full bg-muted px-1.5 text-[11px] text-muted-foreground">{count}</span>
            )}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="space-y-4">
          <div className="rounded-lg border border-border bg-card px-4 py-3">
            <div className="mb-1 text-xs text-muted-foreground">
              {detail.author} opened {ago(s.createdAt)}
            </div>
            <Markdown content={detail.body === "" ? "_No description._" : detail.body} className="text-sm" />
          </div>
          {detail.checks.length > 0 && (
            <div className="rounded-lg border border-border bg-card px-4 py-3">
              <div className="mb-2 text-xs font-medium">Checks</div>
              <ul className="space-y-1">
                {detail.checks.map((c, i) => (
                  <li key={i} className="flex items-center gap-2 text-xs">
                    <Icon
                      name={
                        c.status === "SUCCESS" ? "CircleCheck" : c.status === "PENDING" || c.status === "IN_PROGRESS" || c.status === "QUEUED" ? "Clock" : "CircleX"
                      }
                      className={cn(
                        "size-3.5",
                        c.status === "SUCCESS"
                          ? "text-green-600 dark:text-green-400"
                          : c.status === "PENDING" || c.status === "IN_PROGRESS" || c.status === "QUEUED"
                            ? "text-yellow-600 dark:text-yellow-400"
                            : "text-destructive",
                      )}
                    />
                    {c.url === null ? <span>{c.name}</span> : <UrlLink href={c.url}>{c.name}</UrlLink>}
                    <span className="text-muted-foreground">{c.status.toLowerCase()}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {detail.reviews.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-medium">Reviews</div>
              {detail.reviews.map((r, i) => (
                <div key={i} className="rounded-lg border border-border bg-card px-4 py-3">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-semibold">{r.author}</span>
                    <Chip tone={r.state === "APPROVED" ? "good" : r.state === "CHANGES_REQUESTED" ? "bad" : "muted"}>
                      {r.state.toLowerCase().replace("_", " ")}
                    </Chip>
                    {r.submittedAt !== null && <span className="text-muted-foreground">{ago(r.submittedAt)}</span>}
                  </div>
                  {r.body !== "" && <Markdown content={r.body} className="mt-1.5 text-sm" />}
                </div>
              ))}
            </div>
          )}
          <div className="space-y-2">
            <div className="text-xs font-medium">Conversation</div>
            {detail.issueComments.map((c) => (
              <IssueCommentCard
                key={c.id}
                rpc={rpc}
                refObj={refObj}
                comment={c}
                state={item(`ic:${c.id}`)}
                onChanged={load}
                onError={onError}
                onDiscuss={openDiscuss}
                discussBusy={discussBusy === `ic:${c.id}`}
                discussActive={discuss?.item === `ic:${c.id}`}
              />
            ))}
            <div className="rounded-lg border border-border bg-card px-3 py-3">
              <div className="mb-1.5 text-xs font-medium">Add a comment</div>
              <ItemWorkbench
                rpc={rpc}
                refObj={refObj}
                item="pr"
                state={item("pr")}
                replyTo={null}
                resolveId={null}
                canFix={false}
                onChanged={load}
                onError={onError}
              />
            </div>
          </div>
        </div>
      )}

      {tab === "files" && <FilesView files={detail.files} threads={detail.threads} storageKey={`ghpr:${key}`} />}

      {tab === "review" && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              {detail.review.round === 0
                ? "No review run yet. The worker reads the full diff and your checkout, then reports findings here for you to triage."
                : detail.review.status === "running"
                  ? `Round ${detail.review.round} running…`
                  : detail.review.status === "failed"
                    ? `Round ${detail.review.round} failed`
                    : `Round ${detail.review.round}: ${
                        (["critical", "high", "medium", "low"] as const)
                          .map((p) => [p, detail.review.findings.filter((f) => f.status === "open" && f.priority === p).length] as const)
                          .filter(([, n]) => n > 0)
                          .map(([p, n]) => `${n} ${p}`)
                          .join(" · ") || "0 open"
                      }, ${detail.review.findings.filter((f) => f.status === "posted").length} posted`}
              {runModelLabel(detail.review.model) !== null && (
                <span className="ml-2 font-mono text-[10px]">· {runModelLabel(detail.review.model)}</span>
              )}
            </p>
            <div className="flex-1" />
            <WorkerModelControl />
            <Button
              variant="outline"
              size="sm"
              disabled={detail.review.status === "running"}
              onClick={() => {
                rpc.call("review_start", { ref: refObj, guidance: "" }).then(load, (c) => onError(describe(c)));
              }}
            >
              {detail.review.status === "running" ? (
                <Icon name="Loader" className="size-3.5 animate-spin" />
              ) : (
                <Icon name="Bot" className="size-3.5" />
              )}
              {detail.review.round === 0 ? "Run review" : "Run another round"}
            </Button>
          </div>
          {detail.review.error !== null && (
            <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">{detail.review.error}</p>
          )}
          {detail.review.status === "done" && detail.review.findings.length === 0 && (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              No findings — the review came back clean.
            </div>
          )}
          {detail.review.findings.length > 0 && (
            <ReviewFixBar rpc={rpc} refObj={refObj} detail={detail} onChanged={load} onError={onError} onOpenWorkspace={() => setTab("workspace")} />
          )}
          {detail.review.findings.length > 0 && (
            <FindingPager
              rpc={rpc}
              refObj={refObj}
              findings={detail.review.findings}
              selectedId={selectedFinding}
              setSelectedId={selectFinding}
              render={(f) => (
                <FindingCard
                  key={f.id}
                  rpc={rpc}
                  refObj={refObj}
                  finding={f}
                  state={item(`f:${f.id}`)}
                  files={detail.files}
                  locating={detail.review.locating}
                  onLocate={() => {
                    rpc.call("finding_locate", refObj).then(load, (c) => onError(describe(c)));
                  }}
                  suggesting={detail.review.suggesting ?? false}
                  verifying={detail.review.verifying ?? false}
                  onVerify={(ids) => {
                    rpc.call("verify_start", { ref: refObj, ids: ids ?? null }).then(load, (c) => onError(describe(c)));
                  }}
                  branchOwner={detail.author}
                  mine={detail.summary.role === "author"}
                  onSuggest={(ids) => {
                    rpc.call("suggest_start", { ref: refObj, ids: ids ?? null }).then(load, (c) => onError(describe(c)));
                  }}
                  onChanged={load}
                  onError={onError}
                  onDiscuss={openDiscuss}
                  discussBusy={discussBusy === `f:${f.id}`}
                  discussActive={discuss?.item === `f:${f.id}`}
                />
              )}
            />
          )}
        </div>
      )}

      {tab === "workspace" && <WorkspaceBar rpc={rpc} refObj={refObj} hasCheckout={detail.checkout !== null} onError={setError} onOpenRun={openRun} />}

      {tab === "walkthrough" && (
        <WalkthroughView
          storageKey={`ghpr:${key}:walkthrough`}
          walkthrough={detail.walkthrough}
          onRun={() => {
            rpc.call("walkthrough_start", refObj).then(load, (c) => onError(describe(c)));
          }}
        />
      )}

      {tab === "comments" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5">
            <p className="text-xs text-muted-foreground">
              {unresolvedCount} unresolved thread{unresolvedCount === 1 ? "" : "s"}
              {detail.threads.length - unresolvedCount > 0 && ` · ${detail.threads.length - unresolvedCount} resolved`}
              {detail.analysis.status === "running"
                ? " · analyzing…"
                : detail.analysis.status === "failed"
                  ? " · analysis failed"
                  : detail.analysis.finishedAt !== null
                    ? ` · analyzed ${ago(detail.analysis.finishedAt)}`
                    : ""}
            </p>
            <div className="flex-1" />
            <WorkerModelControl />
            <Button
              className="shrink-0"
              variant="outline"
              size="sm"
              disabled={detail.analysis.status === "running"}
              onClick={() => {
                rpc.call("comments_analyze", refObj).then(load, (c) => onError(describe(c)));
              }}
            >
              <Icon
                name={detail.analysis.status === "running" ? "Loader" : "Bot"}
                className={cn("size-3.5", detail.analysis.status === "running" && "animate-spin")}
              />
              {detail.analysis.finishedAt === null ? "Analyze comments" : "Re-analyze"}
            </Button>
          </div>
          {detail.analysis.error !== null && (
            <p className="rounded-md border border-destructive/40 px-3 py-2 text-xs text-destructive">{detail.analysis.error}</p>
          )}
          {commentList.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              No review comments yet.
            </div>
          ) : (
            <CommentPager
              entries={commentList}
              selectedItem={selectedComment}
              setSelectedItem={selectComment}
              render={(e) => (
                <CommentCard
                  key={e.item}
                  rpc={rpc}
                  refObj={refObj}
                  entry={e}
                  files={detail.files}
                  canFix={canFix}
                  analyzing={detail.analysis.status === "running"}
                  onAnalyze={() => {
                    rpc.call("comments_analyze", refObj).then(load, (c) => onError(describe(c)));
                  }}
                  onChanged={load}
                  onError={onError}
                  onDiscuss={openDiscuss}
                  discussBusy={discussBusy === e.item}
                  discussActive={discuss?.item === e.item}
                />
              )}
            />
          )}
        </div>
      )}
    </div>
        </div>
      </div>
      {discuss !== null && (
        <div
          role="separator"
          aria-orientation="vertical"
          className="w-1 shrink-0 cursor-col-resize bg-border transition-colors hover:bg-primary/50"
          onPointerDown={startPaneResize}
        />
      )}
      {discuss !== null && (
        <div style={{ width: paneWidth, maxWidth: "calc(100% - 280px)" }} className="flex shrink-0 flex-col bg-background">
          <div className="space-y-1 border-b border-border px-3 py-2">
            <div className="flex items-center gap-2">
              <Icon name="MessagesSquare" className="size-4 shrink-0 text-muted-foreground" />
              <select
                value={discuss.item}
                onChange={(e) => {
                  const run = runs.find((r) => r.item === e.target.value);
                  if (run !== undefined) {
                    if (run.item !== discuss.item || run.threadId !== discuss.threadId) openRun(run.item, run.threadId, run.label);
                    return;
                  }
                  const picked = discussTargets.find((t) => t.item === e.target.value);
                  if (picked === undefined || picked.item === discuss.item) return;
                  // Browsing only switches to an existing discussion; starting one is an explicit click.
                  const existing = detail?.items[picked.item]?.discussThreadId ?? null;
                  setDiscuss({ item: picked.item, threadId: existing ?? "", label: picked.label });
                  if (picked.item.startsWith("f:")) setSelectedFindingState(picked.item.slice(2));
                  else setSelectedCommentState(picked.item);
                }}
                aria-label="Switch comment thread"
                className="h-7 min-w-0 flex-1 truncate rounded-md border border-border bg-background px-2 font-mono text-xs outline-none focus:border-primary/50"
              >
                {discussTargets.every((t) => t.item !== discuss.item) && runs.every((r) => r.item !== discuss.item) && (
                  <option value={discuss.item}>{discuss.label}</option>
                )}
                <optgroup label="Review threads">
                  {discussTargets
                    .filter((t) => t.group === "thread")
                    .map((t) => (
                      <option key={t.item} value={t.item}>
                        {t.option}
                      </option>
                    ))}
                </optgroup>
                <optgroup label="Conversation">
                  {discussTargets
                    .filter((t) => t.group === "comment")
                    .map((t) => (
                      <option key={t.item} value={t.item}>
                        {t.option}
                      </option>
                    ))}
                </optgroup>
                {runs.length > 0 && (
                  <optgroup label="Workspace runs">
                    {runs.map((r) => (
                      <option key={r.item} value={r.item}>
                        {r.status === "running" || r.status === "resolving" ? "● " : ""}
                        {r.label} — {r.status}
                      </option>
                    ))}
                  </optgroup>
                )}
                {discussTargets.some((t) => t.group === "finding") && (
                  <optgroup label="Review findings">
                    {discussTargets
                      .filter((t) => t.group === "finding")
                      .map((t) => (
                        <option key={t.item} value={t.item}>
                          {t.option}
                        </option>
                      ))}
                  </optgroup>
                )}
              </select>
              <Button variant="ghost" size="sm" className="h-6 px-1.5" onClick={() => setDiscuss(null)} aria-label="Close discussion">
                <Icon name="X" className="size-3.5" />
              </Button>
            </div>
            <div className="truncate text-[10px] text-muted-foreground">
              {discussBusy !== null
                ? "Opening discussion…"
                : discuss.item.startsWith("w:")
                  ? "The worker doing this run in the PR workspace — follow along, or message it to steer. Results land in the Workspace tab."
                  : "Ask for a reply draft or a code change — results land on the comment card."}
            </div>
          </div>
          {discuss.threadId === "" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <p className="text-sm text-muted-foreground">No discussion for this one yet.</p>
              <Button disabled={discussBusy !== null} onClick={() => openDiscuss(discuss.item, discuss.label)}>
                {discussBusy !== null ? <Icon name="Loader" className="size-4 animate-spin" /> : <Icon name="MessagesSquare" className="size-4" />}
                Start discussion
              </Button>
              <p className="text-[11px] text-muted-foreground">Starts a Claude thread that explains it and stays open for follow-ups.</p>
            </div>
          ) : (
            <ThreadChat
              threadId={discuss.threadId}
              variant="compact"
              layout="contained"
              permissionPolicy="editable"
              className="min-h-0 flex-1"
            />
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------- worker model

function runModelLabel(m: RunModel | null): string | null {
  return m === null ? null : `${m.model} · ${m.reasoningLevel}`;
}

/** Picker for the model review/walkthrough/draft workers spawn with (shared across PRs). */
function WorkerModelControl() {
  const rpc = useRpc<typeof rpcContract>();
  const [selection, setSelection] = useState<WorkerModel | null>(null);
  const [fallback, setFallback] = useState<WorkerModel | null>(null);
  const load = useCallback(() => {
    rpc.call("model_get", null).then(
      (r) => {
        setSelection(r.selection);
        setFallback(r.fallback);
      },
      () => undefined,
    );
  }, [rpc]);
  useEffect(() => load(), [load]);
  useRealtime(CHANGED, (payload: unknown) => {
    if ((payload as { kind?: string })?.kind === "model") load();
  });
  const value = selection ?? fallback;
  if (value === null) return null;
  return (
    <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <span>Runs on</span>
      <ProviderModelPicker
        value={value as ComponentProps<typeof ProviderModelPicker>["value"]}
        align="end"
        onChange={(next) => {
          setSelection(next as WorkerModel);
          rpc.call("model_set", { selection: next as WorkerModel }).catch(() => undefined);
        }}
      />
      {selection !== null && (
        <button
          type="button"
          className="underline-offset-2 hover:text-foreground hover:underline"
          onClick={() => {
            setSelection(null);
            rpc.call("model_set", { selection: null }).catch(() => undefined);
          }}
        >
          use default
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------- comments on your PR

/** One review comment others left: an inline review thread, or a top-level PR comment. */
interface CommentEntry {
  item: string;
  thread: ReviewThread | null;
  comment: IssueComment | null;
  state: ItemState;
  resolved: boolean;
  author: string;
  firstBody: string;
  path: string | null;
  line: number | null;
}

function commentEntries(detail: PrDetail): CommentEntry[] {
  const item = (id: string) => detail.items[id] ?? emptyItem();
  const out: CommentEntry[] = detail.threads.map((t) => ({
    item: t.id,
    thread: t,
    comment: null,
    state: item(t.id),
    resolved: t.isResolved,
    author: t.comments[0]?.author ?? "?",
    firstBody: t.comments[0]?.body ?? "",
    path: t.path,
    line: t.line,
  }));
  for (const c of detail.issueComments) {
    if (c.author === detail.author) continue;
    out.push({
      item: `ic:${c.id}`,
      thread: null,
      comment: c,
      state: item(`ic:${c.id}`),
      resolved: false,
      author: c.author,
      firstBody: c.body,
      path: null,
      line: null,
    });
  }
  return out;
}

/** Open first; analyzed ones by priority (critical → low), then not-yet-analyzed; then by file. */
function sortComments(entries: CommentEntry[]): CommentEntry[] {
  const rank = (e: CommentEntry) => (e.state.assessment === null ? 4 : PRIORITY_RANK[e.state.assessment.priority]);
  return entries
    .slice()
    .sort(
      (a, b) =>
        Number(a.resolved) - Number(b.resolved) ||
        rank(a) - rank(b) ||
        (a.path ?? "~").localeCompare(b.path ?? "~") ||
        (a.line ?? 0) - (b.line ?? 0),
    );
}

type CommentGroup = "todo" | "proposed" | "local" | "pushed" | "answered" | "skipped";
const COMMENT_GROUPS: Array<[CommentGroup, string]> = [
  ["todo", "Not addressed"],
  ["proposed", "Fix proposed — not applied"],
  ["local", "Applied locally — not pushed"],
  ["pushed", "Fixed & pushed"],
  ["answered", "Answered, no code change"],
  ["skipped", "Won't fix"],
];
/**
 * Where a comment on your PR stands. Grouped by where its code change is —
 * none, proposed, applied in the PR workspace but not pushed, or pushed to the
 * PR branch — because a reply alone doesn't put a fix on the PR. A reply is
 * shown alongside; replying to a comment whose fix isn't pushed is flagged.
 */
function commentStatus(e: CommentEntry): { group: CommentGroup; glyph: string; text: string; tone: "muted" | "good" | "warn" | "accent" } {
  const st = e.state;
  const fix = st.fix;
  const replied = st.postedAt !== null && st.postedAt !== undefined;
  const and = replied ? " · replied" : "";
  if (st.triage === "wont-fix") return { group: "skipped", glyph: "⊘", text: `won't fix${and}`, tone: "muted" };
  if (fix !== null && (fix.pushedAt ?? null) !== null) return { group: "pushed", glyph: "✓", text: `pushed to the PR${and}`, tone: "good" };
  if (fix !== null && fix.status === "applied") {
    const stage = fix.stage ?? null;
    // A reply before the push tells the reviewer it's fixed when the PR doesn't have it yet.
    const tone = replied ? "warn" : "accent";
    const warn = replied ? " · replied before pushing" : "";
    if (stage === "committed") return { group: "local", glyph: "◕", text: `committed locally — not pushed${warn}`, tone };
    if (stage === "staged") return { group: "local", glyph: "◑", text: `applied locally, staged — not committed or pushed${warn}`, tone };
    if (stage === "unstaged") return { group: "local", glyph: "◔", text: `applied locally — not staged, committed or pushed${warn}`, tone: "warn" };
    return { group: "todo", glyph: "⚠", text: `applied fix is no longer in the PR workspace${and}`, tone: "warn" };
  }
  if (fix !== null && fix.status === "ready" && (fix.acceptedAt ?? null) !== null) return { group: "proposed", glyph: "◐", text: `fix accepted — not applied yet${and}`, tone: "accent" };
  if (fix !== null && fix.status === "ready" && (fix.conflict ?? null) !== null) return { group: "proposed", glyph: "⚠", text: `fix conflicts with the workspace — rebuild${and}`, tone: "warn" };
  if (fix !== null && fix.status === "ready") return { group: "proposed", glyph: "◐", text: `fix proposed — review & accept${and}`, tone: "accent" };
  if (fix !== null && fix.status === "pending") return { group: "proposed", glyph: "◐", text: `fix being generated${and}`, tone: "accent" };
  if (st.triage === "done") return { group: "answered", glyph: "✓", text: `marked done — no fix applied here${and}`, tone: "good" };
  if (e.resolved) return { group: "answered", glyph: "✓", text: `resolved on GitHub${and}`, tone: "good" };
  if (replied) {
    // Only a push-back (the reviewer is wrong) needs no code. A comment worded
    // as a question is often a suggestion, so it counts as not addressed until
    // a fix is applied or pushed, or you mark it done.
    const noCodeNeeded = st.assessment?.verdict === "disagree";
    return noCodeNeeded
      ? { group: "answered", glyph: "↩", text: "replied — no code change needed", tone: "good" }
      : { group: "todo", glyph: "⚠", text: "replied, but no fix applied or pushed — mark done if fixed elsewhere", tone: "warn" };
  }
  if (fix !== null && fix.status === "failed") return { group: "todo", glyph: "✕", text: "fix failed — not addressed", tone: "warn" };
  if (st.draft !== null && st.draft.trim() !== "") return { group: "todo", glyph: "○", text: "reply drafted — not addressed", tone: "accent" };
  if (st.triage === "address") return { group: "todo", glyph: "●", text: "to address", tone: "warn" };
  return { group: "todo", glyph: "○", text: "new", tone: "muted" };
}

function commentTitle(e: CommentEntry): string {
  if (e.state.assessment !== null) return e.state.assessment.title;
  const text = e.firstBody.replace(/\s+/g, " ").trim();
  return text.length > 90 ? `${text.slice(0, 89)}…` : text || "(no text)";
}

function commentWhere(e: CommentEntry): string {
  return e.path === null ? "PR comment" : `${e.path.split("/").pop()}${e.line === null ? "" : `:${e.line}`}`;
}

const VERDICT_LABEL: Record<Assessment["verdict"], { text: string; tone: "good" | "warn" | "muted" }> = {
  agree: { text: "reviewer is right", tone: "good" },
  partly: { text: "partly right", tone: "warn" },
  disagree: { text: "can push back", tone: "muted" },
};

function CommentPager({
  entries,
  selectedItem,
  setSelectedItem,
  render,
}: {
  entries: CommentEntry[];
  selectedItem: string | null;
  setSelectedItem: (item: string) => void;
  render: (e: CommentEntry, n: number) => ReactNode;
}) {
  const sorted = useMemo(() => sortComments(entries), [entries]);
  const selected = sorted.find((e) => e.item === selectedItem) ?? sorted[0];
  const index = sorted.findIndex((e) => e.item === selected?.item);
  if (selected === undefined) return null;
  const label = (e: CommentEntry, n: number) => {
    const st = commentStatus(e);
    return `#${n} [${st.text}] ${e.state.assessment === null ? "" : `${e.state.assessment.priority.toUpperCase()} · `}${commentTitle(e)} — ${commentWhere(e)} (${e.author})`;
  };
  const groups: Array<[string, CommentEntry[]]> = COMMENT_GROUPS.map(([g, name]) => [name, sorted.filter((e) => commentStatus(e).group === g)]);
  const counts = COMMENT_GROUPS.map(([g, name]) => [name, sorted.filter((e) => commentStatus(e).group === g).length] as const).filter(([, n]) => n > 0);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <select
          value={selected.item}
          onChange={(e) => setSelectedItem(e.target.value)}
          aria-label="Select a comment"
          className="h-8 min-w-0 flex-1 truncate rounded-md border border-border bg-background px-2 text-sm outline-none focus:border-primary/50"
        >
          {groups
            .filter(([, list]) => list.length > 0)
            .map(([name, list]) => (
              <optgroup key={name} label={`${name} (${list.length})`}>
                {list.map((e) => (
                  <option key={e.item} value={e.item}>
                    {label(e, sorted.indexOf(e) + 1)}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
        <Button variant="outline" size="sm" disabled={index <= 0} onClick={() => setSelectedItem(sorted[index - 1].item)} aria-label="Previous comment">
          <Icon name="ChevronLeft" className="size-3.5" />
        </Button>
        <span className="text-xs text-muted-foreground">
          {index + 1}/{sorted.length}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={index >= sorted.length - 1}
          onClick={() => setSelectedItem(sorted[index + 1].item)}
          aria-label="Next comment"
        >
          <Icon name="ChevronRight" className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
        {counts.map(([name, n]) => (
          <span key={name}>
            {name}: <span className="font-medium text-foreground">{n}</span>
          </span>
        ))}
      </div>
      {render(selected, index + 1)}
    </div>
  );
}

/** A review comment on your PR, laid out like a review finding. */
function CommentCard({
  rpc,
  refObj,
  entry,
  files,
  canFix,
  analyzing,
  onAnalyze,
  onChanged,
  onError,
  onDiscuss,
  discussBusy,
  discussActive,
}: {
  rpc: Rpc;
  refObj: PrRef;
  entry: CommentEntry;
  files: PrFile[];
  canFix: boolean;
  analyzing: boolean;
  onAnalyze: () => void;
  onChanged: () => void;
  onError: (message: string) => void;
  onDiscuss: (item: string, label: string) => void;
  discussBusy: boolean;
  discussActive: boolean;
}) {
  const [reactBusy, setReactBusy] = useState(false);
  const fix = entry.state.fix;
  const [cardTab, setCardTab] = useRemembered<"context" | "fix">(`ghpr:${prKey(refObj)}:cardtab:${entry.item}`, "context");
  const tab = cardTab === "fix" && fix !== null ? "fix" : "context";
  const a = entry.state.assessment;
  const t = entry.thread;
  const comments = t !== null ? t.comments : entry.comment !== null ? [entry.comment] : [];
  const refs: FindingRef[] =
    a !== null && a.refs.length > 0
      ? a.refs
      : entry.path !== null
        ? [{ path: entry.path, startLine: entry.line ?? 1, endLine: entry.line ?? 1, note: commentTitle(entry) }]
        : [];
  const react = (commentId: number) => (content: Reaction, on: boolean) => {
    setReactBusy(true);
    rpc
      .call("react", { ref: refObj, commentId, kind: t !== null ? "review" : "issue", content, on })
      .then(onChanged)
      .catch((cause) => onError(describe(cause)))
      .finally(() => setReactBusy(false));
  };
  const first = comments[0];
  return (
    <div className={cn("rounded-lg border border-border bg-card", entry.resolved && "opacity-70")}>
      <div className="flex w-full flex-wrap items-center gap-2 px-3 py-2">
        {a !== null && <PriorityChip priority={a.priority} />}
        {a !== null && <Chip tone={SEVERITY_TONE[a.severity] ?? "muted"}>{a.severity}</Chip>}
        {a !== null && <Chip tone={VERDICT_LABEL[a.verdict].tone}>{VERDICT_LABEL[a.verdict].text}</Chip>}
        <span className="min-w-0 flex-1 truncate text-xs">
          <span className="font-medium">{commentTitle(entry)}</span>
          <span className="ml-2 font-mono text-muted-foreground">
            {entry.path === null ? "PR comment" : `${entry.path}${entry.line === null ? "" : `:${entry.line}`}`}
          </span>
        </span>
        {t?.isOutdated === true && <Chip tone="warn">outdated</Chip>}
        {(() => {
          const st = commentStatus(entry);
          return (
            <Chip tone={st.tone}>
              {st.glyph} {st.text}
            </Chip>
          );
        })()}
        {entry.resolved && commentStatus(entry).text !== "resolved" && <Chip tone="good">resolved</Chip>}
      </div>
      <div className="space-y-2 border-t border-border px-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TriageControl
            value={entry.state.triage}
            onChange={(v) => {
              rpc.call("triage_set", { ref: refObj, item: entry.item, triage: v }).then(onChanged, (c) => onError(describe(c)));
            }}
          />
          <div className="flex items-center gap-2">
            {first !== undefined && (
              <UrlLink href={first.url} className="text-xs text-muted-foreground hover:text-foreground">
                <Icon name="ExternalLink" className="inline size-3" /> GitHub
              </UrlLink>
            )}
            {t !== null && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 text-xs text-muted-foreground"
                onClick={() => {
                  rpc.call("thread_resolve", { ref: refObj, threadId: t.id, resolved: !t.isResolved }).then(onChanged, (c) => onError(describe(c)));
                }}
              >
                {t.isResolved ? "Unresolve" : "Resolve"}
              </Button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 border-b border-border">
          {(
            [
              ["context", "Context", true],
              ["fix", "Proposed fix", fix !== null],
            ] as Array<["context" | "fix", string, boolean]>
          ).map(([id, label, enabled]) => (
            <button
              key={id}
              type="button"
              disabled={!enabled}
              title={enabled ? undefined : canFix && t !== null ? "No fix yet — use Propose fix below" : "No proposed fix for this comment"}
              onClick={() => setCardTab(id)}
              className={cn(
                "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-xs transition-colors",
                tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground",
                enabled ? "hover:text-foreground" : "cursor-not-allowed opacity-40",
              )}
            >
              <Icon name={id === "context" ? "FileText" : "Code"} className="size-3.5" />
              {label}
              {id === "fix" && fix?.status === "pending" && <Icon name="Loader" className="size-3 animate-spin" />}
              {id === "fix" && fix?.status === "ready" && <span className="size-1.5 rounded-full bg-primary" />}
              {id === "fix" && fix?.status === "applied" && <Icon name="Check" className="size-3 text-green-600 dark:text-green-400" />}
              {id === "fix" && fix?.status === "failed" && <span className="size-1.5 rounded-full bg-destructive" />}
            </button>
          ))}
        </div>
        {tab === "fix" && fix !== null && (
          <FixPanel
            rpc={rpc}
            refObj={refObj}
            item={entry.item}
            fix={fix}
            onChanged={onChanged}
            onError={onError}
            onDiscuss={() => onDiscuss(entry.item, entry.path === null ? `${entry.author}'s comment` : commentWhere(entry))}
          />
        )}
        {tab === "context" && (
          <div className="space-y-2">
        {a !== null ? (
          <Markdown content={a.explanation} className="text-sm" />
        ) : (
          <p className="text-xs text-muted-foreground">
            Not analyzed yet — {analyzing ? "analysis is running…" : "Analyze comments ranks it and explains what's being asked."}
          </p>
        )}
        {refs.length > 0 && (
          <FindingContext
            rpc={rpc}
            refObj={refObj}
            id={entry.item}
            refs={refs}
            files={files}
            missing={
              a === null
                ? {
                    hint: "Only the commented line is known until the comments are analyzed.",
                    busy: analyzing,
                    busyLabel: "Analyzing comments…",
                    actionLabel: "Analyze comments",
                    onAction: onAnalyze,
                  }
                : null
            }
          />
        )}
        <div className="space-y-3 rounded-md border border-border bg-background/50 p-3">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t !== null ? `Thread (${comments.length})` : "Comment"}
          </div>
          {comments.map((c) => (
            <CommentBody key={c.id} author={c.author} createdAt={c.createdAt} body={c.body}>
              <ReactionBar groups={c.reactions} busy={reactBusy} onToggle={react(c.id)} />
            </CommentBody>
          ))}
        </div>
          </div>
        )}
        <div className="border-t border-border pt-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Your reply</div>
        <ItemWorkbench
          hideFix
          onFixStarted={() => setCardTab("fix")}
          rpc={rpc}
          refObj={refObj}
          item={entry.item}
          state={entry.state}
          replyTo={t !== null ? (first?.id ?? null) : null}
          resolveId={t !== null && !t.isResolved ? t.id : null}
          canFix={canFix && t !== null}
          onChanged={onChanged}
          onError={onError}
          onDiscuss={() => onDiscuss(entry.item, entry.path === null ? `${entry.author}'s comment` : commentWhere(entry))}
          discussButton={{ busy: discussBusy, active: discussActive, started: entry.state.discussThreadId !== null }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------- walkthrough

// ---- mermaid diagrams (walkthrough steps) ----

let mermaidMode: "dark" | "light" | null = null;
let mermaidSeq = 0;
const mermaidSvgCache = new Map<string, string>();

function MermaidDiagram({ source }: { source: string }) {
  const dark = useCodeTheme().mode === "dark";
  const cacheKey = `${dark ? "d" : "l"}:${source}`;
  const [svg, setSvg] = useState<string | null>(() => mermaidSvgCache.get(cacheKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  useEffect(() => {
    const hit = mermaidSvgCache.get(cacheKey);
    if (hit !== undefined) {
      setSvg(hit);
      setError(null);
      return;
    }
    let cancelled = false;
    const mode = dark ? "dark" : "light";
    if (mermaidMode !== mode) {
      mermaidMode = mode;
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: dark ? "dark" : "default",
        themeVariables: { background: "transparent", fontSize: "14px" },
        fontFamily: getComputedStyle(document.body).fontFamily || "ui-sans-serif, system-ui, sans-serif",
        htmlLabels: false,
        markdownAutoWrap: false,
        flowchart: { htmlLabels: false, wrappingWidth: 400 },
      });
    }
    const id = `ghpr-mmd-${++mermaidSeq}`;
    mermaid
      .render(id, source)
      .then(
        (r) => {
          mermaidSvgCache.set(cacheKey, r.svg);
          if (!cancelled) {
            setSvg(r.svg);
            setError(null);
          }
        },
        (cause) => {
          if (!cancelled) setError(describe(cause));
        },
      )
      .finally(() => document.getElementById(`d${id}`)?.remove());
    return () => {
      cancelled = true;
    };
  }, [cacheKey, dark, source]);
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-2 py-1">
        <Icon name="Workflow" className="size-3.5 text-muted-foreground" />
        <span className="flex-1 text-[11px] text-muted-foreground">Diagram</span>
        <Button variant="ghost" size="sm" className="h-5 px-1.5 text-[10px]" onClick={() => setShowSource((v) => !v)}>
          {showSource ? "Hide source" : "Source"}
        </Button>
      </div>
      {error !== null ? (
        <div className="space-y-1 p-2">
          <p className="text-[11px] text-destructive">Diagram didn't render: {error}</p>
          <pre className="overflow-x-auto whitespace-pre font-mono text-[11px]">{source}</pre>
        </div>
      ) : svg === null ? (
        <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
          <Icon name="Loader" className="size-3.5 animate-spin" />
          Drawing diagram…
        </div>
      ) : (
        <DiagramViewport svg={svg} />
      )}
      {svg !== null && error === null && /classDef\s+(focus|added)\b/.test(source) && (
        <div className="flex flex-wrap items-center gap-3 border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground">
          {/classDef\s+focus\b/.test(source) && (
            <span className="inline-flex items-center gap-1">
              <span className="size-2.5 rounded-sm bg-[#f59e0b]" /> new on this slide
            </span>
          )}
          {/classDef\s+added\b/.test(source) && (
            <span className="inline-flex items-center gap-1">
              <span className="size-2.5 rounded-sm bg-[#16a34a]" /> added by this PR
            </span>
          )}
        </div>
      )}
      {showSource && error === null && (
        <pre className="overflow-x-auto whitespace-pre border-t border-border bg-muted/20 p-2 font-mono text-[11px]">{source}</pre>
      )}
    </div>
  );
}

/** Natural size of a mermaid SVG from its viewBox. */
function svgSize(svg: string): { w: number; h: number } {
  const m = /viewBox="[-\d.]+[ ,]+[-\d.]+[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(svg);
  const w = m === null ? 800 : Number(m[1]);
  const h = m === null ? 400 : Number(m[2]);
  return { w: w > 0 ? w : 800, h: h > 0 ? h : 400 };
}

/**
 * Pan/zoom viewport for a diagram. Starts fitted to the available width (never
 * shrinking text below ~70% so wide diagrams stay legible; pan to see the rest).
 * Drag to pan, ⌘/Ctrl+scroll or pinch to zoom, Expand for a full-screen view.
 */
function DiagramViewport({ svg, fill = false }: { svg: string; fill?: boolean }) {
  const { w, h } = useMemo(() => svgSize(svg), [svg]);
  const box = useRef<HTMLDivElement | null>(null);
  const [boxW, setBoxW] = useState(0);
  const [boxH, setBoxH] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null); // null = fit
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    const ro = new ResizeObserver(() => {
      setBoxW(el.clientWidth);
      setBoxH(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const maxH = fill ? boxH || window.innerHeight * 0.8 : window.innerHeight * 0.75;
  const fit = boxW === 0 ? 1 : Math.max(0.7, Math.min(1.6, (boxW - 24) / w, fill ? (maxH - 24) / h : Infinity));
  const scale = zoom ?? fit;
  const viewH = fill ? undefined : Math.max(160, Math.min(maxH, h * fit + 24));
  const setScale = (next: number, cx?: number, cy?: number) => {
    const clamped = Math.max(0.2, Math.min(6, next));
    // keep the point under the cursor (or the center) still
    const ox = cx ?? boxW / 2;
    const oy = cy ?? (viewH ?? boxH) / 2;
    setPan((p) => ({ x: ox - ((ox - p.x) * clamped) / scale, y: oy - ((oy - p.y) * clamped) / scale }));
    setZoom(clamped);
  };
  const reset = () => {
    setZoom(null);
    setPan({ x: 0, y: 0 });
  };
  // Center when fitted and smaller than the box.
  const contentW = w * scale;
  const offsetX = zoom === null ? Math.max(12, (boxW - contentW) / 2) : pan.x;
  const offsetY = zoom === null ? 12 : pan.y;
  const onWheel = (e: WheelEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (zoom === null) setPan({ x: offsetX, y: offsetY });
    setScale(scale * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
  };
  // React's wheel listener is passive, so preventDefault (stopping app zoom) needs a native one.
  const wheelRef = useRef(onWheel);
  wheelRef.current = onWheel;
  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    const handler = (e: WheelEvent) => wheelRef.current(e);
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, []);
  const controls = (
    <div className="absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-md border border-border bg-card/95 p-0.5 shadow-sm">
      <Button variant="ghost" size="sm" className="h-6 px-1.5" aria-label="Zoom out" onClick={() => { if (zoom === null) setPan({ x: offsetX, y: offsetY }); setScale(scale / 1.25); }}>
        −
      </Button>
      <span className="w-10 text-center text-[10px] tabular-nums text-muted-foreground">{Math.round(scale * 100)}%</span>
      <Button variant="ghost" size="sm" className="h-6 px-1.5" aria-label="Zoom in" onClick={() => { if (zoom === null) setPan({ x: offsetX, y: offsetY }); setScale(scale * 1.25); }}>
        +
      </Button>
      <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[10px]" onClick={reset}>
        Fit
      </Button>
      {!fill && (
        <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[10px]" onClick={() => setExpanded(true)}>
          <Icon name="ExternalLink" className="size-3" /> Expand
        </Button>
      )}
    </div>
  );
  return (
    <>
      <div
        ref={box}
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest("button") !== null) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, px: offsetX, py: offsetY };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d === null) return;
          if (zoom === null) setZoom(scale);
          setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y });
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onDoubleClick={reset}
        style={{ height: viewH }}
        className={cn("relative cursor-grab touch-none select-none overflow-hidden active:cursor-grabbing", fill && "h-full")}
      >
        {controls}
        <div
          style={{ width: w, height: h, transform: `translate(${offsetX}px, ${offsetY}px) scale(${scale})`, transformOrigin: "0 0" }}
          className="absolute left-0 top-0 [&_svg]:!h-full [&_svg]:!w-full [&_svg]:!max-w-none"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        {!fill && (
          <span className="pointer-events-none absolute bottom-1.5 left-2 text-[10px] text-muted-foreground/80">
            drag to pan · ⌘/Ctrl+scroll or pinch to zoom · double-click to fit
          </span>
        )}
      </div>
      {expanded && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-background/95 p-4 backdrop-blur-sm"
          tabIndex={-1}
          ref={(el) => el?.focus()}
          onKeyDown={(e) => {
            if (e.key === "Escape") setExpanded(false);
          }}
        >
          <div className="mb-2 flex items-center gap-2">
            <span className="flex-1 text-xs text-muted-foreground">Drag to pan · ⌘/Ctrl+scroll or pinch to zoom · Esc to close</span>
            <Button variant="outline" size="sm" onClick={() => setExpanded(false)}>
              <Icon name="X" className="size-3.5" /> Close
            </Button>
          </div>
          <div className="min-h-0 flex-1 rounded-lg border border-border bg-card">
            <DiagramViewport svg={svg} fill />
          </div>
        </div>
      )}
    </>
  );
}

/** Pre-existing code as an all-context hunk: real line numbers, highlighting, no diff coloring. */
function ContextSnippet({ code, path, startLine }: { code: string; path: string; startLine: number }) {
  const codeTheme = useCodeTheme();
  const patch = useMemo(() => {
    const lines = code.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
    const n = lines.length;
    const s = Math.max(1, startLine);
    return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${s},${n} +${s},${n} @@\n${lines.map((l) => ` ${l}`).join("\n")}\n`;
  }, [code, path, startLine]);
  return (
    <PatchDiff<undefined, undefined>
      patch={patch}
      options={{
        theme: codeTheme.name as never,
        themeType: codeTheme.mode,
        diffStyle: "unified",
        disableFileHeader: true,
        overflow: "wrap",
        hunkSeparators: "simple",
        unsafeCSS: HIDE_SEPARATORS,
      }}
    />
  );
}

function WalkthroughView({
  walkthrough,
  onRun,
  storageKey,
}: {
  walkthrough: Walkthrough;
  onRun: () => void;
  storageKey: string;
}) {
  const [step, setStep] = useRemembered<number>(`${storageKey}:step`, 0);
  const [outline, setOutline] = useState(false);
  const steps = walkthrough.steps;
  // A fresh walkthrough restarts the tour.
  const stamp = walkthrough.finishedAt;
  const lastStamp = useRef(stamp);
  useEffect(() => {
    if (stamp !== lastStamp.current) {
      lastStamp.current = stamp;
      setStep(0);
    }
  }, [stamp]);
  const current = steps[Math.min(step, Math.max(steps.length - 1, 0))];

  if (walkthrough.status === "running") {
    return (
      <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
        <Spinner label="Building the walkthrough — reading the diff and the surrounding code. This can take a few minutes." />
      </div>
    );
  }
  if (steps.length === 0) {
    return (
      <div className="space-y-3 rounded-lg border border-dashed border-border px-4 py-10 text-center">
        <p className="text-sm text-muted-foreground">
          A walkthrough builds the context for this PR from the ground up: the existing code it builds on first, then the
          new pieces, one step at a time.
        </p>
        {walkthrough.error !== null && <p className="text-sm text-destructive">{walkthrough.error}</p>}
        <Button onClick={onRun}>
          <Icon name="Layers" className="size-4" />
          {walkthrough.status === "failed" ? "Retry walkthrough" : "Build walkthrough"}
        </Button>
        <div className="flex justify-center">
          <WorkerModelControl />
        </div>
      </div>
    );
  }

  const last = steps.length - 1;
  const at = Math.min(step, last);
  const go = (i: number) => setStep(Math.max(0, Math.min(last, i)));
  const sections = current?.sections ?? [];
  const diagram = current?.diagram ?? null;
  const takeaway = current?.takeaway ?? null;

  return (
    <div
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === "ArrowRight" || e.key === "PageDown") {
          e.preventDefault();
          go(at + 1);
        } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
          e.preventDefault();
          go(at - 1);
        }
      }}
      className="flex flex-col gap-3 rounded-lg outline-none"
    >
      {/* deck header: title, progress, controls */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-card px-3 py-2">
        <Icon name="Layers" className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{walkthrough.title ?? "Walkthrough"}</span>
        {runModelLabel(walkthrough.model) !== null && (
          <span className="font-mono text-[10px] text-muted-foreground">Built with {runModelLabel(walkthrough.model)}</span>
        )}
        <Button variant="outline" size="sm" onClick={() => setOutline((v) => !v)}>
          <Icon name="SlidersHorizontal" className="size-3.5" />
          {outline ? "Hide outline" : "Outline"}
        </Button>
        <Button variant="outline" size="sm" onClick={onRun}>
          <Icon name="RefreshCw" className="size-3.5" />
          Rebuild
        </Button>
        <WorkerModelControl />
      </div>
      <div className="flex items-center gap-1">
        {steps.map((s, i) => (
          <button
            key={i}
            type="button"
            aria-label={`Slide ${i + 1}: ${s.title}`}
            onClick={() => go(i)}
            className={cn(
              "h-1.5 flex-1 rounded-full transition-colors",
              i === at ? "bg-primary" : i < at ? "bg-primary/40" : "bg-muted hover:bg-muted-foreground/30",
            )}
          />
        ))}
      </div>
      {outline && (
        <div className="grid gap-1 rounded-lg border border-border bg-card p-1.5 sm:grid-cols-2 xl:grid-cols-3">
          {steps.map((s, i) => (
            <button
              key={i}
              type="button"
              onClick={() => go(i)}
              className={cn(
                "flex items-start gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors",
                i === at ? "bg-primary/10 font-medium text-foreground" : "text-muted-foreground hover:bg-accent",
              )}
            >
              <span
                className={cn(
                  "mt-px inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                  i === at ? "bg-primary/20 text-primary" : "bg-muted",
                )}
              >
                {i + 1}
              </span>
              <span className="min-w-0 flex-1">{s.title}</span>
            </button>
          ))}
        </div>
      )}

      {/* the slide */}
      {current !== undefined && (
        <div className="flex min-h-[60vh] flex-col rounded-xl border border-border bg-card shadow-sm">
          <div className="space-y-2 border-b border-border px-6 pb-4 pt-5">
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Slide {at + 1} of {steps.length}
              {at > 0 && <span className="normal-case tracking-normal"> · builds on “{steps[at - 1].title}”</span>}
            </div>
            <h2 className="text-xl font-semibold leading-tight">{current.title}</h2>
            {takeaway !== null && (
              <div className="flex items-start gap-2 rounded-md border-l-4 border-primary bg-primary/5 px-3 py-2 text-sm font-medium">
                <Icon name="Check" className="mt-0.5 size-4 shrink-0 text-primary" />
                {takeaway}
              </div>
            )}
          </div>
          {diagram !== null && (
            <div className="px-6 pt-5">
              <RenderBoundary key={`d${at}`} fallback={<pre className="overflow-x-auto font-mono text-[11px]">{diagram}</pre>}>
                <MermaidDiagram source={diagram} />
              </RenderBoundary>
            </div>
          )}
          <div
            className={cn(
              "grid flex-1 gap-5 px-6 py-5",
              sections.length > 0 && "xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]",
            )}
          >
            <div className="min-w-0 space-y-4">
              <Markdown content={current.body} className="text-sm leading-relaxed" />
            </div>
            {sections.length > 0 && (
              <div className="min-w-0 space-y-3">
                {sections.map((sec, i) => (
                  <div key={`${at}:${i}`} className="overflow-hidden rounded-md border border-border">
                    <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-2 py-1">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
                        {sec.path}
                        {sec.kind === "context" && sec.startLine !== null ? `:${sec.startLine}` : ""}
                      </span>
                      {sec.kind === "added" ? <Chip tone="accent">changed in this PR</Chip> : <Chip>existing code</Chip>}
                    </div>
                    <RenderBoundary fallback={<pre className="overflow-x-auto p-2 font-mono text-[11px]">{sec.code}</pre>}>
                      {sec.kind === "added" ? (
                        <Diff patch={normalizeHunks(sec.code)} path={sec.path} />
                      ) : (
                        <ContextSnippet code={sec.code} path={sec.path} startLine={sec.startLine ?? 1} />
                      )}
                    </RenderBoundary>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border px-6 py-3">
            <Button variant="outline" disabled={at === 0} onClick={() => go(at - 1)}>
              <Icon name="ChevronLeft" className="size-4" /> {at > 0 ? steps[at - 1].title : "Previous"}
            </Button>
            <span className="hidden text-[11px] text-muted-foreground sm:inline">← → to move between slides</span>
            <Button disabled={at >= last} onClick={() => go(at + 1)}>
              {at < last ? steps[at + 1].title : "Done"} <Icon name="ChevronRight" className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Catches a renderer throwing on bad input (e.g. a malformed hunk) so one section can't take down the view. */
class RenderBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * Agent-written hunks often carry wrong "@@ -a,b +c,d @@" counts or unprefixed
 * lines, which the diff renderer rejects ("Line doesnt exist"). Recount every
 * hunk header from its body and prefix bare lines as context.
 */
function normalizeHunks(code: string): string {
  const lines = code.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  const header: string[] = [];
  let i = 0;
  while (i < lines.length && !lines[i].startsWith("@@") && /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(lines[i])) {
    header.push(lines[i]);
    i++;
  }
  type Hunk = { oldStart: number; newStart: number; tail: string; body: string[] };
  const hunks: Hunk[] = [];
  for (; i < lines.length; i++) {
    const line = lines[i];
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (m !== null) {
      hunks.push({ oldStart: Number(m[1]), newStart: Number(m[2]), tail: m[3], body: [] });
      continue;
    }
    if (hunks.length === 0) hunks.push({ oldStart: 1, newStart: 1, tail: "", body: [] });
    const cur = hunks[hunks.length - 1];
    if (line.startsWith("\\")) cur.body.push(line);
    else if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) cur.body.push(line);
    else cur.body.push(` ${line}`);
  }
  const out = [...header];
  for (const h of hunks) {
    const oldCount = h.body.filter((l) => l.startsWith(" ") || l.startsWith("-")).length;
    const newCount = h.body.filter((l) => l.startsWith(" ") || l.startsWith("+")).length;
    out.push(`@@ -${oldCount === 0 ? Math.max(0, h.oldStart - 1) : h.oldStart},${oldCount} +${newCount === 0 ? Math.max(0, h.newStart - 1) : h.newStart},${newCount} @@${h.tail}`, ...h.body);
  }
  return `${out.join("\n")}\n`;
}

// ------------------------------------------------------- files: tree + diff

interface TreeDir {
  name: string;
  path: string;
  dirs: TreeDir[];
  files: PrFile[];
}

/** Nest files into directories, compressing single-child directory chains (GitHub-style). */
function buildTree(files: PrFile[]): TreeDir {
  const root: TreeDir = { name: "", path: "", dirs: [], files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const dirPath = parts.slice(0, i + 1).join("/");
      let next = node.dirs.find((d) => d.path === dirPath);
      if (next === undefined) {
        next = { name: parts[i], path: dirPath, dirs: [], files: [] };
        node.dirs.push(next);
      }
      node = next;
    }
    node.files.push(f);
  }
  const compress = (d: TreeDir): TreeDir => {
    let out = d;
    while (out.files.length === 0 && out.dirs.length === 1) {
      const child = out.dirs[0];
      out = { ...child, name: `${out.name}/${child.name}` };
    }
    return { ...out, dirs: out.dirs.map(compress) };
  };
  const sortTree = (d: TreeDir): TreeDir => ({
    ...d,
    dirs: [...d.dirs].sort((a, b) => a.name.localeCompare(b.name)).map(sortTree),
    files: [...d.files].sort((a, b) => a.path.localeCompare(b.path)),
  });
  return sortTree({ ...root, dirs: root.dirs.map(compress) });
}

function fileStatusIcon(status: string): { icon: string; className: string } {
  switch (status) {
    case "added":
      return { icon: "Plus", className: "text-green-600 dark:text-green-400" };
    case "removed":
      return { icon: "Minus", className: "text-destructive" };
    case "renamed":
      return { icon: "ArrowRight", className: "text-yellow-600 dark:text-yellow-400" };
    default:
      return { icon: "FileDiff", className: "text-muted-foreground" };
  }
}

function TreeNode({
  dir,
  depth,
  selected,
  commentCounts,
  onSelect,
}: {
  dir: TreeDir;
  depth: number;
  selected: string | null;
  commentCounts: Map<string, number>;
  onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const pad = (d: number) => ({ paddingLeft: `${d * 14 + 8}px` });
  return (
    <>
      {dir.name !== "" && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          style={pad(depth)}
          className="flex w-full items-center gap-1.5 rounded py-1 pr-2 text-left text-xs text-muted-foreground hover:bg-accent"
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3 shrink-0" />
          <Icon name="Folder" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{dir.name}</span>
        </button>
      )}
      {(dir.name === "" || open) && (
        <>
          {dir.dirs.map((d) => (
            <TreeNode key={d.path} dir={d} depth={dir.name === "" ? depth : depth + 1} selected={selected} commentCounts={commentCounts} onSelect={onSelect} />
          ))}
          {dir.files.map((f) => {
            const st = fileStatusIcon(f.status);
            const comments = commentCounts.get(f.path) ?? 0;
            const name = f.path.split("/").pop() ?? f.path;
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => onSelect(f.path)}
                style={pad(dir.name === "" ? depth : depth + 1)}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded py-1 pr-2 text-left text-xs transition-colors",
                  selected === f.path ? "bg-primary/10 font-medium text-foreground" : "hover:bg-accent",
                )}
                title={f.path}
              >
                <span className="size-3 shrink-0" />
                <Icon name={st.icon} className={cn("size-3.5 shrink-0", st.className)} />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {comments > 0 && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground">
                    <Icon name="MessageSquare" className="size-3" />
                    {comments}
                  </span>
                )}
              </button>
            );
          })}
        </>
      )}
    </>
  );
}

function FilesView({ files, threads, storageKey }: { files: PrFile[]; threads: ReviewThread[]; storageKey: string }) {
  const tree = useMemo(() => buildTree(files), [files]);
  const commentCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of threads) {
      if (!t.isResolved) map.set(t.path, (map.get(t.path) ?? 0) + 1);
    }
    return map;
  }, [threads]);
  const [selected, setSelected] = useRemembered<string | null>(`${storageKey}:file`, files[0]?.path ?? null);
  const current = files.find((f) => f.path === selected) ?? files[0];
  const index = current === undefined ? -1 : files.findIndex((f) => f.path === current.path);
  if (files.length === 0) {
    return <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">No files.</div>;
  }
  return (
    <div className="flex flex-col gap-3 md:flex-row md:items-start">
      <div className="w-full shrink-0 self-start rounded-lg border border-border bg-card py-1.5 pr-1 md:sticky md:top-2 md:max-h-[calc(100vh-10rem)] md:w-64 md:overflow-y-auto">
        <TreeNode dir={tree} depth={0} selected={current?.path ?? null} commentCounts={commentCounts} onSelect={setSelected} />
      </div>
      {current !== undefined && (
        <div className="min-w-0 flex-1 overflow-hidden rounded-lg border border-border bg-card">
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{current.path}</span>
            {current.status !== "modified" && <Chip>{current.status}</Chip>}
            <span className="text-xs text-green-600 dark:text-green-400">+{current.additions}</span>
            <span className="text-xs text-destructive">−{current.deletions}</span>
            <span className="mx-1 h-4 w-px bg-border" />
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-1.5"
              disabled={index <= 0}
              onClick={() => setSelected(files[index - 1].path)}
              aria-label="Previous file"
            >
              <Icon name="ChevronUp" className="size-3.5" />
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {index + 1}/{files.length}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-1.5"
              disabled={index >= files.length - 1}
              onClick={() => setSelected(files[index + 1].path)}
              aria-label="Next file"
            >
              <Icon name="ChevronDown" className="size-3.5" />
            </Button>
          </div>
          {current.patch === null ? (
            <div className="px-3 py-2 text-xs text-muted-foreground">No text diff (binary or too large).</div>
          ) : (
            <Diff patch={current.patch} path={current.path} />
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- routing

function parseSubPath(subPath: string): PrRef | null {
  const m = subPath.match(/^([^/]+)\/([^/]+)\/(\d+)$/);
  return m === null ? null : { owner: m[1], repo: m[2], number: Number(m[3]) };
}

const LAST_SUBPATH_KEY = "ghpr:lastSubPath";

function PrsPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const refObj = parseSubPath(subPath);
  // Opening the page at its root (sidebar click) returns to the last-viewed
  // PR; "All PRs" clears the memory so it really goes to the list.
  const restored = subPath === "" ? window.localStorage.getItem(LAST_SUBPATH_KEY) : null;
  const restoreTo = restored !== null && parseSubPath(restored) !== null ? restored : null;
  useEffect(() => {
    if (restoreTo !== null) navigate.toPluginPanel("prs", { subPath: restoreTo, replace: true });
    else if (subPath !== "") window.localStorage.setItem(LAST_SUBPATH_KEY, subPath);
  }, [subPath, restoreTo]); // eslint-disable-line react-hooks/exhaustive-deps
  if (refObj === null) {
    if (restoreTo !== null) return null; // redirecting to the last-viewed PR
    return (
      <div className="h-full min-h-0 flex-1 overflow-y-auto">
        <div className="box-border w-full px-4 pb-6 pt-3 md:px-5 md:pt-4">
          <PrListPage
            onOpen={(ref) => navigate.toPluginPanel("prs", { subPath: `${ref.owner}/${ref.repo}/${ref.number}` })}
          />
        </div>
      </div>
    );
  }
  // The detail page owns its own scrolling so the discussion pane can take full height.
  return (
    <PrDetailPage
      refObj={refObj}
      onBack={() => {
        window.localStorage.removeItem(LAST_SUBPATH_KEY);
        navigate.toPluginPanel("prs", { subPath: "" });
      }}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "prs",
    title: "Pull Requests",
    icon: "GitPullRequest",
    path: "prs",
    component: PrsPage,
  });
});
