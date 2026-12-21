"""Inspect a single docker save archive without extracting paths or following links."""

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
    "NPM_CONFIG_UPDATE_NOTIFIER", "DO_NOT_TRACK",
}


class Blocked(Exception):
    pass


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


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
    count = 0
    with (payload / "paths.txt").open("w", encoding="utf-8") as names:
        for index, layer in enumerate(layers):
            with archive.extractfile(layer) as stream, tarfile.open(fileobj=stream, mode="r|*") as entries:
                for entry in entries:
                    path = PurePosixPath(entry.name)
                    require(not path.is_absolute() and ".." not in path.parts, "Invalid layer path")
                    require(not any(PRIVATE.fullmatch(p) for p in path.parts), "Sensitive file path")
                    if path.parts[:2] == ("opt", "t3"):
                        require(path.suffix.lower() not in {".pem", ".key", ".db"}, "Private app file")
                    print(json.dumps([entry.name, entry.linkname]), file=names)
                    if not entry.isfile():
                        continue
                    # Synthetic names prevent traversal, project ignore rules and collisions.
                    count += 1
                    dest = payload / f"layer-{index}-{count}.txt"
                    with entries.extractfile(entry) as source, dest.open("xb") as output:
                        shutil.copyfileobj(source, output)
    require(count > 0, "Empty archive")
    report = root / "findings.json"
    scan = subprocess.run(
        ["gitleaks", "dir", "--redact=100", "--ignore-gitleaks-allow", "--no-banner",
         "--report-path", str(report), str(payload)],
        cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if scan.returncode:
        findings = json.loads(report.read_text()) if report.exists() else []
        rules = sorted({f["RuleID"] for f in findings})
        print(f"Image scan blocked: {len(findings)} findings, rules {rules}", file=sys.stderr)
        sys.exit(1)
    print(f"Scanned configuration, {len(layers)} layers and {count} files")


try:
    with tempfile.TemporaryDirectory() as directory, tarfile.open(sys.argv[1]) as image:
        inspect_image(image, Path(directory))
except Blocked as error:
    sys.exit(f"Image scan blocked: {error}")
except Exception:
    # Archive paths, secret matches and exception text must not enter public logs.
    sys.exit("Image scan blocked: invalid archive or scanner failure")
