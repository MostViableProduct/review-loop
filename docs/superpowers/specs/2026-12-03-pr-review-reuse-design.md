# PR review reuse ("dedupe") — design

Status: draft for review. Section 3 of the 2026-12 cost/velocity work; one PR, one worktree. Target: the release after
2.0.0 (this PR does not bump the version). Owner decisions (2026-12-03): the narrow reading below is confirmed (reuse
only when the diff, the review context and the policy are all unchanged), and an implementation review followed by a PR
review does not dedupe (accepted limit, see Non-goals).

## Problem

A PR's approval is bound to the fingerprint `<head sha>:<merge-base sha>` (`prepareBranch`, `lib/round.mjs`). Rebasing
onto a moved base, or merging the base in, changes both shas, so `resetIfNewLoop` starts a new loop and the engine pays
for a full Codex round on a diff that did not change. The gates (`isClearedAt`, the merge gate, `prverify`, `push`)
all read `rec.reviewedFingerprint`, so the pass has to be re-bound to the new fingerprint before any of them accepts
the new head.

### Evidence (event counts only, `~/.claude/state/review-loop/events.jsonl*`, 2026-11-24 to 2026-12-03)

| Measure | Value |
|---|---|
| PR review rounds (`round.result`, kind `pr`) | 237 across 111 PR artifacts, about 167 minutes of review time |
| Rounds that came after an earlier pass on the same artifact | 71 |
| of those, a failing round (the diff really changed; never reusable) | 19 |
| of those, a passing round: **upper bound** on what reuse could skip | 52 (22% of rounds, about 41 minutes) |

The 52 is an upper bound: events and records carry no diff identity, so a rebase cannot be told from a follow-up
commit. This feature adds the missing measurement (`round.reuse`, below), so the real rate is observable after release.
The decision to build rests on the bound, not on a measured rate.

## Goals

1. After a PR has a scored pass, a later `run` on a head whose PR diff, review context and review policy are all
   unchanged re-binds the pass to the new fingerprint without calling Codex.
2. The bar does not move: reuse never makes a gate accept a head whose reviewed content differs from what passed.
   Scope of that guarantee: it covers the new path only, re-binding a pass to a *changed* fingerprint. The existing
   equal-fingerprint early return in `cmdRun` is unchanged, so a pass at the same `head:mergeBase` stays accepted after
   a rubric, preset or minor-version change (spec §7.1: approvals are not revoked retroactively; issue #16 tracks
   revoking them). Reuse is stricter than that status quo only because it skips a review the new policy would require.
3. Every reason a reuse is declined is a bounded enum on an event, so the hit rate and the decline mix are measurable.
4. No gate changes: `isClearedAt`, the PR gate, the merge gate, `prverify` and `push` keep reading
   `reviewedFingerprint`/`reviewedContext` exactly as today.

## Non-goals and anti-goals

- **Not** impl-then-PR dedupe. The impl review covers only uncommitted non-doc changes (`implFingerprint` excludes
  `*.md`, `.claude`, `graphify-out`, `.remember`), so its pass says nothing about the committed PR diff.
- **Not** reuse of an `overridden` or "accepted" outcome. Those are human decisions about one specific head.
- **Not** a patch-id or "similar diff" match. Anything short of byte-equal diff text is a full review.
- **Not** a way to avoid review when the rubric, the context file or the preset changed. Anti-goal: a reuse that
  passes while any input the original reviewer was given has changed on purpose or by a crafted collision.
- **Not** a change to `prepareBranch`'s `head_diverged` page for an unpushed rebase (see Current behavior).
- No new config key, flag, preset or CLI command. Reuse is always on for PRs (it is a pure cost saving with the same bar).
- No change to Stop-gate, impl, spec or plan behavior.

## Current behavior (the parts this touches)

- `cmdRun` (`review-round.mjs`): `prepare` → `readContext` → `resetIfNewLoop(rec, fingerprint, context)` → early return
  if `status ∈ {passed, overridden}` and `reviewedFingerprint`/`reviewedContext` equal the current ones → else verify
  the plugin pin, snapshot the plugin, run Codex, `applyRoundResult`, `writeRecord`, post the commit status.
