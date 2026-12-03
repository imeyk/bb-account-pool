import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen


ROOT = Path.cwd().resolve()
BASE = "refs/heads/local/upstream-base"
FORK = "refs/heads/local/account-pool"
REPO = "https://github.com/get-bb/bb.git"
EXCLUDED = ("local-maintenance", ".Codex", ".claude", ".github/workflows", "AGENTS.md",
            "CLAUDE.md", "README.md", "**/AGENTS.md", "**/CLAUDE.md", "**/README.md")
PATHS = (".", *(f":(exclude){path}" for path in EXCLUDED))
COMPONENTS = ("server", "host-daemon", "app", "dist")
STATE = None


def git(*args, **kwargs):
    return subprocess.run(["git", "--no-pager", "-C", str(ROOT), *args], check=True,
                          capture_output=True, timeout=60, **kwargs).stdout


def rev(ref):
    return git("rev-parse", "--verify", ref + "^{commit}").decode().strip()


def digest(directory):
    checksum = hashlib.sha256()
    if not directory.is_dir():
        raise ValueError("Отсутствует компонент runtime: " + directory.name)
    for path in sorted(directory.rglob("*")):
        if path.is_file():
            checksum.update(str(path.relative_to(directory)).encode() + b"\0")
            checksum.update(hashlib.sha256(path.read_bytes()).digest())
    return checksum.hexdigest()


def file_hash(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def save(path, data):
    body = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        stream.write(body.encode())
        tmp = stream.name
    os.replace(tmp, path)


def now():
    return datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=5))).isoformat()


def report(status, reason, **details):
    record = dict(schemaVersion=1, status=status, installed=status == "healthy", reason=reason,
                  checkedAt=now(), **details)
    save(STATE / "latest.json", record)
    lines = ["# Проверка полного форка BB", "", f"Состояние: {status}. {reason}",
             "", f"Время YEKT: {record['checkedAt']}."]
    for key in ("bbVersion", "upstreamCommit", "forkCommit", "artifact", "artifactSha256", "log"):
        if key in details:
            lines += ["", f"{key}: {details[key]}."]
    lines += ["", "Кандидат не устанавливается автоматически. Ручные UI, proxy и live fingerprint проверки не выполнены.", ""]
    save(STATE / "latest.md", "\n".join(lines))
    if status != "healthy":
        print(f"BB: {status}. {reason} План: {STATE / 'latest.md'}")
    return 1 if status == "blocked" else 0


def bb_json(*args):
    result = subprocess.run(["bb", *args, "--json"], cwd=ROOT, check=True,
                            capture_output=True, timeout=20)
    return json.loads(result.stdout)


def runtime_health(accepted):
    if accepted.get("schemaVersion") != 1 or accepted.get("components") != list(COMPONENTS):
        raise ValueError("Неверная схема принятого runtime")
    for field in ("upstreamCommit", "forkCommit"):
        if not re.fullmatch(r"[0-9a-f]{40}", accepted.get(field, "")):
            raise ValueError("Неверный commit в manifest")
    updates = bb_json("updates", "app", "auto")
    if updates.get("autoUpdate") is not False:
        raise ValueError("Автоматическое обновление BB включено или его состояние неизвестно")
    if updates.get("scheduled") is not None:
        raise ValueError("Ожидает запланированное обновление BB")
    plugin = next(p for p in bb_json("plugin", "list")["plugins"] if p["id"] == "account-pool")
    live = Path(plugin["rootDir"]).resolve(strict=True)
    if (plugin.get("source") != "builtin:account-pool" or plugin.get("status") != "running"
            or plugin.get("version") != accepted.get("pluginVersion")
            or accepted.get("pluginVersion") != "0.1.5"
            or live.parts[-4:] != ("server", "dist", "builtin-plugins", "account-pool")):
        raise ValueError("Работающий Account Pooler не соответствует принятой установке")
    runtime = live.parents[3]
    meta = json.loads((live / "dist/server.meta.json").read_text())
    package = json.loads((runtime / "package.json").read_text())
    if (meta["builtWith"]["bbVersion"] != accepted["bbVersion"]
            or package["version"] != accepted["bbVersion"]):
        raise ValueError("Версия работающего сервера отличается от manifest")
    hashes = {component: digest(runtime / component) for component in COMPONENTS}
    if hashes != accepted.get("runtimeSha256"):
        raise ValueError("Обнаружено изменение runtime относительно принятого manifest")
    return hashes


