# github-prs

A GitHub PR review workbench for your own open pull requests, as a BB
sidebar page ("Pull Requests").

- **List** — your open PRs (configurable GitHub search query, default
  `is:open is:pr author:@me archived:false`): review decision, checks,
  unresolved-thread counts, +/− stats.
- **PR view** — Overview (description, checks, reviews, conversation),
  Files (per-file diffs), Comments (review threads with the diff hunk
  under discussion).
- **Triage** — mark each thread pending / address / won't fix / done
  (plugin-local state, never posted to GitHub).
- **Replies** — "Draft reply" spawns a hidden worker thread that reads the
  PR and the local checkout and publishes a draft; you edit it in place and
  Post (or Post & resolve). Reactions (👍 🎉 …) toggle on any comment.
- **Proposed fixes** — "Propose fix" (or a discussion) produces a unified
  patch with inline notes, validated with `git apply --check` against the PR
  workspace before it is offered. Review each one and **Accept** it; then
  "Apply accepted fixes" (in the PR workspace bar) has one worker apply them
  all together, highest priority first, merging the ones that overlap, and
  compile-check the result (optionally followed by a re-review and the build &
  tests). "Apply now" still applies a single fix directly.

GitHub access uses the `gh` CLI's login (read via GraphQL/REST, writes via
REST + `resolveReviewThread`). Local checkouts are matched by origin URL
under the configured repos directory (default `~/repos`).

Each PR has one **PR workspace**: a detached worktree of the PR head under
the plugin's data directory, added from your matching checkout (so it shares
the object store). Every review round, walkthrough, discussion, and fix reads
that copy, fixes are generated against it and applied into it, and workers are
told never to copy the repo anywhere else, so everything refers to the same
code. Before each run it is moved to the fetched PR head, but only while it
has no local changes. The bar at the top of a PR shows applied, unpushed
changes and walks through them in order: review the diff, **Re-review**
(the code-review skill on the local changes, plus a check that each applied
fix addresses its comment) and **Build & tests** (the project's own build,
lint, and test commands, run in the workspace; results go stale when the
code changes), **Commit locally**, then a separate, confirmed **Push** (a
normal push to the PR branch, never forced). Proposed fixes are re-checked
against the workspace whenever it changes; one that another applied fix has
invalidated is flagged with "Rebuild on top of workspace" instead of failing
on Apply. It is removed when the PR leaves the list. Your own checkout is
never switched, pulled, or written to.

Workers run sandboxed and can't read your git/registry credentials, so they
can't download private dependencies. The plugin server (which can) runs
`go mod download` in the workspace whenever `go.mod`/`go.sum` change, and
workers are told to build and test offline from the module cache
(`GOPROXY=off`, `GOCACHE` under `$TMPDIR`) and to read dependency code, such
as generated proto types, there.

The workspace is the only place the plugin writes. If it can't be set up,
applying a fix fails with the reason rather than falling back to a checkout.
The source clone it is added from is a primary clone under the repos directory
(linked worktrees are skipped), chosen deterministically.

- **Update from base / Merge PR branch** merges `origin/<base>` (or the PR
  branch, when it moved on GitHub) into the workspace. A clean merge is
  committed locally; conflicts leave the merge in progress, with **Resolve
  conflicts with Claude** (a worker edits the conflicted files, regenerates
  generated code, compile-checks), **Commit merge**, and **Abort merge**. The
  push stays a plain fast-forward.
- **Other checkouts**: a checkout of the PR branch elsewhere (an agent's ticket
  worktree, say) with changes the PR lacks is flagged in the bar, with
  **Import into workspace** to copy them in (the checkout is left as is).
- **Comment status** is grouped by where the code change is: not addressed,
  fix proposed (not applied), applied locally (not staged / staged /
  committed, not pushed), and pushed to the PR. A reply is shown beside it;
  replying while no fix is applied or pushed is flagged. Fixes committed in the
  workspace and pushed outside the panel are detected as pushed.

**Risk** — every listed PR (yours and ones waiting on your review) is rated
low / med / high risk by a worker, re-rated on each push, two at a time: a
badge in the list and a "why / look hardest at" panel on the PR. Review
rounds scale with it (code-review at medium / high / xhigh effort). On your
own PRs, "Tag title" puts `[low-risk]` / `[med-risk]` / `[high-risk]` at the
front of the GitHub title (only when you click it). Setting: `autoRisk`.

CLI: `bb github-prs list`, `bb github-prs comments <owner/repo#number>`,
`bb github-prs workspace <owner/repo#number>` (prints the workspace path and
state, setting it up if needed — do PR work there, not in a separate checkout).

Settings: `searchQuery`, `reposDir`, `replyVoice` (standing guidance for
drafted replies).
