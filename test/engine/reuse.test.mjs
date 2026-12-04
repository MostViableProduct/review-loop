import { test } from "node:test";
import assert from "node:assert/strict";
import { newRecord, hydrateRecord, isRecord } from "../../plugin/engine/lib/state.mjs";
import { applyRoundResult, applyDecision, resetIfNewLoop, awaitHuman } from "../../plugin/engine/lib/policy.mjs";
import { scoreFindings } from "../../plugin/engine/lib/scoring.mjs";
import { REUSE_WHY, BINDING_FIELDS, isReuseCandidate, decideReuse, carryForward } from "../../plugin/engine/lib/reuse.mjs";

const PR = { kind: "branch", baseRepo: "o/r", baseBranch: "main", headRepo: "o/r", headBranch: "feat" };
const D = "d".repeat(64);
const P = "e".repeat(64);

const unvaluedTriage = (/** @type {unknown[]} */ findings) => ({ blocking: findings.length, advisory: 0, unvalued: findings.length, why: { critical: 0, unvalued: findings.length, accepted_risk: 0, money_data_security: 0, repeat_class: 0, realistic: 0, low_value: 0 }, likelihoods: findings.map(() => null) });
const round = (rec, findings, fp = "fp", context = "default", extra = {}) => applyRoundResult(rec, scoreFindings(findings), findings, fp, { context, triage: unvaluedTriage(findings), ...extra });

test("state: newRecord has a null binding; hydrateRecord fills it; isRecord accepts null, absent and an exact binding", () => {
  const rec = newRecord(PR);
  assert.equal(rec.reviewedBinding, null);
  assert.equal(isRecord(rec), true, "null");

  const old = JSON.parse(JSON.stringify(rec));
  delete old.reviewedBinding;
  assert.equal(isRecord(old), true, "absent: a record an older engine wrote");
  assert.equal(hydrateRecord(old).reviewedBinding, null);

  const bound = { ...JSON.parse(JSON.stringify(rec)), reviewedBinding: { fingerprint: "fp", diff: D, policy: P } };
  assert.equal(isRecord(bound), true, "an exact binding");
});

test("state: isRecord rejects a binding with a short digest, an uppercase digest, an extra key or a non-string fingerprint", () => {
  const base = JSON.parse(JSON.stringify(newRecord(PR)));
  const good = { fingerprint: "fp", diff: D, policy: P };
  assert.equal(isRecord({ ...base, reviewedBinding: good }), true, "control");
  for (const bad of [
    { ...good, diff: "d".repeat(63) },
    { ...good, policy: "E".repeat(64) },
    { ...good, extra: 1 },
    { ...good, fingerprint: 7 },
    { diff: D, policy: P },
    "x"
  ]) {
    assert.equal(isRecord({ ...base, reviewedBinding: bad }), false, JSON.stringify(bad));
  }
});

test("state: a scored pass records the binding; a pass with no digest records null", () => {
  const rec = newRecord(PR);
  round(rec, [], "fp", "default", { diff: D, policy: P });
  assert.equal(rec.status, "passed");
  assert.deepEqual(rec.reviewedBinding, { fingerprint: "fp", diff: D, policy: P });

  const none = newRecord(PR);
  round(none, [], "fp", "default", { diff: null, policy: P });
  assert.equal(none.status, "passed");
  assert.equal(none.reviewedBinding, null);

  const absent = newRecord(PR);
  round(absent, []);
  assert.equal(absent.reviewedBinding, null);
});

test("state: accept and override clear the binding; resetIfNewLoop clears it", () => {
  // "override" is an option of plugin_pin and criss_cross, not of checkpoint.
  for (const [option, reason] of [["accept", "checkpoint"], ["override", "plugin_pin"]]) {
    const rec = newRecord(PR);
    awaitHuman(rec, reason, {}, "fp", "default");
    rec.reviewedBinding = { fingerprint: "fp", diff: D, policy: P };
    applyDecision(rec, option, "fp", "default");
    assert.equal(rec.status, "overridden", option);
    assert.equal(rec.reviewedBinding, null, option);
  }

  const rec = newRecord(PR);
  round(rec, [], "fp", "default", { diff: D, policy: P });
  assert.notEqual(rec.reviewedBinding, null, "control");
  assert.equal(resetIfNewLoop(rec, "other-fp", "default"), true);
  assert.equal(rec.reviewedBinding, null);
});