- `resetIfNewLoop` resets a terminal record to `pending` (round 0, empty history) when the fingerprint or context differ.
- A record is one file per identity; a PR's identity is `{baseRepo, baseBranch, headRepo, headBranch}`, so each head
  branch has its own record. `isRecord` validates listed fields only, so an added optional field is tolerated by
  older engines (they ignore it and drop it on rewrite).
- `policyFingerprint()` (`lib/status.mjs`) is the first 12 hex of sha256 over the rubric text, the preset, the pass bar
  and `review-loop <major.minor>`; it is printed in the commit status description. It is **not** stored in the record
  today, so a rubric change does not currently invalidate an existing pass (spec §7.1: "approvals are not revoked
  retroactively"). Reuse must therefore bind it itself.
- `cmdPush` re-posts the success status for the reviewed head, so a status that failed to post is healed by `push`.
- `prepareBranch` runs before any reuse decision and requires GitHub's head to be an ancestor of (or equal to) the local
  head; otherwise it raises the `head_diverged` page. So a locally rebased branch whose rebase is **not yet on GitHub**
  still pages `head_diverged` exactly as today, and reuse applies once the rebased head is on GitHub (force-pushed, or a
  merge of the base pushed as a fast-forward). This feature does not change that page.

## Approaches

| | A. Own diff digest (chosen) | B. `git patch-id --verbatim` plus a base-overlap check | C. Keep a history of every passed fingerprint |
|---|---|---|---|
| Same-diff test | sha256 of the full-index binary `git diff <mergeBase> <head>` | patch-id (SHA-1 over a normalized diff) AND `git diff --name-only oldBase newBase` disjoint from the PR's files | exact fingerprint lookup |
| Rebase onto a base that touched a PR-touched file | declined (the `index old..new` line changes) | declined by the overlap check | n/a |
| Rebase onto a base that touched other files | reused | reused | not reused (new shas) |
| Whitespace-only edit | declined (verbatim text) | declined only with `--verbatim` | declined |
| Extra moving parts | one hash, one compare | two checks plus a stored old base | a list in the record, pruning rules |
| Hash strength | sha256 | SHA-1 | n/a |

**Chosen: A.** With the same bytes in a PR-touched file's base side, a rebased diff is byte-identical, and if the base
changed that file the `index` line differs, so the digest subsumes B's overlap check with less state and a stronger
hash. B needs the old merge-base and a second git call; C does not reuse across a rebase, which is the case that
matters. A false decline costs one normal review; a false reuse would be a bypass, so A's strictness is the point.

## Design

### D1. What identifies "same diff"

`prDiffDigest(root, mergeBase, head, { maxBytes })` in `lib/git.mjs` returns the sha256 hex of the stdout of:

```
git diff <mergeBase> <head> --binary --full-index --no-color --no-ext-diff --no-textconv --no-renames --ignore-submodules=none --submodule=short --
```

`--ignore-submodules=none --submodule=short` make a changed submodule commit part of the digest even when
`diff.ignoreSubmodules=all` is set, so a PR that moves a gitlink never matches a reviewed digest (pinned by the test
"prDiffDigest: a gitlink change is never hidden by diff.ignoreSubmodules").

`mergeBase` and `head` are full object ids (`/^[0-9a-f]{40}([0-9a-f]{24})?$/`, checked before the call; anything else
returns `null`). The output is streamed through `streamHash` (nothing buffered) with `maxBytes` defaulting to
`LIMITS.diffBytes` (64 MiB) and a 60 s timeout. **Any** `ReviewLoopError` (too large, timeout, git failure) returns
`null`, which means "no reuse"; it never fails the round.

Why this is the right equivalence: the digest covers each changed path, its old and new blob ids and modes, and every
hunk. After a rebase, a PR-touched file whose base version is unchanged yields the same text, so the digest matches. If
the base changed a PR-touched file, the old blob id changes, the digest differs, and a full review runs. Git configuration
that alters diff text (`diff.algorithm`, attributes) can only produce a mismatch against a digest made under other
settings, which fails closed.

### D2. What can go stale, and how each is bound to the pass

| Input the original review depended on | Bound by | Stored where | Test that pins it |
|---|---|---|---|
| The PR diff (paths, modes, blobs, hunks) | `diff` = `prDiffDigest` | `rec.reviewedBinding.diff` | reuse declines on any edit, a whitespace-only edit and a base change to a PR-touched file |
| Review context (`.claude/review-context.md` at the base commit, or `default`/`none`) | existing `rec.reviewedContext` vs the context read at the new base | existing field | declines when the base changed the context file |
| Review policy (rubric text, preset, pass bar) and the review-loop engine as shipped (exact version) | `policy` = sha256 of `policyDigest()` (the full digest of the `policyFingerprint` input) and the exact `PACKAGE_VERSION`, as `reusePolicyDigest()` | `rec.reviewedBinding.policy` | declines after a rubric edit, a preset change, or any version change including a patch release |
| That the earlier outcome was a scored pass | `rec.status === "passed"` and a binding that equals `rec.reviewedFingerprint` | `rec.reviewedBinding.fingerprint` | an override, an accept and a legacy record (no binding) all decline |
| Same PR | the record key (head and base repo and branch) | existing | reuse reads and writes only this PR's record |

Not bound, with the reason (the accepted residual risk, stated so nobody has to infer it):

- **Code outside the diff.** A rebase can change files the PR did not touch, which Codex can read as context. A PR
  that is *not* rebased already stays cleared while the base tip moves (the fingerprint holds the merge-base, not the
  tip), so reuse extends an existing trust boundary to a rebase and does not create a new one. Branch protection on
  `review-loop/<base>` and CI on the merge result remain the control for cross-file interaction.
- **Codex model and effort.** Display-only today (effort) and not a bar input (model).
- **Engine changes between releases.** Engine behavior (focus, classification, scoring) reaches users only through a release, and `release-check` requires every release tag to equal the version stamped in `plugin.json`, so binding the exact version binds the engine as shipped. Unlike the status fingerprint (`major.minor`), the reuse binding includes the patch version: a patch release is rare, and its cost is one normal review per open PR.
- **The loop's own state (disputes, waivers, finding classes).** These record how the loop reached the pass, not what
  the pass is a pass of. By construction a passed record has no disputes (`applyRoundResult` drops every dispute whose
  finding is no longer blocking, and a pass has none blocking); a waiver is a human decision about a finding on this
  same diff, and the classes only decide which later findings in the same loop count as repeats. Reuse keeps all
  three untouched, as the existing equal-fingerprint early return does. Changing a dispute or waiver needs an
  `awaiting_human` or `needs_fixes` record, which `decideReuse` already declines (`no_binding`: status is not `passed`).
- **Commit messages and head ancestry.** Neither was reviewed. A rebuilt branch with the same diff reuses the pass.
- **A same-user process that edits the state directory** can already forge `reviewedFingerprint`; the binding adds
  no new capability there. Not defended (same boundary as every other record field).

### D3. Where the binding is recorded

`rec.reviewedBinding`: `null` or `{ fingerprint: string, diff: <64 hex>, policy: <64 hex> }`.

- `newRecord` and `hydrateRecord` default it to `null`; `isRecord` accepts `undefined`/`null` or the exact shape.
- `applyRoundResult` on a scored pass sets it from `meta.diff` and `meta.policy`
  (`{ fingerprint, diff, policy }`), or to `null` when `meta.diff` is `null` (no digest, so nothing to carry).
- `applyDecision` clears it on `accept` and `override`; `resetIfNewLoop` clears it on a reset. A binding is also
  invalid whenever `binding.fingerprint !== rec.reviewedFingerprint`, so a record rewritten by an engine that does not
  know the field (an override on an older plugin copy) can never reuse a stale binding.
- `cmdRun` passes `diff: prep.diffDigest` and `policy: reusePolicyDigest()` into `applyRoundResult`'s `meta`.

`prepareBranch` computes `diffDigest` once per round, after the merge-base is established, and returns it on
`Prepared` (`diffDigest: string | null`). Other kinds return `null`. This is one extra bounded `git diff | sha256`
per PR round (no network, no buffering).

### D4. The reuse step

A pure function `decideReuse(rec, current)` in a new `lib/reuse.mjs` returns `{ reuse: true }` or
`{ reuse: false, why }` with `why ∈ REUSE_WHY`:

```js
export const REUSE_WHY = Object.freeze(["no_binding", "digest_unavailable", "diff_changed", "context_changed", "policy_changed"]);
// current = { fingerprint, diff, context, policy }
```

Order (first failing check names the reason): `no_binding` (status not `passed`, binding absent, or
`binding.fingerprint !== rec.reviewedFingerprint`) → `digest_unavailable` (`current.diff === null`) → `diff_changed` →
`context_changed` (`rec.reviewedContext !== current.context`) → `policy_changed`. `decideReuse` is considered only
when `identity.kind === "branch"`, `rec.status === "passed"` and `rec.reviewedFingerprint !== current.fingerprint`
(an equal fingerprint is the existing early return and is untouched).

In `cmdRun`, the step runs **after `readContext`/`contextDigest` and before `resetIfNewLoop`**. Gotcha, commented at the
call site: `resetIfNewLoop` turns a terminal record with a different fingerprint into `pending`, so a check placed
after it would never see `passed`.

On `reuse: true`, still under the artifact lock:

1. `rec.reviewedFingerprint = rec.fingerprint = prep.fingerprint`; `rec.reviewedBinding.fingerprint = prep.fingerprint`;
   `diff`, `policy`, `reviewedContext`, `round`, `history` unchanged (no round ran, so no history row and no new score).
2. `writeRecord(rec)` (fenced by the lock; a lost lock throws `lock_lost` before anything else happens).
3. `postBranchStatus(identity, key, rec.reviewedFingerprint, prep.projectRoot, "success", ...)`: the
   `review-loop/<base>` status is posted on the **new head sha** with the description
   `review-loop passed vs <base> (diff unchanged since review)`. The merge gate re-reads the head right before
   allowing and binds it to this record, so the status and the record name the same head.
4. Emit `round.reuse` with `code: "ok"`, `data: { kind: "pr", reused: 1, why: "reused" }`.
5. `clearMarker`; print `{ ...base, status: "passed", round: rec.round, reused: true, coveredScope }`, exit `0`.

On `reuse: false`, emit `round.reuse` with `reused: 0` and the `why`, then fall through to the unchanged flow
(`resetIfNewLoop`, review, and so on). No other behavior differs.

**The plugin pin is not consulted on reuse, by design.** `verifyPin` guards the Codex plugin files the engine
*executes* (it hashes them before `runCompanion`). A reuse runs no companion and calls no model, so no pinned file is
executed and the pin has nothing to protect on this path. A drifted pin still pages `plugin_pin` on the next round that
would run Codex. Pinned by a control test: `reuse: a drifted Codex plugin pin does not block a reuse, and still pages
a round that needs Codex`.

**Atomic unit and recovery.** The record write is the authority; the status post is its mirror (the same order a
scored round uses). Crash before `writeRecord`: nothing changed, the next `run` repeats the step. Crash or post failure
after `writeRecord`: the record clears the new head and the status is missing; the failure is logged as the existing
`hook.error`/`status_post_failed`, and `push` re-posts the success status (verified in `cmdPush`). A reuse never touches
the old head's status; it stays as posted (approvals are not revoked retroactively, as today).

### D5. Events and codes

New event `round.reuse` in `EVENT_CATALOG` (`lib/codes.mjs`): `sources: ["round"]`,
`data: { kind: oneOf(["pr"]), reused: int(0, 1), why: oneOf(["reused", ...REUSE_WHY]) }`, code `ok` (no new code, so no
remedy or exit-code table change). It carries an enum and a flag only: no paths, shas, digests or content. It is
emitted only when reuse was considered (see D4), so `count(round.reuse)` is the denominator for the hit rate and
`why` is the decline mix. A failed write of the event never changes the decision (`emitEvent` contract); the stderr
fallback line is used as for other round events. `docs/EVENTS.md` gets the table row.

### D6. Interfaces

- `review-round.mjs run` JSON: `reused: true` appears only on a reuse (a new optional field; no field changes meaning).
  `plugin/skills/review-loop/SKILL.md` gets one paragraph: a `passed` result with `reused: true` needs no further action.
- CLI exit codes and `review-loop` commands: unchanged.
- Idempotency: running `run` again on the reused head hits the existing equal-fingerprint early return (no event, no
  second status post). Running it twice concurrently is serialized by the artifact lock.

## Failure modes

| Situation | Result |
|---|---|
| Digest too large, git error or timeout | `digest_unavailable` event, normal review (fail closed) |
| Binding present but record's `reviewedFingerprint` differs (older engine rewrote the record) | `no_binding`, normal review |
| Record unreadable or invalid | existing quarantine and fresh record; no reuse |
| Status post fails after the record write | existing `status_post_failed`; `push` heals; gates read the record |
| Lock lost mid-step | `lock_lost` from `writeRecord`; nothing written |
| Rubric, preset or context file changed since the pass | `policy_changed` / `context_changed`, normal review |
| Old passed records (no binding) after upgrading | `no_binding`, one normal review per PR, then bound |

## Compatibility and staleness (answers the PR-body questions)

- **Re-pin page:** none from this change. The pin (`plugin-pin.json`, `lib/pin.mjs` `computeHashes`) hashes the
  installed **Codex** plugin's tree (`commands/adversarial-review.md`, `prompts/adversarial-review.md`,
  `schemas/review-output.schema.json` and `scripts/`), not review-loop's own `plugin/engine`, and this change does not
  touch it. Users receive the engine change by updating the review-loop plugin as usual. The PR body states this.
