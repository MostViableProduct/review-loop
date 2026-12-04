// Pure round/checkpoint/dispute logic. No I/O, so every paging path is unit-testable without Codex.
import { DEFAULT_CHECKPOINT_ROUNDS } from "./config.mjs";
import { ReviewLoopError } from "./errors.mjs";
import { parseDimensionTag } from "./scoring.mjs";
import { classKey } from "./value.mjs";

export const EXIT = Object.freeze({
  PASS: 0,
  NEEDS_FIXES: 10,
  CHECKPOINT: 20,
  STALL: 21,
  HUMAN: 22,
  OP_ERROR: 30,
  PIN: 40,
  BUSY: 50,
  SWEEP_INCOMPLETE: 60
});

/** The one option set offered at every checkpoint / stall (plan v4+). */
const CHECKPOINT_OPTIONS = ["continue", "more", "accept", "stop"];

export const OPTIONS = Object.freeze({
  checkpoint: CHECKPOINT_OPTIONS,
  stall: CHECKPOINT_OPTIONS,
  // No option is recommended: what still blocks is plausible, which the engine calls realistic (owner, 2026-10-11).
  diminishing_returns: ["continue", "accept", "stop"],
  dispute_deadlock: ["accept-finding", "waive", "stop"],
  plugin_pin: ["repin", "override", "stop"],
  criss_cross: ["merge", "override", "stop"],
  push_rejected: ["pull", "stop"],
  head_diverged: ["pull", "stop"]
});

export const OPTION_LABELS = Object.freeze({
  continue: "Continue until 9.2",
  more: "10 more rounds",
  accept: "Accept current score (logged override)",
  stop: "Stop — I'll take over",
  "accept-finding": "Accept the finding (Claude fixes it)",
  waive: "Waive it (logged override for this finding)",
  repin: "Show plugin diff and re-pin",
  override: "Override this artifact (logged)",
  merge: "Merge base into head (Claude does it, then the loop re-runs)",
  pull: "Pull remote changes and re-review (no force)"
});

/** Labels that differ on one page from OPTION_LABELS. */
const PAGE_LABELS = Object.freeze({
  diminishing_returns: Object.freeze({ accept: "Accept (logged override)", continue: "Keep fixing (the round limit stays)" })
});

/**
 * The rounds a loop runs before each checkpoint page: the interval its record was started with, else the default
 * (a record from before `checkpointRounds` existed has none, and keeps 10).
 * @param {{ meta?: Record<string, unknown> }} rec
 */
export function checkpointRoundsFor(rec) {
  const n = rec.meta?.checkpointRounds;
  return typeof n === "number" ? n : DEFAULT_CHECKPOINT_ROUNDS;
}

/** @param {string} reason @param {string} option @param {number} [rounds] the loop's checkpoint interval, for "more" */
export function optionLabel(reason, option, rounds = DEFAULT_CHECKPOINT_ROUNDS) {
  if (option === "more") return `${rounds} more rounds`;
  const page = /** @type {Readonly<Record<string, Readonly<Record<string, string>>>>} */ (PAGE_LABELS)[reason];
  return page?.[option] ?? OPTION_LABELS[/** @type {keyof typeof OPTION_LABELS} */ (option)] ?? option;
}

/** Failing rounds in a row, with only plausible, lower-stakes findings blocking, before the value page (spec D5). */
export const VALUE_PAGE_ROUNDS = 2;

/** The most finding classes a record keeps (spec D4): the most recently raised. */
export const CLASS_CAP = 50;

/** @param {string} reason */
export function exitForAwaiting(reason) {
  if (reason === "checkpoint") return EXIT.CHECKPOINT;
  if (reason === "stall" || reason === "diminishing_returns") return EXIT.STALL;
  if (reason === "plugin_pin") return EXIT.PIN;
  return EXIT.HUMAN;
}

