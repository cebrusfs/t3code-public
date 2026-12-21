"""Inspect a single docker save archive without extracting paths or following links."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from collections import Counter
from pathlib import Path, PurePosixPath

PRIVATE = re.compile(
    r"^(?:\.env(?:\..*)?|\.git|\.jj|\.aws|\.ssh|\.gnupg|\.kube|\.docker|\.netrc|\.npmrc|"
    r"\.secrets?|\.private|kubeconfig(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:p12|pfx|kdbx|sqlite3?))$",
    re.I,
)
ENV = {
    "PATH", "NODE_VERSION", "YARN_VERSION", "NODE_ENV", "HOME", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
    "NPM_CONFIG_UPDATE_NOTIFIER", "DO_NOT_TRACK", "T3CODE_HOST",
}
# These exact files in the pinned Node base trigger generic-key heuristics on
# V8 constants, npm Arborist's example configuration and two just-diff builds.
REVIEWED_FILES = {
    "73db93bad8c49dd348aa3aa1f3778e4110be5a00474e992be5cb2154a51ca909",
    "972e9be5b203202b0341f886ff538bb88cce1caa4a0e8088758047aa83ff7a2e",
    "1b73ffb5cba2f5ba219ef8fff57f9b34f77d7dd4b0229f6396c022f796e7993d",
    "2d3eef1b11e8da9dcd695711f8fe468b7320058652196b82290c53321cecfb93",
    # The Playwright bundle includes the RFC 6455 sample handshake.
    "829521b67ed7be90c7d6d6098ff39f2241562d47e4ad7ccab13710924a56001d",
}


class Blocked(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


_SHORTCUT_RE = re.compile(
    r"^(?:(?:mod|ctrl|control|alt|option|shift|meta|cmd|command)\+)+"
    r"(?:enter|return|escape|esc|tab|space|backspace|delete|home|end|pageup|pagedown"
    r"|arrow(?:up|down|left|right)|up|down|left|right|f(?:[1-9]|1[0-2])|[a-z0-9])$", re.I)
_PROPERTY = r"[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)+"


def is_public_syntax(match, candidate):
    # A translation ID can follow a sentence containing "password" or "token".
    if re.fullmatch(r"[0-9a-f]{16}", candidate):
        return bool(re.search(r"""["']\s*,\s*["']""" + candidate + r"""["']?\s*:?$""", match))
    if _SHORTCUT_RE.fullmatch(candidate):
        return True
    # The legacy importer checks an optional sort key. Another chunk re-exports
    # a prompt helper immediately after the credential decoder.
    if re.fullmatch(r"[a-zA-Z_$][\w$]*\.pinOrderKey===void", candidate):
        return match == "pinOrderKey:" + candidate + " "
    if candidate == "stripT3PromptInstructions":
        return bool(re.fullmatch(r"decodeIssueTrackerCredential as [\w$]+,stripT3PromptInstructions ", match))
    # Compiled modules initialize a chain of exported properties to void 0.
    return bool(
        re.fullmatch(_PROPERTY + r"=void", candidate)
        and re.search(r"[=:]\s*" + re.escape(candidate) + r"\s*$", match)
    )


def is_allowed_generic(finding, payload, extracted):
    # Always block provider-specific rules and matches in configuration or path metadata.
    if finding["RuleID"] != "generic-api-key":
        return False
    name = Path(finding["File"]).name
    origin = extracted.get(name)
    if origin is None:
        return False
    if origin.parts[:2] == ("usr", "local") or origin.name == "coreBundle.js":
        with (payload / name).open("rb") as source:
            return hashlib.file_digest(source, "sha256").hexdigest() in REVIEWED_FILES
    # The pinned @clerk/clerk-js 6.50.4 bundle ships a public Coinbase SDK
    # analytics identifier. Match its exact value and field only in that UI chunk.
    if (origin.parent == PurePosixPath("opt/t3/apps/server/dist/client/assets")
            and re.fullmatch(r"ElectronManagedAuthShell-[\w-]+\.js", origin.name)
            and finding["Match"].startswith("amplitudeApiKey:`")):
        return hashlib.sha256(finding["Secret"].encode()).hexdigest() == (
            "f926053877a254fc022e42225a7a6790e6e8740c6b0fb757b510ec9aefe5dbdf"
        )
    return (
        origin.parts[:2] == ("opt", "t3")
        and origin.suffix.lower() in {".js", ".cjs", ".mjs"}
        and is_public_syntax(finding["Match"], finding["Secret"])
    )


_RULE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def safe_rule(rule):
    return rule if isinstance(rule, str) and _RULE_ID_RE.fullmatch(rule) else "unknown-rule"


def classify_scope(finding, extracted):
    name = Path(finding["File"]).name
    if name == "config.json":
        return "config"
    if name == "paths.txt":
        return "paths"
    origin = extracted.get(name)
    if origin is None:
        return "other"
    if origin.parts[:2] != ("opt", "t3"):
        return "system"
    if "node_modules" in origin.parts:
        return "dependency"
    if origin.parts[:6] == ("opt", "t3", "apps", "server", "dist", "client"):
        return "app-client"
    return "app-server"


def inspect_image(archive, root):
    payload = root / "payload"
    payload.mkdir()
    manifest, = json.load(archive.extractfile("manifest.json"))
    config = archive.extractfile(manifest["Config"]).read()
    (payload / "config.json").write_bytes(config)
    metadata = json.loads(config)
    layers = manifest["Layers"]
    require(layers and len(layers) == len(metadata["rootfs"]["diff_ids"]), "Incomplete layers")
    require(all(e.partition("=")[0] in ENV for e in metadata["config"]["Env"]), "Unexpected environment")

    # OCI blobs may have no extension. Scan each layer, including files hidden by whiteouts.
    count, extracted = 0, {}
    with (payload / "paths.txt").open("w", encoding="utf-8") as names:
        for index, layer in enumerate(layers):
            with archive.extractfile(layer) as stream, tarfile.open(fileobj=stream, mode="r|*") as entries:
                for entry in entries:
                    path = PurePosixPath(entry.name)
                    require(
                        not path.is_absolute() and ".." not in path.parts
                        and not any(c in value for value in (entry.name, entry.linkname)
                                    for c in ("\x00", "\n", "\r")),
                        "Invalid layer path",
                    )
                    # The pinned Node image ships an empty npm defaults file.
                    empty_npm_defaults = (
                        path.as_posix() == "usr/local/lib/node_modules/npm/.npmrc"
                        and entry.isfile() and entry.size == 0
                    )
                    require(empty_npm_defaults or not any(PRIVATE.fullmatch(p) for p in path.parts),
                            "Sensitive file path")
                    if path.parts[:2] == ("opt", "t3"):
                        require(path.suffix.lower() not in {".pem", ".key", ".db"}, "Private app file")
                    # A JSON array's comma can turn a symlink and its target into
                    # a fictitious key/value pair. Scan each complete field separately.
                    print(json.dumps(entry.name), file=names)
                    if entry.linkname:
                        print(json.dumps(entry.linkname), file=names)
                    if not entry.isfile():
                        continue
                    # Synthetic names prevent traversal, project ignore rules and collisions.
                    count += 1
                    name = f"layer-{index}-{count}.txt"
                    extracted[name] = path
                    with entries.extractfile(entry) as source, (payload / name).open("xb") as output:
                        shutil.copyfileobj(source, output)
    require(count > 0, "Empty archive")
    # Keep Gitleaks results in memory. Do not print matches or private paths.
    scan = subprocess.run(
        ["gitleaks", "dir", "--ignore-gitleaks-allow", "--no-banner",
         "--report-format", "json", "--report-path", "-", str(payload)],
        cwd=root, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    skipped = 0
    if scan.returncode:
        require(scan.returncode == 1, "Scanner failure")
        findings = json.loads(scan.stdout)
        require(bool(findings), "Scanner failure")
        blocked = [f for f in findings if not is_allowed_generic(f, payload, extracted)]
        if blocked:
            rules = sorted({safe_rule(f.get("RuleID")) for f in blocked})
            counts = Counter(
                (classify_scope(f, extracted), safe_rule(f.get("RuleID")))
                for f in blocked
            )
            scopes = ", ".join(
                f"{scope}/{rule}={n}" for (scope, rule), n in sorted(counts.items())
            )
            sys.exit(
                f"Image scan blocked: {len(blocked)} findings, rules {rules}, scopes [{scopes}]"
            )
        skipped = len(findings)
    note = f" ({skipped} reviewed generic matches)" if skipped else ""
    print(f"Scanned configuration, {len(layers)} layers and {count} files{note}")


try:
    require(len(sys.argv) == 2, "Expected one archive path")
    with tempfile.TemporaryDirectory() as directory, tarfile.open(sys.argv[1]) as image:
        inspect_image(image, Path(directory))
except Blocked as error:
    sys.exit(f"Image scan blocked: {error}")
except Exception:
    # Archive paths, secret matches and exception text must not enter public logs.
    sys.exit("Image scan blocked: invalid archive or scanner failure")
