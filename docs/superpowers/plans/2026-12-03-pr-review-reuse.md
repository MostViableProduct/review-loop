# PR review reuse Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a PR has a scored pass, a later `run` on a head whose PR diff, review context and review policy are all unchanged re-binds the pass to the new fingerprint without calling Codex.

**Architecture:** `prepareBranch` computes a sha256 digest of the PR's full-index binary diff. A scored pass stores `{fingerprint, diff, policy}` in a new optional record field `reviewedBinding`. A pure `decideReuse` compares it with the current round's diff digest, context digest and policy digest; `cmdRun` calls it before `resetIfNewLoop`, and on a match carries the pass to the new fingerprint, posts the status on the new head and emits a `round.reuse` event. No gate changes.

**Tech Stack:** Node >= 22, ESM, `node:test`, JSDoc types (no `any`), no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-pr-review-reuse-design.md` (read it first; this plan only records decisions it leaves open).

## Global Constraints

- Work only in the worktree `<repo>/.claude/worktrees/pr-review-dedupe` (branch `worktree-pr-review-dedupe`, based on `origin/main` 42f63ed). Every command below runs from its root. Never edit the primary checkout.
- No new dependencies (`package.json` has none; keep it so). No `any` anywhere, including JSDoc and casts (`test/contract/no-any.test.mjs` fails on it). Use `unknown` plus narrowing.
- Comments only for a gotcha or a *why*. Never delete or weaken an existing test. Never run Prettier on Markdown.
- Never write the literal GitHub CLI PR-create command in any shell command (the live PR gate denies it); Task 7 builds it from parts.
- Per-user state files stay 0600 via `atomicWriteJson`; never re-implement it.
- A record is `v: 1`; the new field is additive and optional. `isRecord` must stay tolerant of a record without it.
- The test runner is `node --test`; the full suite is `npm test` (read its exit code, never pipe it). Sabotage rows run with `TZ=America/Los_Angeles node scripts/sabotage.mjs --only <id>`.
- Commits end with the attribution lines from the session's system reminder (`Co-Authored-By: ...` and `Claude-Session: ...`).
- The plugin pin hashes the installed Codex plugin, not `plugin/engine` (`lib/pin.mjs` `computeHashes`): this change causes no re-pin page, and the PR body must say so, and that no existing passed review goes stale (spec "Compatibility and staleness"). Reuse never calls `verifyPin` (spec D4).

## Review Focus

Failure modes the spec implies that no task would otherwise test; each is pinned in the task named:

1. A mode-only change (chmod +x) in the PR must not reuse (Task 4 test `reuse declined (diff_changed): a mode-only change reviews again`).
2. A rename inside the PR must not make the digest unstable across a rebase, and a changed rename must decline (Task 1 test `prDiffDigest: a rename is a delete plus an add`).
3. Squashed or reordered commits with the same net diff DO reuse (Task 4 test `reuse: squashed commits with the same net diff reuse the pass`).
4. A diff over the size bound must fail closed, not fail the round (Task 1 test `prDiffDigest: null for a malformed sha ...` and Task 4 test `reuse declined (digest_unavailable): ...`).
5. A failed status post after the record was re-bound must not fail the round or lose the re-bind (Task 4 test `reuse: a failed status post still re-binds the record and logs status_post_failed`).

---

## File map

| File | Change |
|---|---|
| `plugin/engine/lib/git.mjs` | add `prDiffDigest` |
| `plugin/engine/lib/status.mjs` | add `policyDigest`; `policyFingerprint` becomes its 12-hex slice |
| `plugin/engine/lib/state.mjs` | `reviewedBinding` in `newRecord`, `hydrateRecord`, `isRecord` |
| `plugin/engine/lib/policy.mjs` | `applyRoundResult` records the binding; `applyDecision` accept/override and `resetIfNewLoop` clear it |
| `plugin/engine/lib/reuse.mjs` (new) | `REUSE_WHY`, `BINDING_FIELDS`, `isReuseCandidate`, `decideReuse`, `carryForward` |
| `plugin/engine/lib/round.mjs` | `Prepared.diffDigest`; `prepareBranch` returns it |
| `plugin/engine/lib/codes.mjs` | `round.reuse` in `EVENT_CATALOG` |
| `plugin/engine/review-round.mjs` | the reuse step in `cmdRun`; pass `diff`/`policy` into `applyRoundResult` |
| `test/engine/helpers.mjs` | export `makeStubPlugin` (extracted from `e2e.test.mjs`) |
| `test/engine/e2e.test.mjs`, `test/contract/fixture-guard.test.mjs` | use the extracted `makeStubPlugin` (no test removed); pin that it reads through `readFixture` |
| `test/engine/reuse.test.mjs` (new) | pure and state-level tests |
| `test/engine/reuse-round.test.mjs` (new) | production-path tests (real `review-round.mjs`, stub companion, fake `gh`) |
| `test/engine/git.test.mjs`, `test/engine/status.test.mjs` | digest tests |
| `docs/EVENTS.md` (generated), `docs/SECURITY.md`, `plugin/skills/review-loop/SKILL.md`, `CLAUDE.md` | docs |
| `test/contract/readme.test.mjs`, `test/contract/skill.test.mjs` | pin the new doc sentences |
| `scripts/sabotage-registry.mjs`, `.github/workflows/sabotage.yml` | 9 rows; both `paths` lists |

---

### Task 1: Diff digest and policy digest

**Files:**
- Modify: `plugin/engine/lib/git.mjs` (add after `mergeBaseValidity`, line ~470)
- Modify: `plugin/engine/lib/status.mjs`
- Test: `test/engine/git.test.mjs`, `test/engine/status.test.mjs`

**Interfaces:**
- Produces: `prDiffDigest(root: string, mergeBase: string, head: string, opts?: { maxBytes?: number }): Promise<string | null>` in `git.mjs`. Produces: `policyDigest(): string` (64 hex) and `reusePolicyDigest(version?: string): string` (64 hex; `version` defaults to `PACKAGE_VERSION`) in `status.mjs`; `policyFingerprint()` keeps its signature and value.

- [ ] **Step 1: Write failing tests** in `test/engine/git.test.mjs` (use the file's existing imports and `makeRepo`/`commitFile`/`g` helpers; import `prDiffDigest` from `../../plugin/engine/lib/git.mjs`). A small local helper builds a PR: `main` has `a.txt`, `b.txt`; branch `feat` changes `a.txt`; returns `{ repo, mb, head }` from `g(repo, "merge-base", "main", "feat")` and `rev-parse feat`. Tests:
  - `prDiffDigest: identical across a rebase onto an unrelated base change; different when the PR changes`: digest D1 for the PR; commit `c.txt` on `main`, `git checkout feat`, `git rebase main`; recompute with the new merge-base and head → `assert.equal(D2, D1)` and `assert.match(D1, /^[0-9a-f]{64}$/)`; then commit another edit on `feat` → `assert.notEqual(D3, D1)`.
  - `prDiffDigest: a whitespace-only edit, a mode-only change and a base change to a PR-touched file each change the digest`: three PRs; whitespace: `a.txt` `"a\n"` vs `"a \n"`; mode: `git update-index --chmod=+x`; base-touched: after the first PR, commit a different line of `a.txt` on `main` (unrelated hunk), rebase, and `assert.notEqual`.
  - `prDiffDigest: a rename is a delete plus an add`: rename `b.txt` → `d.txt` on `feat`; digest stable across an unrelated-base rebase (`assert.equal`), different when the content of `d.txt` then changes (`assert.notEqual`).
  - `prDiffDigest: null for a malformed sha without spawning git, and null when the diff exceeds maxBytes`: `assert.equal(await prDiffDigest(repo, "--output=x", head), null)`; `assert.equal(await prDiffDigest(repo, "nothex", head), null)`; `assert.equal(await prDiffDigest(repo, mb, head, { maxBytes: 1 }), null)`.
  In `test/engine/status.test.mjs` add `policyDigest: full sha256 whose first 12 hex is policyFingerprint, and it changes with the rubric and the preset`: reuse the L16 test's setup (golden rubric file, `REVIEW_LOOP_CONFIG`), assert `policyDigest()` equals `crypto.createHash("sha256").update(input).digest("hex")` for the same pinned input and `policyDigest().slice(0, 12) === policyFingerprint()`; then edit the rubric and again change the preset and assert `policyDigest()` differs each time. Import `policyDigest` alongside `policyFingerprint`. Add `reusePolicyDigest: includes the exact version, so a patch release changes it` asserting `reusePolicyDigest("2.0.0") !== reusePolicyDigest("2.0.1")`, both match `/^[0-9a-f]{64}$/`, and neither equals `policyDigest()`.
- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/engine/git.test.mjs test/engine/status.test.mjs`
Expected: the five new tests FAIL (`prDiffDigest is not a function` / `policyDigest is not a function`); every other test passes.

