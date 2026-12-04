// PR review reuse through the real review-round.mjs. The only fakes are the Codex companion (a stub in a copy of the
// plugin) and `gh` (a PATH stub); git is real, so a rebase really moves the head and a diff digest is really computed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeFakeBin } from "../fakes/fakebin.mjs";
import { g, makeRepo, commitFile, tmpDir, GIT_ENV, makeStubPlugin } from "./helpers.mjs";
import { identityKey, writeMarker, isClearedAt } from "../../plugin/engine/lib/state.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const PLUGIN_SRC = path.join(HERE, "..", "..", "plugin");
const ROUND = path.join(PLUGIN_SRC, "engine", "review-round.mjs");

const PR = { kind: "branch", baseRepo: "o/r", baseBranch: "main", headRepo: "o/r", headBranch: "feat" };
const A_BASE = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const A_FEAT = A_BASE.replace("line 10", "line 10 feat");

let env;
let stubOut;
let stubLog;
let gh;

beforeEach(() => {
  const state = tmpDir("rl-reuse-state-");
  const pinDir = tmpDir("rl-reuse-pin-");
  stubOut = path.join(pinDir, "out.json");
  stubLog = path.join(pinDir, "log.jsonl");
  fs.writeFileSync(stubLog, "");
  env = {
    ...GIT_ENV,
    PATH: process.env.PATH,
    REVIEW_LOOP_STATE_DIR: state,
    REVIEW_LOOP_PLUGIN_BASE: makeStubPlugin(),
    REVIEW_LOOP_PIN_FILE: path.join(pinDir, "pin.json"),
    REVIEW_LOOP_CONFIG: path.join(tmpDir("rl-reuse-cfg-"), "config.json"),
    STUB_OUT: stubOut,
    STUB_LOG: stubLog,
    CLAUDE_SESSION_ID: "reuse-session"
  };
  cli(["repin"]);
  respond();
});

/** @param {string[]} args @param {Record<string, string>} [extraEnv] @param {string} [script] */
function cli(args, extraEnv = {}, script = ROUND) {
  const r = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8" });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    // leave null; the assertion will show stdout
  }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

const respond = () =>
  fs.writeFileSync(stubOut, JSON.stringify({ result: { verdict: "approve", summary: "s", findings: [], next_steps: [] }, parseError: null }));