- **Existing passed reviews:** none go stale. The rubric, the review context, the preset and the policy fingerprint
  value are unchanged (`policyFingerprint()` keeps its 12-hex output; it is derived from the new full digest by slicing).
  Existing records carry no binding, so their first post-upgrade rebase is reviewed normally.
- **Record schema:** additive optional field, `v` stays 1. An older engine reading a newer record ignores the field.
- **Statuses already posted** keep their descriptions; only new reuse statuses use the new text.

## Verification (every line is a command with a deterministic result)

Two new test files. `test/engine/reuse.test.mjs` holds the pure and state-level tests (items 1, 4, 5, 6 below).
`test/engine/reuse-round.test.mjs` holds the production-path tests (items 2, 3, 7): it spawns the real
`review-round.mjs run --key <key>` against real git repositories with the stub companion pattern used by
`test/engine/e2e.test.mjs` (a stub inside a copy of the real plugin, pinned with the same pin code, counting its
invocations) and a `makeFakeBin` `gh` that answers the branch-ref reads and records status posts.

1. `decideReuse` table test: one row per `REUSE_WHY` value plus the reuse row; a coverage assertion fails if a value in
   `REUSE_WHY` has no row. A second table iterates `BINDING_FIELDS = ["diff", "policy"]` and asserts that changing
   each field alone declines (fails when a field is added to the binding but not compared).