def latest_release():
    request = Request("https://api.github.com/repos/get-bb/bb/releases/latest",
                      headers={"User-Agent": "bb-full-fork-monitor"})
    with urlopen(request, timeout=20) as response:
        release = json.load(response)
    tag = release["tag_name"]
    if (release.get("draft") or release.get("prerelease")
            or not re.fullmatch(r"desktop-v\d+\.\d+\.\d+", tag)):
        raise ValueError("Некорректный стабильный релиз BB")
    return tag


def patch_between(left, right):
    return git("diff", "--binary", "--no-ext-diff", left, right, "--", *PATHS)


def candidate_tree(release, patch):
    with tempfile.TemporaryDirectory() as directory:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(directory) / "index"))
        git("read-tree", release, env=env)
        if patch:
            git("apply", "--cached", "--whitespace=nowarn", env=env, input=patch)
        git("rm", "--cached", "-r", "--ignore-unmatch", "--",
            "local-maintenance", ".Codex", ".claude", ".github/workflows", env=env)
        return git("write-tree", env=env).decode().strip()


def verify_candidate(tree, version, output, log):
    recipe = (ROOT / "local-maintenance/verify-full-candidate.sh").read_text()
    with log.open("wb") as report_file:
        with subprocess.Popen(["git", "--no-pager", "-C", str(ROOT), "archive", tree],
                              stdout=subprocess.PIPE, stderr=report_file) as archive:
            try:
                result = subprocess.run([
                    "docker", "run", "--rm", "-i", "--label", "io.bb.cleanup=temporary",
                    "--cpus=2", "--memory=5g", "--pids-limit=512",
                    "--mount", f"type=bind,src={output},dst=/output",
                    "--env", f"BB_RELEASE_VERSION={version}", "--env", "CI=true",
                    "node:24-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623",
                    "timeout", "650", "bash", "-c", recipe,
                ], stdin=archive.stdout, stdout=report_file, stderr=report_file, timeout=700)
            finally:
                archive.stdout.close()
            if result.returncode or archive.wait(timeout=10):
                raise ValueError("Сборка или проверки кандидата завершились ошибкой, см. журнал")
    return json.loads((output / "build-result.json").read_text())


def intact(record):
    try:
        artifact = Path(record["artifact"])
        metadata = Path(record["metadata"])
        saved = json.loads(metadata.read_text())
        return (artifact == STATE / record["cacheKey"] / "bb-app.tar.gz"
                and metadata == artifact.parent / "metadata.json"
                and file_hash(artifact) == record["artifactSha256"]
                and file_hash(metadata) == record["metadataSha256"]
                and all(saved[key] == record[key] for key in
                        ("cacheKey", "tree", "bbVersion", "upstreamCommit", "forkCommit", "policy", "artifactSha256")))
    except (OSError, ValueError, KeyError):
        return False