const reusable = () => ({
  rec: { ...newRecord(PR), status: "passed", reviewedFingerprint: "old", reviewedContext: "ctxA", reviewedBinding: { fingerprint: "old", diff: D, policy: P } },
  current: { fingerprint: "new", diff: D, context: "ctxA", policy: P }
});

test("decide: the reuse row and one row per REUSE_WHY value", () => {
  const covered = [];
  const base = reusable();
  assert.deepEqual(decideReuse(base.rec, base.current), { reuse: true });

  const declines = [
    ["no_binding", (r) => { r.rec.status = "needs_fixes"; }],
    ["no_binding", (r) => { r.rec.reviewedBinding = null; }],
    ["no_binding", (r) => { r.rec.reviewedBinding.fingerprint = "x"; }],
    ["digest_unavailable", (r) => { r.current.diff = null; }],
    ["diff_changed", (r) => { r.current.diff = "a".repeat(64); }],
    ["context_changed", (r) => { r.current.context = "ctxB"; }],
    ["policy_changed", (r) => { r.current.policy = "a".repeat(64); }]
  ];
  for (const [why, mutate] of declines) {
    const r = reusable();
    mutate(r);
    assert.deepEqual(decideReuse(r.rec, r.current), { reuse: false, why }, why);
    covered.push(why);
  }
  assert.deepEqual(new Set(covered), new Set(REUSE_WHY));
});

test("decide: the first failing check names the reason", () => {
  const r = reusable();
  r.rec.reviewedBinding = null;
  r.current.diff = null;
  assert.equal(decideReuse(r.rec, r.current).why, "no_binding");
  const s = reusable();
  s.current.diff = null;
  s.current.context = "ctxB";
  assert.equal(decideReuse(s.rec, s.current).why, "digest_unavailable");
  const t = reusable();
  t.current.diff = "a".repeat(64);
  t.current.context = "ctxB";
  t.current.policy = "a".repeat(64);
  assert.equal(decideReuse(t.rec, t.current).why, "diff_changed");
  const u = reusable();
  u.current.context = "ctxB";
  u.current.policy = "a".repeat(64);
  assert.equal(decideReuse(u.rec, u.current).why, "context_changed");
});

test("decide: every BINDING_FIELDS field, changed alone, declines", () => {
  const map = { diff: "diff_changed", policy: "policy_changed" };
  assert.deepEqual(Object.keys(map).sort(), [...BINDING_FIELDS].sort());
  for (const field of BINDING_FIELDS) {
    const { rec, current } = reusable();
    current[field] = "a".repeat(64);
    assert.deepEqual(decideReuse(rec, current), { reuse: false, why: map[field] }, field);
  }
});

test("decide: isReuseCandidate needs a branch identity, status passed and a different fingerprint", () => {
  const rec = { status: "passed", reviewedFingerprint: "old" };
  assert.equal(isReuseCandidate(PR, rec, "new"), true);
  assert.equal(isReuseCandidate({ kind: "spec" }, rec, "new"), false);
  assert.equal(isReuseCandidate(PR, { ...rec, status: "overridden" }, "new"), false);
  assert.equal(isReuseCandidate(PR, rec, "old"), false);
});

test("decide: carryForward re-binds the fingerprints and keeps diff, policy, context, round and history", () => {
  const { rec } = reusable();
  rec.fingerprint = "old";
  rec.round = 3;
  rec.history = [{ round: 1 }];
  const before = JSON.parse(JSON.stringify(rec));
  carryForward(rec, "new");
  assert.equal(rec.reviewedFingerprint, "new");
  assert.equal(rec.fingerprint, "new");
  assert.deepEqual(rec.reviewedBinding, { fingerprint: "new", diff: D, policy: P });
  assert.equal(rec.reviewedContext, "ctxA");
  assert.equal(rec.round, before.round);
  assert.deepEqual(rec.history, before.history);
  assert.equal(rec.status, "passed");
  assert.throws(() => carryForward({ ...rec, reviewedBinding: null }, "n"), /carryForward needs a binding/);
});