2. Positive, production path: a PR passes; the head is rebased onto a base that changed an unrelated file and the
   rebased head is what the fake `gh` reports as GitHub's head (the force-pushed case) → `run` exits `0`, `reused: true`, the fake Codex invocation count is unchanged, the record's `reviewedFingerprint` equals the new
   `head:mergeBase`, the fake `gh` saw exactly one success status POST to the new sha, and one `round.reuse` event with
   `reused: 1`. Then the real consumers: `isClearedAt` for the new fingerprint and `cmdPush`'s head check succeed.
3. Negatives, each asserting a Codex invocation happens and the event's `why`: a one-character edit (`diff_changed`);
   a whitespace-only edit (`diff_changed`); the base changed a PR-touched file in an unrelated hunk (`diff_changed`);
   the base changed `.claude/review-context.md` (`context_changed`); the rubric file edited (`policy_changed`); preset
   changed (`policy_changed`); record `overridden`; record accepted below the bar; a legacy record without the binding
   (`no_binding`); a binding whose fingerprint differs from `reviewedFingerprint` (`no_binding`). Control: the same
   rebase with GitHub still reporting the old head exits `22` with the `head_diverged` page, no Codex call and no
   `round.reuse` event (the existing behavior is unchanged). Control: with the rubric edited and the head and
   merge-base unchanged, `run` still returns `passed` with no Codex call and no `round.reuse` event (the
   equal-fingerprint path is untouched; named test `reuse unchanged: a policy change with an unchanged fingerprint
   still returns the existing pass`).
