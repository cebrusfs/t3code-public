#!/usr/bin/env bash
# Never expose a port, mount a checkout or print a pairing link in CI.
set -euo pipefail
image=${1:?expected an image}
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$image")" = "linux/arm64 10001:10001"

container=$(docker run --detach --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 256 --memory 1536m \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m \
  --tmpfs /home/t3:rw,nosuid,nodev,uid=10001,gid=10001,size=128m \
  --tmpfs /workspaces:rw,nosuid,nodev,uid=10001,gid=10001,size=64m \
  "$image")
trap 'docker rm -f "$container" >/dev/null' EXIT

docker exec -i "$container" node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.arch, "arm64");
assert.equal(process.getuid(), 10001);
const require = createRequire("/opt/t3/apps/server/dist/bin.mjs");
const pty = require("node-pty");
const terminal = pty.spawn("/bin/sh", ["-c", "uname -m"], {cwd: "/workspaces", env: process.env});
const timeout = setTimeout(() => process.exit(1), 10000);
let output = "";
terminal.onData(chunk => { output += chunk; });
const { exitCode } = await new Promise(resolve => terminal.onExit(resolve));
clearTimeout(timeout);
assert.equal(exitCode, 0);
assert.equal(output.trim(), "aarch64");
console.log("Native PTY passed");

for (let attempt = 0; attempt < 60; attempt++) {
  const response = await fetch("http://127.0.0.1:3773/", {
    redirect: "error", signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  if (response?.ok && response.headers.get("content-type")?.includes("text/html")) {
    const html = await response.text();
    assert.match(html, /<script\b/i);
    console.log("Web server returned HTML on loopback as uid 10001");
    process.exit(0);
  }
  await delay(1000);
}
throw new Error("Web server did not become ready");
NODE
