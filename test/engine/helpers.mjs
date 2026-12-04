import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { safeReadFile } from "../../plugin/engine/lib/fsutil.mjs";

export const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1"
};

/** @param {string} cwd @param {...string} args */
export function g(cwd, ...args) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"]
  }).trim();
}

export function tmpDir(prefix = "rl-") {
  // realpath: macOS /var → /private/var, so paths compare equal to git's --show-toplevel.
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const FIXTURE_MAX_BYTES = 256 * 1024;

/**
 * A committed fixture a test hands to something outside the process: a reviewed checkout can swap it for a symlink,
 * so it is read without following links and from inside `root` only.
 * @param {string} root the repository root @param {...string} rel
 */
export function readFixture(root, ...rel) {
  return safeReadFile(path.join(root, ...rel), FIXTURE_MAX_BYTES, {}, { within: root }).toString("utf8");
}

/**
 * Every directory from `root` to `dir` must be a real directory; `create` makes the missing ones.
 * @param {string} root @param {string} dir @param {boolean} create
 */
function assertRealDir(root, dir, create) {
  const rel = path.relative(root, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${dir}: outside ${root}`);
  let at = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (st === undefined && create) fs.mkdirSync(at);
    else if (st === undefined || !st.isDirectory()) throw new Error(`${at}: not a real directory (symlinks are never followed)`);
  }
}

/**
 * Names of the regular files in a fixture directory; a linked directory or a linked entry is refused, not followed.
 * @param {string} root @param {string} dir
 */
export function listFixtures(root, dir) {
  assertRealDir(root, dir, false);
  return fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
    if (!e.isFile()) throw new Error(`${path.join(dir, e.name)}: not a regular file (symlinks are never followed)`);
    return e.name;
  });
}

/**
 * Writes a recorded fixture: the directory must be real (created if absent) and the file itself is opened
 * O_NOFOLLOW, so a reviewed symlink can't redirect the recording.
 * @param {string} root the repository root @param {string} dir @param {string} name @param {string} text
 */
export function recordFixture(root, dir, name, text) {
  assertRealDir(root, dir, true);
  const fd = fs.openSync(path.join(dir, name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} [dir] */
export function makeRepo(dir = tmpDir()) {
  g(dir, "init", "-q");
  return dir;
}

/** @param {string} repo @param {string} rel @param {string} content @param {string} [msg] */
export function commitFile(repo, rel, content, msg = `edit ${rel}`) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  g(repo, "add", "--", rel);
  g(repo, "commit", "-q", "-m", msg);
  return g(repo, "rev-parse", "HEAD");
}

/** @param {string} repo @param {string} rel @param {string} content */
export function writeFile(repo, rel, content) {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/**
 * Criss-cross history: two best merge-bases (X1 and Y1).
 * @returns {{ repo: string, x: string, y: string }}
 */
export function crissCrossRepo() {
  const repo = makeRepo();
  commitFile(repo, "a.txt", "A");
  g(repo, "branch", "y");
  commitFile(repo, "x.txt", "X1");
  const x1 = g(repo, "rev-parse", "HEAD");
  g(repo, "checkout", "-q", "y");
  commitFile(repo, "y.txt", "Y1");
  const y1 = g(repo, "rev-parse", "HEAD");
  g(repo, "merge", "-q", "--no-edit", "--no-ff", x1);
  const y2 = g(repo, "rev-parse", "HEAD");
  g(repo, "checkout", "-q", "main");
  g(repo, "merge", "-q", "--no-edit", "--no-ff", y1);
  const x2 = g(repo, "rev-parse", "HEAD");
  return { repo, x: x2, y: y2 };
}

const REAL_BASE = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "fixtures", "fake-codex-plugin");

/**
 * A copy of the fixture Codex plugin whose companion is a stub that logs to STUB_LOG and prints STUB_OUT. The usage line
 * is read from the source fixture through the guarded reader, so a swapped-in link is refused before anything is copied.
 * @param {string} [realBase]
 * @returns {string} the plugin base dir (point REVIEW_LOOP_PLUGIN_BASE at it)
 */
export function makeStubPlugin(realBase = REAL_BASE) {
  const version = fs.readdirSync(realBase).filter((n) => /^\d+\.\d+\.\d+$/.test(n)).sort().pop() ?? "";
  const usage = readFixture(realBase, version, "scripts", "codex-companion.mjs")
    .split("\n")
    .find((l) => l.includes("codex-companion.mjs adversarial-review ["))
    ?.replace(/^\s*"|",?\s*$/g, "");
  const base = tmpDir("rl-e2e-plugin-");
  const root = path.join(base, version);
  fs.cpSync(path.join(realBase, version), root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "scripts", "codex-companion.mjs"),
    `import fs from "node:fs"; import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "help") { console.log("Usage:\\n  ${usage}"); } else {
const rel = fs.readdirSync(process.cwd(), { recursive: true }).find((p) => !String(p).startsWith(".git") && fs.lstatSync(path.join(process.cwd(), String(p))).isFile());
const st = rel ? fs.lstatSync(path.join(process.cwd(), String(rel))) : null;
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, cwd: process.cwd(), script: process.argv[1], firstFile: rel ? String(rel) : null, isSymlink: st ? st.isSymbolicLink() : null }) + "\\n");
process.stdout.write(fs.readFileSync(process.env.STUB_OUT, "utf8"));
if (process.env.STUB_ERR) process.stderr.write(process.env.STUB_ERR);
process.exitCode = Number(process.env.STUB_EXIT ?? 0);
}
`
  );
  return base;
}