def check():
    accepted = json.loads((ROOT / "local-maintenance/accepted-runtime.json").read_text())
    hashes = runtime_health(accepted)
    base, fork = rev(BASE), rev(accepted.get("forkRef", FORK))
    if base != accepted["upstreamCommit"]:
        raise ValueError("База форка отличается от принятого upstreamCommit")
    tag = latest_release()
    version = tag.removeprefix("desktop-v")
    if tuple(map(int, version.split("."))) < tuple(map(int, accepted["bbVersion"].split("."))):
        raise ValueError("Стабильный релиз старее принятой установки")
    if version == accepted["bbVersion"] and not patch_between(accepted["forkCommit"], fork):
        return report("healthy", "Принятый полный форк установлен, runtime совпадает, auto update выключен",
                      bbVersion=version, upstreamCommit=base, forkCommit=fork,
                      acceptedForkCommit=accepted["forkCommit"], runtimeSha256=hashes)
    git("fetch", "--quiet", "--depth=1", "--no-tags", REPO,
        f"+refs/tags/{tag}:refs/full-fork-monitor/release")
    release = rev("refs/full-fork-monitor/release")
    policy_hash = hashlib.sha256()
    for path in (Path(__file__), ROOT / "local-maintenance/verify-full-candidate.sh"):
        policy_hash.update(path.read_bytes())
    policy = policy_hash.hexdigest()
    identity = dict(bbVersion=version, upstreamCommit=release, forkCommit=fork, policy=policy)
    try:
        tree = candidate_tree(release, patch_between(base, fork))
    except subprocess.CalledProcessError:
        return report("blocked", "Конфликт переноса полного форка на стабильный релиз", **identity)
    identity["tree"] = tree
    key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    identity["cacheKey"] = key
    output = STATE / key
    output.mkdir(exist_ok=True)
    cache = output / "result.json"
    log = output / "build.log"
    if cache.exists():
        record = json.loads(cache.read_text())
        if record["status"] == "blocked":
            return report("blocked", record["reason"], **identity, log=str(log))
        if not intact(record):
            return report("blocked", "Поврежден сохраненный артефакт кандидата", **identity, log=str(log))
        return report("candidate_ready", "Кандидат проверен и сохранен, требуется ручная приёмка",
                      **{k: v for k, v in record.items() if k not in ("status", "reason")})
    save(cache, dict(status="blocked", reason="Предыдущая проверка была прервана", **identity))
    try:
        result = verify_candidate(tree, version, output, log)
        checks = result["checks"]
        if (result["pluginVersion"] != "0.1.5" or result["bbVersion"] != version
                or not all(checks.get(name) is True for name in
                           ("build", "typecheck", "tests", "artifactVerified", "fullBuild", "coreTests", "poolTests", "bootSmoke", "nativeDependencies", "brandingArtifacts"))
                or checks.get("poolTestCount", 0) < 489
                or set(result["runtimeSha256"]) != set(COMPONENTS)):
            raise ValueError("Неполные результаты проверки кандидата")
        artifact = output / "bb-app.tar.gz"
        metadata = output / "metadata.json"
        record = dict(**identity, artifact=str(artifact), artifactSha256=file_hash(artifact),
                      pluginVersion=result["pluginVersion"], runtimeSha256=result["runtimeSha256"],
                      checks=dict(checks, manualUi=False, manualProxy=False, manualFingerprint=False),
                      log=str(log), builtAt=now())
        save(metadata, dict(schemaVersion=1, **record, excludedDelta=list(EXCLUDED),
                            exclusionReason="Локальные инструкции, обслуживание, приватные workflow и README форка не являются production кодом"))
        record.update(metadata=str(metadata), metadataSha256=file_hash(metadata))
        save(cache, dict(status="candidate_ready", **record))
        return report("candidate_ready", "Полный автономный кандидат проверен, требуется ручная приёмка", **record)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        reason = str(exc) if isinstance(exc, ValueError) else "Проверка кандидата не завершена, см. журнал"
        save(cache, dict(status="blocked", reason=reason, **identity))
        return report("blocked", reason, **identity, log=str(log))


def main():
    global STATE
    common = Path(git("rev-parse", "--git-common-dir").decode().strip())
    STATE = (common if common.is_absolute() else ROOT / common).resolve() / "full-fork-updates"
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f"BB: blocked. Проверка уже выполняется. План: {STATE / 'latest.md'}")
            return 1
        try:
            return check()
        except Exception as exc:
            reason = str(exc) if isinstance(exc, ValueError) else "Не удалось завершить проверку: " + type(exc).__name__
            return report("blocked", reason)


if __name__ == "__main__":
    sys.exit(main())
