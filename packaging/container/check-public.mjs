// Inspect the entire outgoing history, including files deleted by later commits.
// Only move the base to a separately reviewed public upstream revision.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = "9e99b31b4565da9582231964341f432a4571b70a";
const sha = /^[0-9a-f]{40}$/;
const publishedMail = /^[^@\s]+@users\.noreply\.github\.com$/i;
const allowed = new Set([
  "AGENTS.md", "Dockerfile", ".dockerignore", ".github/workflows/container.yml",
  "packaging/container/stage.mjs", "packaging/container/check-public.mjs",
  "packaging/container/smoke.sh", "packaging/container/check-image.py",
]);
const ui = /^apps\/(?:web|mobile|desktop)\/src\/(?:[\w@()+.-]+\/)*[\w@()+.-]+\.(?:[jt]sx?|css|json)$/;
const sensitive = /(?:^|\/)(?:\.|credentials?\b|secrets?\b|kubeconfig\b|private\b|tokens?\b|id_(?:rsa|ed25519)\b)/i;
const personal = [
  /(?<![\w])\/(?:Users|home)\/(?!t3(?:\/|\b))[^\s/<"']+|[A-Z]:\\Users\\/i,
  /\b(?:(?:10|127)\.\d+|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[78]\d|9\d|1[01]\d|12[0-7]))\.\d+\.\d+\b/,
  /\b[\w-]+\.(?:internal|lan|ts\.net|home\.arpa|local)(?=[\s/:'"]|$)/i,
  /(?:https?|ssh):\/\/[^/\s]+@|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:^|\s)ssh-(?:rsa|ed25519) AAAA/im,
  /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i,
];

class PublicCheckError extends Error {}

function requireSafe(ok, reason) {
  if (!ok) throw new PublicCheckError(reason);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { maxBuffer: 8 * 1024 * 1024, ...options });
  requireSafe(result.status === 0, command + " failed or reported a finding");
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

function revisions(target) {
  requireSafe(typeof target === "string" && sha.test(target), "Pass one full lowercase commit ID");
  const range = base + ".." + target;
  if (existsSync(".jj")) {
    const jj = (...args) => run("jj", ["--ignore-working-copy", "--color=never", ...args]);
    const format = ['self', 'self.diff().files().map(|e| e.path())',
      'self.diff().files().map(|e| e.target().file_type())'].map(x => "json(" + x + ') ++ "\\n"').join(' ++ ');
    const rows = jj("log", "-r", range, "--reversed", "--no-graph", "-T", format).trimEnd().split("\n");
    const result = [];
    requireSafe(rows.length % 3 === 0, "Incomplete commit record");
    for (let i = 0; i < rows.length; i += 3) {
      const {commit_id: id, parents, description, author, committer} = JSON.parse(rows[i]);
      const paths = JSON.parse(rows[i + 1]);
      const types = JSON.parse(rows[i + 2]);
      requireSafe(types.every(t => t === "file" || t === "absent"), "Non-regular file");
      result.push({id, parents, description, author, committer, paths,
        diff: () => jj("diff", "--git", "--context=0", "-r", id)});
    }
    return result;
  }
  const git = (...args) => run("git", ["--no-pager", ...args]);
  return git("rev-list", "--reverse", range).trim().split("\n").map(id => {
    requireSafe(sha.test(id), "Invalid revision");
    const [p, name, email, by, contact, description] = git("show", "-s", "--format=%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B", id).split("\0");
    const paths = git("diff-tree", "--no-commit-id", "-r", "--no-renames", "--name-only", "-z", id).split("\0").filter(Boolean);
    return {id, parents: p.split(" "), description, author: {name, email}, committer: {name: by, email: contact}, paths,
      diff: () => git("show", "--format=", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0", id)};
  });
}

function check(target) {
  const scratch = mkdtempSync(join(tmpdir(), "public-check-"));
  try {
    const blocklist = process.env.PUBLIC_DENY_FILE
      ? readFileSync(process.env.PUBLIC_DENY_FILE, "utf8").toLowerCase().split(/\r?\n/).filter(Boolean) : [];
    let previous = base;
    for (const {id, parents, description, author, committer, paths, diff} of revisions(target)) {
      requireSafe(parents.length === 1 && parents[0] === previous, "Review upstream changes and merges separately");
      requireSafe(publishedMail.test(author.email) && publishedMail.test(committer.email), "Use public noreply addresses");
      requireSafe(description && description.trim() && !/^(?:private|wip)\b/i.test(description), "Unreviewed message");
      requireSafe(paths.length && paths.every(p => allowed.has(p) || (ui.test(p) && !sensitive.test(p))), "Path outside public scope");
      const patch = diff();
      requireSafe(!/^((?:new|old|deleted file|new file) mode (?:12|16)|Binary files|GIT binary patch)|\0/m.test(patch), "Non-text patch");
      const additions = patch.split("\n").filter(line => line.startsWith("+") && !/^\+\+\+ b\//.test(line)).map(line => line.slice(1));
      const content = [description, author.name, committer.name, ...paths, ...additions].join("\n").normalize("NFKC");
      const inspect = content.replace(/\b127\.0\.0\.1\b/g, "localhost");
      requireSafe(!personal.some(re => re.test(inspect)) && !blocklist.some(v => content.toLowerCase().includes(v)), "Private marker");
      run("gitleaks", ["stdin", "--redact=100", "--no-banner", "--ignore-gitleaks-allow"], {
        cwd: scratch, input: content, env: { PATH: process.env.PATH, HOME: scratch },
      });
      previous = id;
      console.log("Reviewed", id);
    }
    requireSafe(previous === target && target !== base, "No complete review range");
  } finally {
    rmdirSync(scratch);
  }
}

try {
  check(process.argv[2]);
} catch (error) {
  // Never include the diff, matched values or process diagnostics in build logs.
  console.error("Public check blocked:", error instanceof PublicCheckError ? error.message : "Invalid history or inaccessible input");
  process.exitCode = 1;
}
