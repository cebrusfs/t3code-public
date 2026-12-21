"""Inspect a single docker save archive without extracting paths or following links."""

import hashlib
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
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


def is_public_syntax(match, secret):
    # A translation ID can follow a sentence containing "password" or "token".
    if re.fullmatch(r"[0-9a-f]{16}", secret):
        return bool(re.search(r"""["']\s*,\s*["']""" + secret + r"""["']?\s*:?$""", match))
    if _SHORTCUT_RE.fullmatch(secret):
        return True
    # Compiled modules initialize a chain of exported properties to void 0.
    return bool(
        re.fullmatch(_PROPERTY + r"(?:=void)?", secret)
        and re.search(r"[=:]\s*" + re.escape(secret) + r"\s*$", match)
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
    return (
        origin.parts[:2] == ("opt", "t3")
        and origin.suffix.lower() in {".js", ".cjs", ".mjs"}
        and is_public_syntax(finding["Match"], finding["Secret"])
    )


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
                    require("\x00" not in entry.name and not path.is_absolute() and ".." not in path.parts,
                            "Invalid layer path")
                    # The pinned Node image ships an empty npm defaults file.
                    empty_npm_defaults = (
                        path.as_posix() == "usr/local/lib/node_modules/npm/.npmrc"
                        and entry.isfile() and entry.size == 0
                    )
                    require(empty_npm_defaults or not any(PRIVATE.fullmatch(p) for p in path.parts),
                            "Sensitive file path")
                    if path.parts[:2] == ("opt", "t3"):
                        require(path.suffix.lower() not in {".pem", ".key", ".db"}, "Private app file")
                    print(json.dumps([entry.name, entry.linkname]), file=names)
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
            rules = sorted({f["RuleID"] for f in blocked})
            sys.exit(f"Image scan blocked: {len(blocked)} findings, rules {rules}")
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
