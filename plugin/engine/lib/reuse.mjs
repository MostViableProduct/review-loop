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
 * The order is load-bearing: the first failing check names the reason.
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

/**
 * Unreachable without a binding: decideReuse has already declined that record.
 * @param {{ fingerprint: string, reviewedFingerprint: string | null, reviewedBinding?: { fingerprint: string, diff: string, policy: string } | null }} rec
 * @param {string} fingerprint
 */
export function carryForward(rec, fingerprint) {
  if (!rec.reviewedBinding) throw new Error("carryForward needs a binding");
  rec.reviewedFingerprint = fingerprint;
  rec.fingerprint = fingerprint;
  rec.reviewedBinding.fingerprint = fingerprint;
}