4. `prDiffDigest(root, mb, head, { maxBytes: 1 })` returns `null` on a real repository (the production function with a
   smaller bound; the call site uses the default); a malformed sha returns `null` without spawning git.
5. State: `isRecord` accepts `null`/absent/valid and rejects a malformed binding; `hydrateRecord` fills `null`;
   `applyDecision` accept/override and `resetIfNewLoop` clear it; `applyRoundResult` sets it only on a scored pass.
6. `policyFingerprint()` equals `policyDigest().slice(0, 12)` for the same inputs (pins the refactor); `reusePolicyDigest("2.0.0")` differs from `reusePolicyDigest("2.0.1")` and from `policyDigest()`; and a production-path negative runs round 2 with a copy of `plugin/` whose `plugin.json` version has a different patch (same `major.minor`) → declined with `policy_changed`, Codex called.
7. Events: `round.reuse` validates against `EVENT_CATALOG`; T-OBS-3 (`list-codes`) and `docs/EVENTS.md` row test pass; a
   test asserts no digest, sha or path appears in the written line.
8. Gates run after every change: `npm test` (exit code, not piped), `npm run docs:check`, `npm run content-gate`.

### Sabotage evidence (rows added to `scripts/sabotage-registry.mjs`; each `find` matches once; each row's file and test added to BOTH `paths` lists in `.github/workflows/sabotage.yml`)