- [ ] **Step 3: Implement `prDiffDigest`** in `git.mjs`. Accept `mergeBase` and `head` only when both match `/^[0-9a-f]{40}([0-9a-f]{64})?$/`... use exactly `/^[0-9a-f]{40}([0-9a-f]{24})?$/` (the pattern `round.mjs` uses for object ids); otherwise return `null` before spawning anything. Hash the stdout of `git diff <mergeBase> <head> --binary --full-index --no-color --no-ext-diff --no-textconv --no-renames --ignore-submodules=none --submodule=short --` (the last two make a changed submodule commit part of the digest even under `diff.ignoreSubmodules=all`; pinned by the test "prDiffDigest: a gitlink change is never hidden by diff.ignoreSubmodules") with `streamHash("git", args, { cwd: root, maxBytes: opts.maxBytes ?? LIMITS.diffBytes, timeoutMs: 60_000 })` and return `.sha256`. Catch `ReviewLoopError` (any code) and return `null`; rethrow anything else. Put this comment on the function: `// Config or attribute drift between two rounds can only change the text, i.e. produce a mismatch: it fails closed.`
- [ ] **Step 4: Implement `policyDigest`** in `status.mjs`: move the existing hash input construction out of `policyFingerprint` unchanged (rubric text or `"<unreadable>"`, preset, `(PASS_TENTHS / 10).toFixed(1)`, `review-loop <major.minor>`, joined with `"\0"`), return the full 64-hex digest; `policyFingerprint()` returns `policyDigest().slice(0, 12)`. Add `reusePolicyDigest(version = PACKAGE_VERSION)` returning `sha256hex(policyDigest() + "\0" + version)` (the exact version, unlike the status fingerprint's `major.minor`; the reuse binding uses this one, so any release forces one normal review). Export all three; import `PACKAGE_VERSION` from `events.mjs` as `status.mjs` already does.
- [ ] **Step 5: Run to verify they pass**

Run: `node --test test/engine/git.test.mjs test/engine/status.test.mjs`
Expected: all pass, exit 0 (including the untouched L16 golden test, which pins `policyFingerprint`).

- [ ] **Step 6: Gate** — `node --test test/contract/no-any.test.mjs test/contract/codes.test.mjs` → exit 0. Commit: `git add plugin/engine/lib/git.mjs plugin/engine/lib/status.mjs test/engine/git.test.mjs test/engine/status.test.mjs && git commit -m "Add prDiffDigest and policyDigest for PR review reuse"` (plus the attribution trailers).

---

### Task 2: The `reviewedBinding` record field and its transitions

**Files:**
- Modify: `plugin/engine/lib/state.mjs` (`newRecord` ~l.194, `hydrateRecord` ~l.246, `isRecord` ~l.138)
- Modify: `plugin/engine/lib/policy.mjs` (`resetIfNewLoop` l.116, `applyRoundResult` l.161, `applyDecision` l.252)
- Test: `test/engine/reuse.test.mjs` (new; group `state:`)

**Interfaces:**
- Produces: `rec.reviewedBinding: null | { fingerprint: string, diff: string, policy: string }` (`diff`, `policy` are 64 lowercase hex). `applyRoundResult(rec, scored, findings, fingerprint, meta)` where `meta` gains optional `diff?: string | null` and `policy?: string | null`.

- [ ] **Step 1: Write failing tests** in new `test/engine/reuse.test.mjs` (import `newRecord`, `hydrateRecord`, `isRecord` from `state.mjs`; `applyRoundResult`, `applyDecision`, `resetIfNewLoop`, `awaitHuman` from `policy.mjs`; `scoreFindings` from `scoring.mjs`; `unvaluedTriage` equivalent: copy the `round` helper at `test/engine/state-policy.test.mjs:50` and the triage helper it uses). A `PR` identity constant: `{ kind: "branch", baseRepo: "o/r", baseBranch: "main", headRepo: "o/r", headBranch: "feat" }`; `D = "d".repeat(64)`, `P = "e".repeat(64)`. Tests:
  - `state: newRecord has a null binding; hydrateRecord fills it; isRecord accepts null, absent and an exact binding`.
  - `state: isRecord rejects a binding with a short digest, an uppercase digest, an extra key or a non-string fingerprint`.
  - `state: a scored pass records the binding; a pass with no digest records null`: pass with `meta = { context, triage, diff: D, policy: P }` → `rec.reviewedBinding` deep-equals `{ fingerprint: "fp", diff: D, policy: P }`; a second record passed with `diff: null` → `null`.
  - `state: accept and override clear the binding; resetIfNewLoop clears it`: put a record in `awaiting_human` (via `awaitHuman(rec, "checkpoint", {}, "fp", "default")`) with a binding set, `applyDecision(rec, "accept", "fp", "default")` → `null`; same for `"override"`; and a passed record with a binding, `resetIfNewLoop(rec, "other-fp", "default")` → `null`.
- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/engine/reuse.test.mjs`
Expected: 4 FAIL (binding undefined / not validated).

- [ ] **Step 3: Implement.** `newRecord`: add `reviewedBinding: /** @type {null | { fingerprint: string, diff: string, policy: string }} */ (null),` next to `reviewedContext`. `hydrateRecord`: `rec.reviewedBinding ??= null;`. `isRecord`: add `(v.reviewedBinding === undefined || v.reviewedBinding === null || isBinding(v.reviewedBinding)) &&` beside the `reviewedContext` check, with a local `isBinding(b)` requiring an object with exactly the keys `fingerprint` (string), `diff` and `policy` (each `/^[0-9a-f]{64}$/`). `applyRoundResult`: extend the `meta` JSDoc type with `diff?: string | null, policy?: string | null`; inside `if (scored.pass)` set `rec.reviewedBinding = meta.diff && meta.policy ? { fingerprint, diff: meta.diff, policy: meta.policy } : null;`. `applyDecision` `case "accept": case "override":` add `rec.reviewedBinding = null;` after `rec.reviewedContext = currentContext;`. `resetIfNewLoop`: add `reviewedBinding: null,` to the `Object.assign` object.
- [ ] **Step 4: Run to verify they pass, plus regressions**

Run: `node --test test/engine/reuse.test.mjs test/engine/state-policy.test.mjs test/engine/state-compat.test.mjs`
Expected: all pass, exit 0 (the committed 1.1.0 record and the old-reader tests still pass: the field is additive).

- [ ] **Step 5: Commit** `git add plugin/engine/lib/state.mjs plugin/engine/lib/policy.mjs test/engine/reuse.test.mjs && git commit -m "Record the reviewed binding on a scored PR pass"`.

---

### Task 3: The pure decision module

**Files:**
- Create: `plugin/engine/lib/reuse.mjs`
- Test: `test/engine/reuse.test.mjs` (group `decide:`)

**Interfaces:**
- Consumes: the Task 2 record shape.
- Produces (exact names used by Tasks 4 and 6): `REUSE_WHY`, `BINDING_FIELDS`, `isReuseCandidate(identity, rec, fingerprint): boolean`, `decideReuse(rec, current): { reuse: true } | { reuse: false, why: string }`, `carryForward(rec, fingerprint): void`.

- [ ] **Step 1: Write failing tests** (group `decide:` in `reuse.test.mjs`). Build a valid base: a record with `status: "passed"`, `reviewedFingerprint: "old"`, `reviewedContext: "ctxA"`, `reviewedBinding: { fingerprint: "old", diff: D, policy: P }`, and `current = { fingerprint: "new", diff: D, context: "ctxA", policy: P }`.
  - `decide: the reuse row and one row per REUSE_WHY value`: `decideReuse(base, current)` deep-equals `{ reuse: true }`; rows for `no_binding` (status `needs_fixes`; binding `null`; binding fingerprint `"x"`), `digest_unavailable` (`current.diff = null`), `diff_changed`, `context_changed`, `policy_changed`; the test also asserts `new Set(rowsCovered)` equals `new Set(REUSE_WHY)` so a value without a row fails.
  - `decide: every BINDING_FIELDS field, changed alone, declines`: a map `{ diff: "diff_changed", policy: "policy_changed" }` in the test; first `assert.deepEqual(Object.keys(map).sort(), [...BINDING_FIELDS].sort())` (fails when a field is added to `BINDING_FIELDS` without a comparison and a mapping), then mutate each field of `current` alone and assert the mapped `why`.
  - `decide: isReuseCandidate needs a branch identity, status passed and a different fingerprint`: four asserts (true case; spec identity; `status: "overridden"`; equal fingerprint).
  - `decide: carryForward re-binds the fingerprints and keeps diff, policy, context, round and history`.
- [ ] **Step 2: Run to verify they fail**

Run: `node --test test/engine/reuse.test.mjs --test-name-pattern "decide:"`
Expected: FAIL, `Cannot find module .../lib/reuse.mjs`.

- [ ] **Step 3: Implement `reuse.mjs`.** It imports nothing from other engine modules (it is imported by `codes.mjs`; an import back would be a cycle). The decision order is load-bearing (the first failing check names the reason), so this body is given:

```js
export const REUSE_WHY = Object.freeze(["no_binding", "digest_unavailable", "diff_changed", "context_changed", "policy_changed"]);
export const BINDING_FIELDS = Object.freeze(["diff", "policy"]);

/**
 * @param {{ kind: string }} identity
 * @param {{ status: string, reviewedFingerprint: string | null }} rec
 * @param {string} fingerprint
 */
export function isReuseCandidate(identity, rec, fingerprint) {
  return identity.kind === "branch" && rec.status === "passed" && rec.reviewedFingerprint !== fingerprint;
}

/**
 * @param {{ status: string, reviewedFingerprint: string | null, reviewedContext: string | null, reviewedBinding?: { fingerprint: string, diff: string, policy: string } | null }} rec
 * @param {{ fingerprint: string, diff: string | null, context: string, policy: string }} current
 * @returns {{ reuse: true } | { reuse: false, why: typeof REUSE_WHY[number] }}
 */
export function decideReuse(rec, current) {
  const b = rec.reviewedBinding;
  if (rec.status !== "passed" || !b || b.fingerprint !== rec.reviewedFingerprint) return { reuse: false, why: "no_binding" };
  if (current.diff === null) return { reuse: false, why: "digest_unavailable" };
  if (b.diff !== current.diff) return { reuse: false, why: "diff_changed" };
  if (rec.reviewedContext !== current.context) return { reuse: false, why: "context_changed" };
  if (b.policy !== current.policy) return { reuse: false, why: "policy_changed" };
  return { reuse: true };
}
```

`carryForward(rec, fingerprint)` sets `rec.reviewedFingerprint`, `rec.fingerprint` and `rec.reviewedBinding.fingerprint` to `fingerprint` (the binding must be non-null; throw `ReviewLoopError`-free plain `Error("carryForward needs a binding")` otherwise: it is unreachable after `decideReuse`).
- [ ] **Step 4: Run to verify they pass**

Run: `node --test test/engine/reuse.test.mjs`
Expected: all `state:` and `decide:` tests pass, exit 0.

- [ ] **Step 5: Commit** `git add plugin/engine/lib/reuse.mjs test/engine/reuse.test.mjs && git commit -m "Add the pure PR review reuse decision"`.

---

### Task 4: Wire reuse into the round, with production-path tests

**Files:**
- Modify: `plugin/engine/lib/round.mjs` (`Prepared` typedef ~l.67; `prepareBranch` return ~l.223)
- Modify: `plugin/engine/lib/codes.mjs` (`EVENT_CATALOG`, after `round.push`; imports)
- Modify: `plugin/engine/review-round.mjs` (imports; `cmdRun` between `roundContext = context;` and `resetIfNewLoop(...)`; the `applyRoundResult` call ~l.301)
- Modify: `test/engine/helpers.mjs`, `test/engine/e2e.test.mjs` (extract `makeStubPlugin`)
- Create: `test/engine/reuse-round.test.mjs`
- Modify (generated): `docs/EVENTS.md`

**Interfaces:**
- Consumes: Tasks 1–3 (`prDiffDigest`, `policyDigest`, `isReuseCandidate`, `decideReuse`, `carryForward`, `REUSE_WHY`).
- Produces: `Prepared.diffDigest?: string | null`; event `round.reuse` (`code: "ok"`, `data: { kind: "pr", reused: 0 | 1, why: "reused" | REUSE_WHY[number] }`); run JSON field `reused: true` on a reuse only.

- [ ] **Step 1: Extract the stub plugin helper** (a refactor that adds a guard; no test removed). Move `setupStubPlugin` from `test/engine/e2e.test.mjs` to `test/engine/helpers.mjs` as `export function makeStubPlugin(realBase = REAL_BASE)` where `REAL_BASE = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "fixtures", "fake-codex-plugin")`, and make `e2e.test.mjs` import it. The helper is now shared and forwards the copied plugin to a spawned companion, so it must stay inside accepted risks AR-1/AR-2 (`.claude/review-context.md`): read the companion's usage line from the **source** fixture, before copying, with the guarded reader: `readFixture(realBase, version, "scripts", "codex-companion.mjs")` (it lstats every component, refuses links, bounds the size) instead of `fs.readFileSync` on the copy; the copy itself is still made with `fs.cpSync` and the stub written over it as today. Add to `test/contract/fixture-guard.test.mjs` the test `fixture guard: makeStubPlugin refuses a symlinked companion fixture and copies nothing`: build a temp `realBase/<version>/scripts/codex-companion.mjs` as a symlink to a sentinel file outside (reuse the file's `sentinel()` helper), `assert.throws(() => makeStubPlugin(realBase), /symlinks are never followed/)`, and assert the sentinel is unchanged. Run: `node --test test/contract/fixture-guard.test.mjs test/engine/e2e.test.mjs` → Expected: exit 0, `# fail 0`, the e2e pass count unchanged from before the move (record it first with `node --test test/engine/e2e.test.mjs`).
- [ ] **Step 2: Write the failing production-path tests** in `test/engine/reuse-round.test.mjs`. Harness (copy the shape from `e2e.test.mjs`: `beforeEach` makes a state dir, a pin dir with `out.json`/`log.jsonl`, `env` with `REVIEW_LOOP_STATE_DIR`, `REVIEW_LOOP_PLUGIN_BASE: makeStubPlugin()`, `REVIEW_LOOP_PIN_FILE`, `STUB_OUT`, `STUB_LOG`, `CLAUDE_SESSION_ID`; `cli(args)` spawns `plugin/engine/review-round.mjs`; run `cli(["repin"])` once; `respond([])` writes an approve with no findings). Add: a `gh` fake via `makeFakeBin(binDir, "gh", map)` with `binDir` first on `env.PATH`; `ghMap(head, base)` returning `{ "api repos/o/r/git/ref/heads/feat --jq .object.sha": { stdout: head }, "api repos/o/r/git/ref/heads/main --jq .object.sha": { stdout: base }, "*": { stdout: "{}" } }`; `statusPosts()` filtering the fake's log for argv starting `["api", "-X", "POST"]`; `reuseEvents()` reading `events.jsonl` lines with `event === "round.reuse"`. A PR fixture builder: repo on branch `feat` with `a.txt` changed on top of `main`'s `a.txt`,`b.txt`; the marker is written in-process with `writeMarker(PR, { source: "test", projectRoot: repo, session: "s" })` after setting `process.env.REVIEW_LOOP_STATE_DIR = env.REVIEW_LOOP_STATE_DIR` (`stateRoot()` reads it at call time); the key is `identityKey(PR)`; a round is `cli(["run", "--key", key])`. Helper `rebase(repo, mutateMain)` commits `mutateMain` on `main`, checks out `feat` and `git rebase main`, then re-points the fake `gh` (`gh.set(ghMap(newHead, newBase))`) so GitHub reports the rebased head. Gotcha comment at the helper: `prepareBranch` pages `head_diverged` unless GitHub's head is the local head or an ancestor of it, so the fake must report the rebased head. Tests (names exact; each asserts the stub-call count via `stubCalls().length`):
  1. `reuse: a rebased, force-pushed PR with an unchanged diff passes without calling Codex, re-binds the record, and posts the status on the new head`: round 1 passes (exit 0, one stub call); rebase onto an unrelated `c.txt`; round 2 → exit 0, `json.status === "passed"`, `json.reused === true`, stub calls still 1, `recordOf(key).reviewedFingerprint === "<newHead>:<newBase>"`, exactly one new status POST whose argv contains `repos/o/r/statuses/<newHead>` and `state=success`, one `round.reuse` event `{ reused: 1, why: "reused", kind: "pr" }`, and `isClearedAt(PR, "<newHead>:<newBase>", "default")` true (import from `state.mjs`). A third `run` on the same head → exit 0, no second POST and no second `round.reuse` event (equal-fingerprint early return).
  2. Declines — each is its own test that runs round 1, changes something, runs round 2, then asserts exit 0 or 10 per the stub's response (stub approves), **stub calls === 2**, and the event `{ reused: 0, why }`: `reuse declined (diff_changed): a one-character edit reviews again`; `reuse declined (diff_changed): a whitespace-only edit reviews again`; `reuse declined (diff_changed): the base changed a PR-touched file`; `reuse declined (diff_changed): a mode-only change reviews again`; `reuse declined (context_changed): the base changed .claude/review-context.md` (commit a context file on `main`, then rebase); `reuse declined (policy_changed): the rubric changed` and `reuse declined (policy_changed): the preset changed` (write `REVIEW_LOOP_CONFIG` JSON between rounds: a rubric file path, or `"preset": "balanced"`; pass `REVIEW_LOOP_CONFIG` in `env`); `reuse declined (policy_changed): a release with a different patch version reviews again` (copy `plugin/` with `fs.cpSync` to a temp dir, bump only the patch in the copy's `.claude-plugin/plugin.json`, and run round 2 with the copy's `engine/review-round.mjs` and the same `env`: Codex is called, event `why: "policy_changed"`); `reuse declined (no_binding): an overridden record that still carries a binding` (after round 1 edit the record file: `status: "overridden"`, keep the binding); `reuse declined (no_binding): an accepted record reviews again` (after round 1 edit the record file to the state `applyDecision` leaves for `accept`: `status: "overridden"` and `reviewedBinding: null`; stub calls === 2 and zero `round.reuse` events, since reuse is not considered for a record that is not passed); `reuse declined (no_binding): a legacy record without a binding` (delete `reviewedBinding` from the record file); `reuse declined (no_binding): a binding whose fingerprint differs from the reviewed one` (set `reviewedBinding.fingerprint` to 40 `f`s plus `:` plus 40 `f`s); `reuse declined (digest_unavailable): a diff over the size bound reviews again` (commit a >64 MiB... no: make `prDiffDigest` return null without a huge file by setting the test-only env `REVIEW_LOOP_TEST_SEAMS=1` + `REVIEW_LOOP_TEST_DIFF_MAX_BYTES=1`, which `prDiffDigest` honors via `opts.maxBytes` read in `prepareBranch`) — see Step 3's seam.
  3. Controls: `reuse: a drifted Codex plugin pin does not block a reuse, and still pages a round that needs Codex` (after round 1 append a line to a file under `scripts/` inside the stub plugin copy `env.REVIEW_LOOP_PLUGIN_BASE/<version>`; rebase with an unchanged diff → exit 0, `reused: true`, stub calls still 1; then edit `a.txt` on `feat`, force-push in the fake `gh`, run → exit 40 with `awaiting.reason === "plugin_pin"` and stub calls still 1); `reuse unchanged: a policy change with an unchanged fingerprint still returns the existing pass` (rubric edited, no rebase → exit 0, `status: "passed"`, stub calls 1, zero `round.reuse` events); `reuse unchanged: an unpushed rebase pages head_diverged without a Codex call or a round.reuse event` (rebase but leave the fake `gh` reporting the old head → exit 22, stub calls 1, zero events); `reuse: squashed commits with the same net diff reuse the pass` (round 1 on two commits editing `a.txt` then `a.txt` back to the final content; squash with `git reset --soft main && git commit`; GitHub reports the squashed head; round 2 reuses); `reuse: a failed status post still re-binds the record and logs status_post_failed` (after round 1 set the fake `gh` map's `"*"` to `{ code: 1, stderr: "boom" }` while keeping the two ref keys; round 2 exits 0 with `reused: true`, the record carries the new fingerprint, and `events.jsonl` has a `hook.error` with `code: "status_post_failed"`).
- [ ] **Step 3: Implement.**
  - `round.mjs`: add `diffDigest?: string | null` to the `Prepared` typedef's non-`nothing` arm; in `prepareBranch` return `diffDigest: await prDiffDigest(root, mb, head, { maxBytes: testDiffMax() })` where `testDiffMax()` is a local function returning `Number(process.env.REVIEW_LOOP_TEST_DIFF_MAX_BYTES)` only when `process.env.REVIEW_LOOP_TEST_SEAMS === "1"` and the value is a positive integer, else `undefined` (the repo's seams are always gated on `REVIEW_LOOP_TEST_SEAMS=1`). Import `prDiffDigest` from `git.mjs`. The test passes both env vars in `cli(args, extraEnv)`.
  - `codes.mjs`: `import { REUSE_WHY } from "./reuse.mjs";` and after `"round.push"` add `"round.reuse": { sources: ["round"], data: { kind: oneOf(["pr"]), reused: int(0, 1), why: oneOf(["reused", ...REUSE_WHY]) } },`.
  - `review-round.mjs`: import `reusePolicyDigest` (with `postVerdict`) and `{ isReuseCandidate, decideReuse, carryForward }`. Directly after `roundContext = context;` add `const policy = reusePolicyDigest();` (computed once so the value compared and the value recorded are the same) and the reuse step with this gotcha comment on top: `// Must run BEFORE resetIfNewLoop: it turns a terminal record with a new fingerprint into "pending", so a check after it never sees "passed".` The step: if `isReuseCandidate(identity, rec, prep.fingerprint)`: `const verdict = decideReuse(rec, { fingerprint: prep.fingerprint, diff: prep.diffDigest ?? null, context: contextTag, policy });` on `verdict.reuse`: `carryForward(rec, prep.fingerprint); writeRecord(rec);` then `await postBranchStatus(identity, key, prep.fingerprint, prep.projectRoot, "success", \`review-loop passed vs ${identity.baseBranch} (diff unchanged since review)\`);` then a local `reuseEvent(key, 1, "reused")`, `clearMarker(key, identity)`, and `return out({ ...base, status: rec.status, round: rec.round, reused: true, coveredScope: prep.coveredScope }, EXIT.PASS);`. On a decline call `reuseEvent(key, 0, verdict.why)` and fall through. `reuseEvent` calls `emitEvent({ source: "round", event: "round.reuse", code: "ok", artifact_key: key, session_id: SESSION, data: { kind: "pr", reused, why } })`, and on a `false` return writes the stderr line `review-loop: event_write_failed ...` exactly like `reportQuarantined` does. At the `applyRoundResult` call add `diff: prep.diffDigest ?? null, policy` to the `meta` object.
  - Regenerate the table: `node scripts/gen-readme-tables.mjs` (writes `docs/EVENTS.md`).
