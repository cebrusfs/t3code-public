# Darkpi Fork Operations & Notes

This document covers the `darkpi` fork (`fork = git@github.com:peter50216/t3code.git`, branch/bookmark `darkpi`; `origin` stays upstream `pingdotgg/t3code`), including how live builds are packaged and switched, and rebase traps.

## 1. Fork Layout & Conventions

- Live runtime directory: `~/.t3/runtime/versions/<nightly>+darkpi.N`.
- Before adding commits, verify `git branch -vv` / `jj bookmark list darkpi`. A detached `HEAD` at `fork/darkpi` can lag behind local `darkpi` if an earlier local build has not been pushed yet.
- Run targeted Vitest suites from the owning package directory (for example `cd apps/server && ../../node_modules/.bin/vp test run ...`). Running from the repo root can also pick up duplicate worktree copies under `.workspaces/nightly/`.
- Darkpi's shell sets `DO_NOT_TRACK=1` and `T3CODE_TELEMETRY_ENABLED=false`, which breaks upstream `AnalyticsService.test.ts`. Run that test with `env -u DO_NOT_TRACK -u T3CODE_TELEMETRY_ENABLED`.

## 2. Live Runtime Build, Verify & Switch

Check `~/.t3/runtime/versions/` and increment `+darkpi.N`. The embedded `package.json` version **must** match the runtime directory name; otherwise `t3code.service` crash-loops with `"The service launcher started a different t3 version"`.

### Build, Install & Verify

```bash
cd ~/projects/t3code
VERSION="0.1.13-nightly.20261125.5258+darkpi.N"
PREV_VERSION="0.1.13-nightly.20261125.5258+darkpi.(N-1)"
export PATH="$PWD/node_modules/.bin:$HOME/.local/share/vite-plus/package_manager/pnpm/12.14.0/pnpm/bin:$(echo /nix/store/*-patchelf-*/bin | awk '{print $1}'):$PATH"

# Temporarily stamp package versions; always revert after building
trap 'git checkout -- . >/dev/null 2>&1 || true' EXIT
node scripts/update-release-package-versions.ts "$VERSION"
vp run --filter @t3tools/web --filter t3 build
node scripts/apply-web-brand-assets.ts production apps/server/dist/client
node apps/server/scripts/cli.ts build-exe
node scripts/build-cli-archive.ts \
  --platform linux --arch x64 --version "$VERSION" \
  --resource-monitor-dir "$HOME/.t3/runtime/versions/$PREV_VERSION/resource-monitor"
node scripts/smoke-cli-archive.ts --archive "release-cli/t3-${VERSION}-linux-x64.tar.gz" --expect-version "$VERSION"
git checkout -- .
trap - EXIT

# Atomic install into ~/.t3/runtime/versions/
DEST="$HOME/.t3/runtime/versions/$VERSION"
TMP_DEST="$HOME/.t3/runtime/versions/.$VERSION.tmp"
rm -rf "$TMP_DEST" "$DEST"
mkdir -p "$TMP_DEST"
tar -xzf "release-cli/t3-${VERSION}-linux-x64.tar.gz" --strip-components=1 -C "$TMP_DEST"
printf '%s' "$VERSION" > "$TMP_DEST/.install-complete"
mv "$TMP_DEST" "$DEST"
rm -rf release-cli

# Verify version & isolated launcher (port 39771)
"$DEST/t3" --version
~/projects/t3code-zh-tw/verify-launcher.sh "$VERSION" "$DEST"
```

### Mandatory Pre-Restart Check & Switch

1. **List all active threads across all projects** before restarting `t3code.service`:

   ```json
   t3_thread_list({
     "allProjects": true,
     "includeSubagents": true,
     "statuses": ["running", "waiting", "starting", "preparing", "queued"]
   })
   ```

   - **Always include `"waiting"`**. Parent threads waiting on subagents, delegated tasks, or PR watches have status `"waiting"`, not `"running"`.
   - Notify every active/waiting parent thread (parent threads speak for their delegates) to checkpoint and avoid launching new child work, and confirm timing with Darkpi.

2. **Schedule the switch via `systemd-run`** so the restart survives dropping the current T3 Code session:

   ```bash
   systemd-run --user --collect --unit=t3-switch-version --on-active=60s \
     ~/projects/t3code-zh-tw/switch-version.sh "$VERSION"
   ```

3. After restart, verify `serverVersion` via `t3_environment_read` and confirm affected features/threads are healthy.
4. Reload every open web or PWA client after the switch. A client keeps the old bundle until it reloads, so new UI (for example the Questions sidebar item) does not show.
5. Check the threads that were active before the switch. T3 Code resumes interrupted threads after a restart. If a thread did not resume, send it a message to continue.

## 3. Rebasing onto a New Nightly

Rebase with `jj rebase -s <first fork commit> -d <nightly tag>` and resolve bottom-up. Recurring conflict areas:

- `apps/server/src/provider/agentContextBudget.json`: conflicts on every rebase (`t3_usage_limits_read` adds 299 bytes to `mcpToolListJsonBytes`). Re-verify with `vp test run src/provider/AgentContextBudget.test.ts` inside `apps/server`.
- `pnpm-lock.yaml` on the `tk` tracker commit: fix on that commit with `vp i --fix-lockfile` (with `pnpm` on `PATH`).
- Translation catalogs: do not merge them by hand. In each fork commit that adds strings, take the parent's catalogs, run `vp run i18n:generate` in the app, and then fill the fork's strings in every locale (`pl` too). Catalog keys are hashes of the English text, so an upstream GT change can move every key.
- `zh-TW.json`: regenerate it with `bun regen.ts <checkout>` from `~/projects/t3code-zh-tw` and verify with `node scripts/i18n-check.ts`. The zh-TW text of fork strings lives in the generator's `overrides.json`, keyed by the same hashes.
