import { test } from "node:test";
import assert from "node:assert/strict";
import { newRecord, hydrateRecord, isRecord } from "../../plugin/engine/lib/state.mjs";
import { applyRoundResult, applyDecision, resetIfNewLoop, awaitHuman } from "../../plugin/engine/lib/policy.mjs";
import { scoreFindings } from "../../plugin/engine/lib/scoring.mjs";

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