const stubCalls = () => fs.readFileSync(stubLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const stateFile = (/** @type {string[]} */ ...rel) => path.join(env.REVIEW_LOOP_STATE_DIR, ...rel);
const recordFile = (/** @type {string} */ key) => stateFile("records", `${key}.json`);
const recordOf = (/** @type {string} */ key) => JSON.parse(fs.readFileSync(recordFile(key), "utf8"));
const events = () => (fs.existsSync(stateFile("events.jsonl")) ? fs.readFileSync(stateFile("events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reuseEvents = () => events().filter((e) => e.event === "round.reuse");
const statusPosts = () => gh.log().filter((a) => a[0] === "api" && a[1] === "-X" && a[2] === "POST");

const ghMap = (/** @type {string} */ head, /** @type {string} */ base) => ({
  "api repos/o/r/git/ref/heads/feat --jq .object.sha": { stdout: head },
  "api repos/o/r/git/ref/heads/main --jq .object.sha": { stdout: base },
  "*": { stdout: "{}" }
});

/** A repo on `feat` (one commit editing a.txt on top of main's a.txt and b.txt), a PR marker, and a gh that reports its tips. */
function prFixture() {
  const repo = makeRepo();
  commitFile(repo, "a.txt", A_BASE);
  commitFile(repo, "b.txt", "B\n");
  g(repo, "checkout", "-q", "-b", "feat");
  commitFile(repo, "a.txt", A_FEAT);
  const bin = path.join(tmpDir("rl-reuse-bin-"), "bin");
  gh = makeFakeBin(bin, "gh", ghMap(g(repo, "rev-parse", "HEAD"), g(repo, "rev-parse", "main")));
  env.PATH = `${bin}:${process.env.PATH}`;
  // stateRoot() reads the env var at call time, so the in-process marker lands in this test's state dir.
  process.env.REVIEW_LOOP_STATE_DIR = env.REVIEW_LOOP_STATE_DIR;
  writeMarker(PR, { source: "test", projectRoot: repo, session: "s" });
  return { repo, key: identityKey(PR) };
}

/** Points the fake gh at the repo's current tips. */
function reportTips(/** @type {string} */ repo) {
  gh.set(ghMap(g(repo, "rev-parse", "feat"), g(repo, "rev-parse", "main")));
}

/**
 * Commits `mutateMain` on main, rebases feat onto it and tells the fake gh the rebased head. prepareBranch pages
 * `head_diverged` unless GitHub's head is the local head or an ancestor of it, so the fake must report the rebased head.
 */
function rebase(/** @type {string} */ repo, /** @type {() => void} */ mutateMain = () => commitFile(repo, "c.txt", "C\n")) {
  g(repo, "checkout", "-q", "main");
  mutateMain();
  g(repo, "checkout", "-q", "feat");
  g(repo, "rebase", "-q", "main");
  reportTips(repo);
}

const passFirstRound = (/** @type {string} */ key) => {
  const r1 = cli(["run", "--key", key]);
  assert.equal(r1.code, 0, r1.stdout + r1.stderr);
  assert.equal(r1.json?.status, "passed");
  assert.equal(stubCalls().length, 1);
  return r1;
};

const writeConfig = (/** @type {Record<string, unknown>} */ over) =>
  fs.writeFileSync(env.REVIEW_LOOP_CONFIG, JSON.stringify({ version: 1, preset: "default", codex: { model: null, effort: null }, rubricPath: null, events: { path: null }, ...over }));

/** Round 1 passes; `change` runs; round 2 must call Codex again and log exactly one declined round.reuse. */
function declined(/** @type {string} */ why, /** @type {(repo: string, key: string) => void} */ change, /** @type {{ extraEnv?: Record<string, string>, script?: string }} */ opts = {}) {
  const { repo, key } = prFixture();
  passFirstRound(key);
  change(repo, key);
  const r2 = cli(["run", "--key", key], opts.extraEnv ?? {}, opts.script);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.reused, undefined, "a declined reuse is a normal round");
  assert.equal(stubCalls().length, 2, "Codex reviewed again");
  assert.deepEqual(reuseEvents().map((e) => e.data), [{ kind: "pr", reused: 0, why }]);
  return { repo, key };
}

test("reuse: a rebased, force-pushed PR with an unchanged diff passes without calling Codex, re-binds the record, and posts the status on the new head", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  assert.equal(statusPosts().length, 1);
  rebase(repo);
  const newHead = g(repo, "rev-parse", "HEAD");
  const newBase = g(repo, "rev-parse", "main");

  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.status, "passed");
  assert.equal(r2.json?.reused, true);
  assert.equal(stubCalls().length, 1, "no second Codex call");
  assert.equal(recordOf(key).reviewedFingerprint, `${newHead}:${newBase}`);
  assert.equal(recordOf(key).reviewedBinding.fingerprint, `${newHead}:${newBase}`);
  const posts = statusPosts();
  assert.equal(posts.length, 2, "exactly one new status post");
  assert.ok(posts[1].includes(`repos/o/r/statuses/${newHead}`) && posts[1].includes("state=success"), JSON.stringify(posts[1]));
  assert.deepEqual(reuseEvents().map((e) => e.data), [{ kind: "pr", reused: 1, why: "reused" }]);
  const rawLines = fs.readFileSync(stateFile("events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"round.reuse"'));
  assert.equal(rawLines.length, 1);
  for (const line of rawLines) {
    assert.doesNotMatch(line, /[0-9a-f]{40}/, "no sha or digest in the written line");
    assert.doesNotMatch(line.replace('"schema":"review-loop.event/1"', ""), /\//, "no path in the written line (the schema id is the only slash an event carries)");
    assert.ok(!line.includes(repo) && !line.includes(env.REVIEW_LOOP_STATE_DIR), "neither the repo nor the state dir");
  }
  process.env.REVIEW_LOOP_STATE_DIR = env.REVIEW_LOOP_STATE_DIR;
  assert.equal(isClearedAt(PR, `${newHead}:${newBase}`, "default"), true);

  const r3 = cli(["run", "--key", key]);
  assert.equal(r3.code, 0, r3.stdout + r3.stderr);
  assert.equal(statusPosts().length, 2, "the equal-fingerprint early return posts nothing");
  assert.equal(reuseEvents().length, 1, "and logs no second round.reuse");
  assert.equal(stubCalls().length, 1);
});

/** Gives the PR a real push remote: an ssh-form GitHub URL whose transport is a stub that serves a local bare repo. */
function addPushRemote(/** @type {string} */ repo) {
  const bare = path.join(tmpDir("rl-reuse-bare-"), "r.git");
  g(path.dirname(bare), "init", "-q", "--bare", bare);
  g(repo, "remote", "add", "origin", "git@github.com:o/r.git");
  const bin = tmpDir("rl-reuse-ssh-");
  fs.writeFileSync(
    path.join(bin, "fake-ssh"),
    `#!/bin/sh\nfor last; do :; done\ncase "$last" in\n  git-upload-pack*) exec git upload-pack ${JSON.stringify(bare)} ;;\n  git-receive-pack*) exec git receive-pack ${JSON.stringify(bare)} ;;\nesac\nexit 1\n`,
    { mode: 0o755 }
  );
  env.GIT_SSH_COMMAND = path.join(bin, "fake-ssh");
  env.GIT_SSH_VARIANT = "simple";
  writeMarker(PR, { source: "test", projectRoot: repo, session: "s", extra: { headRemote: "origin" } });
  return bare;
}

test("reuse: push succeeds on a reused record and re-posts the status on the new head", () => {
  const { repo, key } = prFixture();
  const bare = addPushRemote(repo);
  passFirstRound(key);
  rebase(repo);
  const newHead = g(repo, "rev-parse", "HEAD");
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.json?.reused, true, r2.stdout + r2.stderr);
  assert.equal(statusPosts().length, 2);

  const pushed = cli(["push", "--key", key]);
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr);
  assert.equal(pushed.json?.pushed?.head, newHead);
  assert.equal(g(bare, "rev-parse", "refs/heads/feat"), newHead, "the remote has the re-bound head");
  const posts = statusPosts();
  assert.equal(posts.length, 3, "push re-posts the status");
  assert.ok(posts[2].includes(`repos/o/r/statuses/${newHead}`) && posts[2].includes("state=success"), JSON.stringify(posts[2]));
  assert.equal(stubCalls().length, 1);
});

test("reuse declined (diff_changed): a one-character edit reviews again", () => {
  declined("diff_changed", (repo) => {
    commitFile(repo, "a.txt", A_FEAT.replace("feat", "fest"));
    reportTips(repo);
  });
});

test("reuse declined (diff_changed): a whitespace-only edit reviews again", () => {
  declined("diff_changed", (repo) => {
    commitFile(repo, "a.txt", A_FEAT.replace("line 10 feat", "line 10 feat "));
    reportTips(repo);
  });
});

test("reuse declined (diff_changed): the base changed a PR-touched file", () => {
  declined("diff_changed", (repo) => rebase(repo, () => commitFile(repo, "a.txt", A_BASE.replace("line 1\n", "line 1 main\n"))));
});

test("reuse declined (diff_changed): a mode-only change reviews again", () => {
  declined("diff_changed", (repo) => {
    g(repo, "update-index", "--chmod=+x", "b.txt");
    g(repo, "commit", "-q", "-m", "mode only");
    reportTips(repo);
  });
});

test("reuse declined (context_changed): the base changed .claude/review-context.md", () => {
  declined("context_changed", (repo) => rebase(repo, () => commitFile(repo, ".claude/review-context.md", "A small tool used by one team.\n")));
});

test("reuse declined (policy_changed): the rubric changed", () => {
  declined("policy_changed", (repo) => {
    const mine = path.join(tmpDir("rl-reuse-rubric-"), "mine.md");
    fs.writeFileSync(mine, fs.readFileSync(path.join(PLUGIN_SRC, "rubric", "default.md"), "utf8") + "\nextra\n");
    writeConfig({ rubricPath: mine });
    rebase(repo);
  });
});

test("reuse declined (policy_changed): the preset changed", () => {
  declined("policy_changed", (repo) => {
    writeConfig({ preset: "balanced" });
    rebase(repo);
  });
});

test("reuse declined (policy_changed): a release with a different patch version reviews again", () => {
  const copy = path.join(tmpDir("rl-reuse-plugin-"), "plugin");
  fs.cpSync(PLUGIN_SRC, copy, { recursive: true });
  const manifest = path.join(copy, ".claude-plugin", "plugin.json");
  const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const [maj, min, patch] = m.version.split(".").map(Number);
  m.version = `${maj}.${min}.${patch + 1}`;
  fs.writeFileSync(manifest, JSON.stringify(m));
  declined("policy_changed", (repo) => rebase(repo), { script: path.join(copy, "engine", "review-round.mjs") });
});

test("reuse declined (no_binding): an overridden record that still carries a binding", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  rebase(repo);
  const rec = recordOf(key);
  rec.status = "overridden";
  fs.writeFileSync(recordFile(key), JSON.stringify(rec));
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(stubCalls().length, 2, "reviewed again");
  assert.equal(reuseEvents().length, 0, "reuse is not even considered for a record that is not passed");
});

test("reuse declined (no_binding): an accepted record reviews again", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  rebase(repo);
  const rec = recordOf(key);
  // The state applyDecision leaves for accept: overridden, binding cleared.
  rec.status = "overridden";
  rec.reviewedBinding = null;
  fs.writeFileSync(recordFile(key), JSON.stringify(rec));
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(stubCalls().length, 2, "reviewed again");
  assert.equal(reuseEvents().length, 0, "reuse is not even considered for a record that is not passed");
});

