"""Install or roll back the local Account Pooler on the Linux BB server."""

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


def bb(*args):
    return subprocess.check_output(["bb", *args], cwd=Path.home(), text=True, timeout=60)


def digest(directory):
    checksum = hashlib.sha256()
    for path in sorted(directory.rglob("*")):
        if path.is_file():
            checksum.update(str(path.relative_to(directory)).encode() + b"\0")
            checksum.update(hashlib.sha256(path.read_bytes()).digest())
    return checksum.hexdigest()


def exchange(left, right):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def verify(installed_fork):
    status = json.loads(bb("pool", "status", "--json"))
    if not status["accepting"] or ("thread choose" in bb("pool", "--help")) != installed_fork:
        raise RuntimeError("Account Pooler did not load the requested version")


def locate_runtime(fork):
    package_meta = json.loads((fork / "dist/server.meta.json").read_text())
    plugins = json.loads(bb("plugin", "list", "--json"))["plugins"]
    plugin = next(p for p in plugins if p["id"] == "account-pool")
    live = Path(plugin["rootDir"]).resolve(strict=True)
    if plugin["source"] != "builtin:account-pool" or live.name != "account-pool":
        raise RuntimeError("The active plugin is not the expected builtin")
    live_meta = json.loads((live / "dist/server.meta.json").read_text())
    if package_meta["builtWith"] != live_meta["builtWith"]:
        raise RuntimeError("The package targets a different running BB or SDK version")
    if package_meta["pluginId"] != "account-pool":
        raise RuntimeError("The package has an unexpected plugin id")
    return live_meta["builtWith"]["bbVersion"], live


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["install", "rollback"])
    args = parser.parse_args()
    fork = Path(__file__).resolve().parents[1] / "plugins/account-pool/.bundled-runtime"
    version, live = locate_runtime(fork)
    state = Path.home() / ".local/state/bb-account-pool" / version
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup = state / "stock"
    manifest = state / "stock.sha256"
    install = args.action == "install"
    if json.loads(bb("pool", "status", "--json"))["inFlight"]:
        raise RuntimeError("There are active pool requests. Retry when idle.")
    if install and not backup.exists():
        if "thread choose" in bb("pool", "--help"):
            raise RuntimeError("The current plugin is already customized")
        with tempfile.TemporaryDirectory(dir=state) as tmp:
            saved = Path(tmp) / "stock"
            shutil.copytree(live, saved)
            fingerprint = digest(saved)
            if fingerprint != digest(live):
                raise RuntimeError("Stock package changed during backup")
            manifest.write_text(fingerprint + "\n")
            saved.rename(backup)
    if digest(backup) != manifest.read_text().strip():
        raise RuntimeError("Stock package checksum mismatch")
    source = fork if install else backup
    with tempfile.TemporaryDirectory(dir=live.parent.parent) as tmp:
        staged = Path(tmp) / "account-pool"
        shutil.copytree(source, staged)
        if digest(source) != digest(staged):
            raise RuntimeError("Staged package checksum mismatch")
        exchange(staged, live)
        try:
            bb("plugin", "reload", "account-pool")
            verify(install)
        except BaseException:
            exchange(staged, live)
            bb("plugin", "reload", "account-pool")
            raise
    print(f"Account Pooler {args.action} verified. Stock package: {backup}")


if __name__ == "__main__":
    main()