/** @param {string} title */
function normTitle(title) {
  return (title ?? "")
    .replace(/^\s*\[[^\]]*\]\s*/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Same finding across rounds: same file (or both absent) and near-identical title.
 * @param {{ title: string, file?: string | null }} a
 * @param {{ title: string, file?: string | null }} b
 */
export function sameFinding(a, b) {
  if ((a.file ?? null) !== (b.file ?? null)) return false;
  const ta = normTitle(a.title);
  const tb = normTitle(b.title);
  if (ta === tb) return true;
  const wa = new Set(ta.split(" ").filter(Boolean));
  const wb = new Set(tb.split(" ").filter(Boolean));
  const inter = [...wa].filter((w) => wb.has(w)).length;
  const union = new Set([...wa, ...wb]).size;
  return union > 0 && inter / union >= 0.6;
}

/**
 * A new loop starts when the artifact, or the context it was reviewed under, changed after a terminal outcome.
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 * @param {string} fingerprint
 * @param {string} context the current contextDigest
 * @param {number} [rounds] the config's checkpoint interval; the new loop keeps it for its "more" answers too
 */
export function resetIfNewLoop(rec, fingerprint, context, rounds = DEFAULT_CHECKPOINT_ROUNDS) {
  const terminal = rec.status === "passed" || rec.status === "overridden" || rec.status === "stopped";
  if (terminal && (rec.reviewedFingerprint !== fingerprint || rec.reviewedContext !== context)) {
    rec.meta = { ...rec.meta, checkpointRounds: rounds };
    Object.assign(rec, {
      status: "pending",
      round: 0,
      mode: "capped",
      nextCheckpoint: rounds,
      uncappedStart: null,
      bestSumTenths: null,
      sinceImprovement: 0,
      sinceValue: 0,
      reviewedBinding: null,
      history: [],
      disputes: [],
      waivers: [],
      classes: [],
      awaiting: null,
      lastError: null,
      errorAttempts: 0
    });
    return true;
  }
  return false;
}

/**
 * @template {{ title: string, file?: string | null }} F
 * @param {F[]} findings
 * @param {Array<{ title: string, file?: string | null }>} waivers
 */
export function withoutWaived(findings, waivers) {
  return findings.filter((f) => !waivers.some((w) => sameFinding(f, w)));
}

/**
 * Fold one completed Codex round into the record and decide the next step.
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 * @param {{ pass: boolean, dimensions: Array<{ name: string, tenths: number }>, sum: number }} scored
 * @param {Array<{ title: string, file?: string | null, severity: string }>} findings the blocking findings, waivers removed
 * @param {string} fingerprint
 * @param {{ context: string, triage: import("./value.mjs").HistoryTriage, diff?: string | null, policy?: string | null }} meta
 *   the contextDigest the round was reviewed under, its triage counts, and the PR diff and policy digests a pass binds
 *   (null or absent: nothing to bind)
 * @returns {number} exit code
 */
export function applyRoundResult(rec, scored, findings, fingerprint, meta) {
  rec.round += 1;
  rec.fingerprint = fingerprint;
  rec.lastError = null;
  rec.errorAttempts = 0;
  const sumTenths = scored.dimensions.reduce((s, d) => s + d.tenths, 0);
  rec.history.push({
    round: rec.round,
    sumTenths,
    dims: Object.fromEntries(scored.dimensions.map((d) => [d.name, d.tenths])),
    // Every finding after waivers, as in 1.0.x: `findings` here holds only the blocking ones.
    findings: meta.triage.blocking + meta.triage.advisory,
    context: meta.context,
    triage: meta.triage,
    at: new Date().toISOString()
  });

  // A dispute Codex drops is resolved; one it re-raises twice needs a human. Only blocking findings count.
  rec.disputes = rec.disputes
    .map((d) => (findings.some((f) => sameFinding(f, d)) ? { ...d, raisedAgain: d.raisedAgain + 1 } : null))
    .filter((d) => d !== null);

  if (scored.pass) {
    rec.status = "passed";
    rec.reviewedFingerprint = fingerprint;
    rec.reviewedContext = meta.context;
    rec.reviewedBinding = meta.diff && meta.policy ? { fingerprint, diff: meta.diff, policy: meta.policy } : null;
    rec.awaiting = null;
    return EXIT.PASS;
  }

  // A round counts toward the value page only when what blocked is plausible and lower-stakes: no critical, no
  // malformed (unvalued) finding, no money/data/security finding, nothing on a real path. Those keep the loop fixing
  // and reach the owner through the checkpoint and stall pages.
  const t = meta.triage;
  const worthFixing = t.why.critical > 0 || t.unvalued > 0 || t.why.money_data_security > 0 || t.likelihoods.includes("real_path");
  rec.sinceValue = worthFixing ? 0 : rec.sinceValue + 1;

  const deadlock = rec.disputes.find((d) => d.raisedAgain >= 2);
  if (deadlock) return awaitHuman(rec, "dispute_deadlock", { title: deadlock.title, file: deadlock.file ?? null, class: deadlock.class ?? null }, fingerprint, meta.context);

  if (rec.mode === "uncapped") {
    if (rec.bestSumTenths === null || sumTenths > rec.bestSumTenths) {
      rec.bestSumTenths = sumTenths;
      rec.sinceImprovement = 0;
    } else {
      rec.sinceImprovement += 1;
    }
  }
  if (rec.sinceValue >= VALUE_PAGE_ROUNDS) return awaitHuman(rec, "diminishing_returns", { rounds: valueTable(rec) }, fingerprint, meta.context);
  if (rec.mode === "capped") {
    if (rec.round >= rec.nextCheckpoint) return awaitHuman(rec, "checkpoint", { round: rec.round }, fingerprint, meta.context);
  } else {
    if (rec.sinceImprovement >= 3) return awaitHuman(rec, "stall", { round: rec.round }, fingerprint, meta.context);
    if (rec.uncappedStart !== null && rec.round >= rec.uncappedStart + 20) return awaitHuman(rec, "checkpoint", { round: rec.round }, fingerprint, meta.context);
  }
  rec.status = "needs_fixes";
  rec.awaiting = null;
  return EXIT.NEEDS_FIXES;
}

/**
 * The value page's detail: per round, counts and the blocking findings' likelihoods; never titles or bodies.
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 */
function valueTable(rec) {
  return rec.history.slice(-VALUE_PAGE_ROUNDS).map((h) => ({ round: h.round, blocking: h.triage.blocking, advisory: h.triage.advisory, unvalued: h.triage.unvalued, likelihoods: h.triage.likelihoods }));
}

/**
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 * @param {string} reason
 * @param {Record<string, unknown>} [detail]
 * @param {string | null} [fingerprint]
 * @param {string | null} [context] the contextDigest a scored page was raised under; null for a page with no score
 */
export function awaitHuman(rec, reason, detail = {}, fingerprint = rec.fingerprint ?? null, context = null) {
  const options = OPTIONS[/** @type {keyof typeof OPTIONS} */ (reason)];
  if (!options) throw new ReviewLoopError("unknown_page_reason", `no page options defined for "${reason}"`);
  rec.status = "awaiting_human";
  // The page is a decision about THIS fingerprint and context; accept/override later require both to still hold.
  rec.awaiting = { reason, detail, options: [...options], fingerprint, context };
  return exitForAwaiting(reason);
}

/**
 * Apply the human's page answer.
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 * @param {string} option
 * @param {string | null} currentFingerprint
 * @param {string | null} currentContext the contextDigest now; never "error" (contextNow throws instead)
 */
export function applyDecision(rec, option, currentFingerprint, currentContext) {
  if (rec.status !== "awaiting_human" || !rec.awaiting) {
    throw new ReviewLoopError("invalid_decision", "this artifact is not awaiting a decision");
  }
  const reason = rec.awaiting.reason;
  const allowed = OPTIONS[/** @type {keyof typeof OPTIONS} */ (reason)] ?? [];
  if (!allowed.includes(option)) {
    throw new ReviewLoopError("invalid_decision", `"${option}" is not an option for ${reason}; allowed: ${allowed.join(", ")}`);
  }
  const contextMoved = typeof rec.awaiting.context === "string" && rec.awaiting.context !== currentContext;
  if ((option === "accept" || option === "override") && (!currentFingerprint || rec.awaiting.fingerprint !== currentFingerprint || contextMoved)) {
    throw new ReviewLoopError("decision_stale", "the artifact or its .claude/review-context.md changed since this page was shown (or its state is unknown); re-run the round for a current page");
  }
  const detail = /** @type {{ title?: string, file?: string | null, class?: string | null }} */ (rec.awaiting.detail ?? {});
  rec.awaiting = null;
  switch (option) {
    case "continue": {
      // On the value page, continue only resets its counter: the loop's mode and checkpoint stay (spec D5).
      if (reason === "diminishing_returns") {
        rec.sinceValue = 0;
        rec.status = "needs_fixes";
        break;
      }
      rec.mode = "uncapped";
      rec.uncappedStart = rec.round;
      const last = rec.history[rec.history.length - 1];
      rec.bestSumTenths = last ? last.sumTenths : null;
      rec.sinceImprovement = 0;
      rec.sinceValue = 0;
      rec.status = "needs_fixes";
      break;
    }
    case "more":
      rec.mode = "capped";
      rec.nextCheckpoint = rec.round + checkpointRoundsFor(rec);
      rec.sinceValue = 0;
      rec.status = "needs_fixes";
      break;
    case "accept":
    case "override":
      if (!currentFingerprint || currentContext === null) throw new ReviewLoopError("invalid_decision", "cannot override: the current fingerprint or context is unknown");
      rec.status = "overridden";
      rec.reviewedFingerprint = currentFingerprint;
      rec.reviewedContext = currentContext;
      rec.reviewedBinding = null;
      break;
    case "stop":
      rec.status = "stopped";
      break;
    case "accept-finding":
      rec.disputes = rec.disputes.filter((d) => !sameFinding(d, { title: detail.title ?? "", file: detail.file ?? null }));
      refreshDispositions(rec);
      rec.status = "needs_fixes";
      break;
    case "waive":
      rec.disputes = rec.disputes.filter((d) => !sameFinding(d, { title: detail.title ?? "", file: detail.file ?? null }));
      rec.waivers.push({ title: detail.title ?? "", file: detail.file ?? null, at: new Date().toISOString(), class: detail.class ?? null });
      refreshDispositions(rec);
      rec.status = "needs_fixes";
      break;
    case "repin":
    case "merge":
    case "pull":
      rec.status = "pending";
      break;
    default:
      throw new ReviewLoopError("invalid_decision", `unknown option ${option}`);
  }
  return reason;
}

/**
 * Fold this round's valued findings into the record's classes (spec D4): most recently raised last, capped at CLASS_CAP.
 * @param {ReturnType<typeof import("./state.mjs").newRecord>} rec
 * @param {Array<{ dimension: string, label: string }>} raised this round's findings that carried a VALUE line
 */
export function updateClasses(rec, raised) {
  const classes = rec.classes.map((c) => ({ ...c, rounds: [...c.rounds] }));
  for (const r of raised) {
    const key = classKey(r.dimension, r.label);
    const at = classes.findIndex((c) => c.key === key);
    const c = at === -1 ? { label: r.label, key, dimension: r.dimension, rounds: /** @type {number[]} */ ([]), disposition: "raised" } : classes.splice(at, 1)[0];
    if (c.rounds[c.rounds.length - 1] !== rec.round) c.rounds = [...c.rounds, rec.round].slice(-100);
    classes.push(c);
  }
  rec.classes = classes.slice(-CLASS_CAP);
  refreshDispositions(rec);
}

/** A class's disposition comes from the disputes and waivers that name it: waived, else disputed, else raised. */
export function refreshDispositions(/** @type {ReturnType<typeof import("./state.mjs").newRecord>} */ rec) {
  for (const c of rec.classes) {
    c.disposition = rec.waivers.some((w) => w.class === c.key) ? "waived" : rec.disputes.some((d) => d.class === c.key) ? "disputed" : "raised";
  }
}

/** @param {string} title */
export function dimensionOf(title) {
  return parseDimensionTag(title).dimension;
}