test("reuse declined (no_binding): a legacy record without a binding", () => {
  declined("no_binding", (repo, key) => {
    const rec = recordOf(key);
    delete rec.reviewedBinding;
    fs.writeFileSync(recordFile(key), JSON.stringify(rec));
    rebase(repo);
  });
});

test("reuse declined (no_binding): a binding whose fingerprint differs from the reviewed one", () => {
  declined("no_binding", (repo, key) => {
    const rec = recordOf(key);
    rec.reviewedBinding.fingerprint = `${"f".repeat(40)}:${"f".repeat(40)}`;
    fs.writeFileSync(recordFile(key), JSON.stringify(rec));
    rebase(repo);
  });
});

test("reuse declined (digest_unavailable): a diff over the size bound reviews again", () => {
  declined("digest_unavailable", (repo) => rebase(repo), { extraEnv: { REVIEW_LOOP_TEST_SEAMS: "1", REVIEW_LOOP_TEST_DIFF_MAX_BYTES: "1" } });
});

test("reuse: a drifted Codex plugin pin does not block a reuse, and still pages a round that needs Codex", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  const version = fs.readdirSync(env.REVIEW_LOOP_PLUGIN_BASE)[0];
  fs.appendFileSync(path.join(env.REVIEW_LOOP_PLUGIN_BASE, version, "scripts", "codex-companion.mjs"), "\n// drift\n");
  rebase(repo);
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.reused, true);
  assert.equal(stubCalls().length, 1);

  commitFile(repo, "a.txt", A_FEAT.replace("feat", "fest"));
  reportTips(repo);
  const r3 = cli(["run", "--key", key]);
  assert.equal(r3.code, 40, r3.stdout + r3.stderr);
  assert.equal(r3.json?.awaiting?.reason, "plugin_pin");
  assert.equal(stubCalls().length, 1, "the changed diff needed Codex, which the drifted pin refuses");
});