| Row id | Deliberate break | Expected red test |
|---|---|---|
| `reuse-requires-diff` | `decideReuse` stops comparing the diff digest | the one-character-edit negative |
| `reuse-requires-context` | context comparison removed | `context_changed` negative |
| `reuse-requires-policy` | policy comparison removed | `policy_changed` negatives |
| `reuse-passed-only` | `status === "passed"` check dropped (override reusable) | overridden and accepted negatives |
| `reuse-binding-fingerprint` | `binding.fingerprint === reviewedFingerprint` check dropped | stale-binding negative |
| `reuse-status-new-head` | status posted for the old fingerprint | positive test's status-sha assertion |
| `reuse-before-reset` | reuse step moved after `resetIfNewLoop` | positive test (never reuses) |
| `reuse-override-clears-binding` | `applyDecision` keeps the binding | accept/override state test |
| `reuse-pass-records-binding` | `applyRoundResult` records no binding on pass | positive test |

Each row is run with `TZ=America/Los_Angeles node scripts/sabotage.mjs --only <id>` and must print the named red test,
then restore byte-for-byte. These are load-bearing: a reuse that passes for the wrong reason is an approval bypass.

## Documentation (each statement pinned by a test in the file that holds it)

- `docs/SECURITY.md`: what a reused pass binds (diff digest, context, policy, scored pass) and what it does not (code
  outside the diff, Codex model); in the section on limits.
- `docs/EVENTS.md`: the `round.reuse` row, generated (`node scripts/gen-readme-tables.mjs`; `npm run docs:check` and
  `test/contract/readme.test.mjs` fail when the committed table differs from the catalog).
- `plugin/skills/review-loop/SKILL.md`: the `reused: true` paragraph.
- `CLAUDE.md` (the repo's stack file): one invariant bullet for reuse (binding, ordering gotcha, sabotage rows) and the
  new files in the Layout table (`lib/reuse.mjs`, `test/engine/reuse.test.mjs`).
- README: no change unless a pinned sentence is affected (checked by `npm test`).

## Maintainability: the next change and its gate

Most likely next change: add another input to the binding (for example the Codex model) or reuse across
another kind. Touchpoints: the `BINDING_FIELDS` list and `decideReuse` (compare), `applyRoundResult` (record),
`isRecord` (validate), the `REUSE_WHY` enum (event). The gate that fails when one is missed: the `BINDING_FIELDS`
table test (D-verification 1) and the `REUSE_WHY` coverage assertion; the event catalog test fails if an emitted `why` is
not in the enum.

## Deferred (each with a reason)

- Impl-then-PR dedupe: the impl review excludes docs and covers only uncommitted changes; widening it changes what the
  impl review means and is a separate decision.
- Reuse when the base changed a PR-touched file in unrelated hunks (patch-id tier): needs the old merge-base and a
  second check; revisit only if `diff_changed` dominates the `round.reuse` decline mix.
- Reuse of `overridden`: a human override names one head on purpose.
- A history of passed fingerprints (reuse after force-pushing back to an older head): not the rebase case.
- `doctor` surfacing of the reuse rate: the event is enough for a log pipeline; no consumer yet.
- A config switch to disable reuse: the bar is identical, so no consumer asked for one.

## Open choices I made (for the owner to check)

1. Hash is sha256 over the raw diff text, not `git patch-id` (Approaches).
2. Reuse requires a scored pass; `accept` ("accept current score") never carries over.
3. The policy digest and the exact engine version are bound by reuse even though a normal existing pass is not revoked by a policy change; this is
   deliberately stricter than the status quo because reuse skips a review that the new policy would have required.
4. A decline event is emitted for every considered-but-declined run, not only reuses, to make the hit rate measurable.