- [ ] **Step 4: Run to verify they pass**

Run: `node --test test/engine/reuse-round.test.mjs test/engine/reuse.test.mjs test/engine/e2e.test.mjs test/contract/codes.test.mjs test/contract/events.test.mjs test/contract/readme.test.mjs`
Expected: all pass, exit 0. Then `npm run docs:check` → `troubleshooting tables are current`, exit 0.

- [ ] **Step 5: Gate (boundary and content)** — `node --test test/contract/no-any.test.mjs test/contract/content-discipline.test.mjs` → exit 0 (the new event line holds no sha, digest or path). Commit: `git add plugin test docs/EVENTS.md && git commit -m "Reuse a passed PR review when the diff, context and policy are unchanged"`.

---

### Task 5: Documentation and pinned statements

**Files:**
- Modify: `docs/SECURITY.md` (new subsection `## What a reused pass covers` before `## Outside the gated interfaces`)
- Modify: `plugin/skills/review-loop/SKILL.md` (one paragraph under the exit-0 row's PR instructions)
- Modify: `CLAUDE.md` (Layout rows for `lib/reuse.mjs`, `reuse.test.mjs`, `reuse-round.test.mjs`; one Invariants bullet)
- Test: `test/contract/readme.test.mjs`, `test/contract/skill.test.mjs`

- [ ] **Step 1: Write failing pins.** In `readme.test.mjs` add `docs/SECURITY.md states what a reused pass binds and what it does not` asserting `SECURITY.includes` each of these exact sentences (flattened as the neighboring SECURITY tests do): `A reused pass is bound to the PR diff's sha256, the review context, the review policy with the exact review-loop version, and a scored pass.` and `A reused pass does not re-review code outside the diff, so a rebase can change what the reviewer would have read.` In `skill.test.mjs` add `the skill tells the agent a passed result with reused: true needs no further action` asserting the SKILL text includes `` `reused: true` `` and `needs no further action`.
- [ ] **Step 2: Run to verify they fail** — `node --test test/contract/readme.test.mjs test/contract/skill.test.mjs` → 2 new FAIL.
- [ ] **Step 3: Write the docs.** SECURITY.md: the two sentences above plus a short list of what is not bound (Codex model and effort, commit messages, head ancestry), mirroring the spec's D2 "Not bound" bullets, and one sentence that the equal-fingerprint path is unchanged. SKILL.md: under the exit-0 row add: "A PR result with `reused: true` re-used an earlier pass because the diff, review context and policy are unchanged; it needs no further action beyond the usual push." CLAUDE.md: Layout rows, and one bullet under Invariants: reuse binding `reviewedBinding {fingerprint, diff, policy}`, the order gotcha (before `resetIfNewLoop`), that `overridden`/accepted never reuse, `round.reuse` carries an enum and a flag only, and the nine sabotage row ids.
- [ ] **Step 4: Run to verify** — `node --test test/contract/readme.test.mjs test/contract/skill.test.mjs && npm run docs:check && npm run content-gate` → exit 0 each (content-gate prints `content-gate: ok`).
- [ ] **Step 5: Commit** `git add docs CLAUDE.md plugin/skills test/contract && git commit -m "Document PR review reuse"`.

---

### Task 6: Sabotage rows

**Files:**
- Modify: `scripts/sabotage-registry.mjs` (append 9 rows)
- Modify: `.github/workflows/sabotage.yml` (both `paths` lists: add `plugin/engine/lib/reuse.mjs`, `plugin/engine/lib/round.mjs` if absent, `test/engine/reuse.test.mjs`, `test/engine/reuse-round.test.mjs`; already present: `review-round.mjs`, `policy.mjs`)
- Test: `test/contract/sabotage-registry.test.mjs` (existing; it fails until both lists are complete)

Each row's `find` must match exactly once in its `file`; if the implementer's wording differs from the line quoted here, change the `find` to the real line (never the code to the `find`). Rows (id → file → break → `test`/`expect` literal substring of the test name):

| id | file | break | test file | expect |
|---|---|---|---|---|
| `reuse-requires-diff` | `plugin/engine/lib/reuse.mjs` | `if (b.diff !== current.diff) return` → `if (false) return` | `test/engine/reuse-round.test.mjs` | `reuse declined (diff_changed): a one-character edit reviews again` |
| `reuse-requires-context` | `reuse.mjs` | `if (rec.reviewedContext !== current.context) return` → `if (false) return` | `reuse-round.test.mjs` | `reuse declined (context_changed): the base changed .claude/review-context.md` |
| `reuse-requires-policy` | `reuse.mjs` | `if (b.policy !== current.policy) return` → `if (false) return` | `reuse-round.test.mjs` | `reuse declined (policy_changed): the rubric changed` |
| `reuse-passed-only` | `reuse.mjs` | `if (rec.status !== "passed" \|\| !b` → `if (!b` | `reuse-round.test.mjs` | `reuse declined (no_binding): an overridden record that still carries a binding` |
| `reuse-binding-fingerprint` | `reuse.mjs` | `\|\| b.fingerprint !== rec.reviewedFingerprint) return` → `) return` | `reuse-round.test.mjs` | `reuse declined (no_binding): a binding whose fingerprint differs from the reviewed one` |
| `reuse-status-new-head` | `plugin/engine/review-round.mjs` | `postBranchStatus(identity, key, prep.fingerprint, prep.projectRoot, "success", \`review-loop passed vs ${identity.baseBranch} (diff unchanged since review)\`` → first argument `${"0".repeat(40)}:x` (a wrong sha) | `reuse-round.test.mjs` | `reuse: a rebased, force-pushed PR with an unchanged diff passes without calling Codex` |
| `reuse-before-reset` | `review-round.mjs` | `if (isReuseCandidate(identity, rec, prep.fingerprint)) {` → `if ((resetIfNewLoop(rec, prep.fingerprint, contextTag, checkpointRounds), isReuseCandidate(identity, rec, prep.fingerprint))) {` | `reuse-round.test.mjs` | `reuse: a rebased, force-pushed PR with an unchanged diff passes without calling Codex` |
| `reuse-override-clears-binding` | `plugin/engine/lib/policy.mjs` | the `rec.reviewedBinding = null;` line in the accept/override case → `` (remove) | `test/engine/reuse.test.mjs` | `state: accept and override clear the binding` |
| `reuse-pass-records-binding` | `policy.mjs` | `rec.reviewedBinding = meta.diff && meta.policy ? {` → `rec.reviewedBinding = false ? {` | `reuse.test.mjs` | `state: a scored pass records the binding` |

(Escape the quotes and backticks per the registry's string style: the file uses double-quoted JS strings with `\"` and `\n`.)

- [ ] **Step 1: Add the rows and both `paths` entries.** Run: `node --test test/contract/sabotage-registry.test.mjs` → Expected: exit 0 (it fails first if an entry is missing from either list, or a `find` is stale).
- [ ] **Step 2: Run every row** (nothing else may run the tests meanwhile; this edits guarded files in place and restores them):

Run: `for id in reuse-requires-diff reuse-requires-context reuse-requires-policy reuse-passed-only reuse-binding-fingerprint reuse-status-new-head reuse-before-reset reuse-override-clears-binding reuse-pass-records-binding; do TZ=America/Los_Angeles node scripts/sabotage.mjs --only $id || echo "ROW FAILED: $id"; done`
Expected: each row prints its red result for the named test and restores; no `ROW FAILED` line; `git status --short` shows only the files this plan changed (no leftover sabotage). A row that prints `STAYED_GREEN` means its named test does not fail with the break: fix the test (not the row) until it is red.

- [ ] **Step 3: Commit** `git add scripts/sabotage-registry.mjs .github/workflows/sabotage.yml && git commit -m "Add sabotage rows for PR review reuse"`.

---

### Task 7: Final gates, review and PR

- [ ] **Step 1: Full gates.** `npm test; echo "exit=$?"` → Expected: `# fail 0` and `exit=0` (a single timing-flaky test from issue #38 may fail once: re-run only that file; do not skip it). `npm run docs:check` and `npm run content-gate` → exit 0.
- [ ] **Step 2: Review loops.** Run the implementation review (`node "$RR" run --kind impl --path "$PWD"`) and fix blocking findings per the `review-loop:review-loop` skill, committing fixes; re-run until it passes. (`$RR` is the installed engine path the Stop hook prints.)
- [ ] **Step 3: PR, in the gate's own order (nothing is pushed before the PR review passes).** (a) Attempt the PR creation once through the GitHub MCP/app, or from a script that builds the CLI command from parts (`const G = "g" + "h"`), never typing the literal: the PR gate denies it and records the PR marker. (b) Run the PR review loop: `node "$RR" run --key <key>` (the key is printed in the denial), fixing blocking findings per the `review-loop:review-loop` skill until it passes. (c) `node "$RR" push --key <key>` (the one push of the reviewed head), then retry the PR creation. The PR body must state: what changed (one paragraph); the evidence table from the spec; that no re-pin page appears (the pin covers the Codex plugin, which this PR does not touch); that no existing passed review goes stale (rubric, review context and the `policyFingerprint()` value are unchanged; old records carry no binding so each PR's first rebase after upgrading gets a normal review); the three sabotage commands; and the Test plan with the Step 1 outputs. Add the PR footer from the session's attribution reminder. Do not merge (the owner merges).
- [ ] **Step 4: Gate.** `gh`-free check that nothing is left behind: `git status --short` is empty and `git log --oneline origin/main..HEAD` lists the Task 1–6 commits.