test("reuse unchanged: a policy change with an unchanged fingerprint still returns the existing pass", () => {
  const { key } = prFixture();
  passFirstRound(key);
  writeConfig({ preset: "balanced" });
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.status, "passed");
  assert.equal(stubCalls().length, 1);
  assert.equal(reuseEvents().length, 0);
});

test("reuse unchanged: an unpushed rebase pages head_diverged without a Codex call or a round.reuse event", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  const oldTips = ghMap(g(repo, "rev-parse", "feat"), g(repo, "rev-parse", "main"));
  rebase(repo);
  gh.set(oldTips);
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 22, r2.stdout + r2.stderr);
  assert.equal(r2.json?.awaiting?.reason, "head_diverged");
  assert.equal(stubCalls().length, 1);
  assert.equal(reuseEvents().length, 0);
});

test("reuse: squashed commits with the same net diff reuse the pass", () => {
  const { repo, key } = prFixture();
  commitFile(repo, "a.txt", A_FEAT.replace("feat", "mid"));
  commitFile(repo, "a.txt", A_FEAT);
  reportTips(repo);
  passFirstRound(key);
  g(repo, "reset", "-q", "--soft", "main");
  g(repo, "commit", "-q", "-m", "squashed");
  reportTips(repo);
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.reused, true);
  assert.equal(stubCalls().length, 1);
});

test("reuse: a failed status post still re-binds the record and logs status_post_failed", () => {
  const { repo, key } = prFixture();
  passFirstRound(key);
  rebase(repo);
  gh.set({ ...ghMap(g(repo, "rev-parse", "feat"), g(repo, "rev-parse", "main")), "*": { code: 1, stderr: "boom" } });
  const newFp = `${g(repo, "rev-parse", "feat")}:${g(repo, "rev-parse", "main")}`;
  const r2 = cli(["run", "--key", key]);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json?.reused, true);
  assert.equal(recordOf(key).reviewedFingerprint, newFp);
  assert.ok(events().some((e) => e.event === "hook.error" && e.code === "status_post_failed"));
  assert.equal(stubCalls().length, 1);
});
