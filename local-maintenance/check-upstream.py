import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen


ROOT = Path.cwd()
POOL = "plugins/account-pool"
BASE = "refs/heads/local/upstream-base"
FORK = "refs/heads/local/account-pool"
REPO = "https://github.com/get-bb/bb"
STATE = ROOT / ".git" / "pool-update-plans"


def verify_candidate(tree, log):
    recipe = """set -eu
mkdir /tmp/bb-candidate
cd /tmp/bb-candidate
tar xf -
corepack enable pnpm
pnpm --filter bb-plugin-account-pool... --filter @bb/app... install --frozen-lockfile --ignore-scripts --child-concurrency=2
pnpm --filter bb-plugin-account-pool... rebuild better-sqlite3 esbuild
pnpm --filter @bb/process-utils generate:profile-worker
pnpm --filter @get-bb/plugin-sdk build
pnpm --filter @get-bb/plugin-sdk build:types
pnpm --filter @bb/plugin-build generate
pnpm --filter @bb/plugin-build build
pnpm --filter bb-plugin-account-pool typecheck
pnpm --filter bb-plugin-account-pool prepare:bundled
pnpm --filter bb-plugin-account-pool exec vitest run --maxWorkers=2
"""
    with log.open("wb") as report:
        with subprocess.Popen(["git", "archive", tree], cwd=ROOT, stdout=subprocess.PIPE) as archive:
            try:
                result = subprocess.run([
                    "docker", "run", "--rm", "-i", "--label", "io.bb.cleanup=temporary",
                    "--cpus=2", "--memory=5g", "--pids-limit=512",
                    "node:24-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623",
                    "timeout", "680", "sh", "-c", recipe,
                ], stdin=archive.stdout, stdout=report, stderr=report, timeout=740)
            finally:
                archive.stdout.close()
        return result.returncode == 0 and archive.returncode == 0


def git(*args, **kwargs):
    return subprocess.run(["git", "-C", str(ROOT), *args], check=True,
                          capture_output=True, **kwargs).stdout


def rev(ref):
    return git("rev-parse", "--verify", ref).decode().strip()


def changed(left, right):
    return git("diff", "--name-only", left, right, "--", POOL).decode().splitlines()


def save(path, body):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        stream.write(body.encode())
        tmp = stream.name
    os.replace(tmp, path)


def check():
    request = Request("https://api.github.com/repos/get-bb/bb/releases/latest",
                      headers={"User-Agent": "bb-account-pool-release-monitor"})
    with urlopen(request, timeout=20) as response:
        tag = json.load(response)["tag_name"]
    if not re.fullmatch(r"desktop-v\d+\.\d+\.\d+", tag):
        raise ValueError(f"Неизвестный формат стабильного релиза {tag!r}")
    git("fetch", "--quiet", "--depth=1", "--no-tags", REPO + ".git",
        f"+refs/tags/{tag}:refs/pool-monitor/release",
        "+refs/heads/main:refs/pool-monitor/main", timeout=100)
    base, fork, release, main = [rev(ref + "^{commit}") for ref in
                                 (BASE, FORK, "refs/pool-monitor/release", "refs/pool-monitor/main")]
    local = changed(base, fork)
    released = changed(base, release)
    pending = changed(release, main)
    state = json.dumps([base, fork, tag, release, rev(main + ":" + POOL)], ensure_ascii=False)
    marker = STATE / "observed.json"
    force = sys.argv[1:] == ["--verify-current"]
    if not force and marker.exists() and marker.read_text() == state and (STATE / "latest.md").exists():
        return
    patch = git("diff", "--binary", base, fork, "--", POOL)
    with tempfile.TemporaryDirectory() as directory:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(directory) / "index"))
        git("read-tree", release, env=env)
        result = subprocess.run(["git", "apply", "--cached", "--whitespace=nowarn"],
                                cwd=ROOT, env=env, input=patch, capture_output=True) if patch else None
        tree = git("write-tree", env=env).decode().strip() if not result or not result.returncode else None
        main_check = None
        if pending and patch:
            git("read-tree", main, env=env)
            main_check = subprocess.run(["git", "apply", "--cached", "--check", "--whitespace=nowarn"],
                                        cwd=ROOT, env=env, input=patch, capture_output=True)
    conflict = result.stderr.decode(errors="replace").strip() if result and result.returncode else ""
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    title = f"Account Pooler - план для {tag}"
    lines = [f"# {title}", "", f"База форка `{base[:12]}`. Проверенный исходный релиз `{tag}` (`{release[:12]}`).",
             f"Локальный форк `{fork[:12]}`. Основная ветка BB `{main[:12]}`.",
             "", f"Файлов с изменениями в релизе относительно базы: {len(released)}.",
             f"Файлов с дополнительными изменениями в основной ветке: {len(pending)}.",
             "", "## Действия", ""]
    if release != base:
        lines.append(f"1. Подготовить отдельную копию релиза `{tag}` и перенести локальные изменения")
        lines.append("2. Проверить сборку и тесты плагина, выбор аккаунта в двух чатах, адрес выхода каждого прокси и отказ при обрыве связи")
        lines.append("3. После приёмки записать точный SHA релиза в local/upstream-base и обновить local/account-pool")
    else:
        lines.append("Установленная база форка соответствует последнему стабильному релизу.")
    if pending:
        lines.append("\nДо релиза проверить перечисленные изменения из main на пересечение с локальными доработками.")
    if main_check is not None and main_check.returncode:
        lines += ["", "Проверка переноса на main выявила конфликты.", "",
                  "```text", main_check.stderr.decode(errors="replace").strip(), "```"]
    lines += ["", "## Применимость локальных правок к релизу", "",
              "Требуется ручной перенос.\n\n```text\n" + conflict + "\n```" if conflict
              else "Git подтвердил применимость патча к исходникам релиза. Для подтверждения работоспособности нужны сборка и тесты."]
    for name, files in (("Изменения в релизе", released), ("Изменения после релиза", pending),
                        ("Изменения в тех же файлах, что и локальные правки", sorted(set(local) & set(released + pending)))):
        if files:
            lines += ["", "## " + name, ""] + [f"- `{path}`" for path in files]
    lines += ["", f"[Релиз BB]({REPO}/releases/tag/{tag})", ""]
    failed = False
    if tree:
        log = STATE / f"{stamp}-build.log"
        previous = STATE / f"{release}-{tree}.ok"
        if force or not previous.exists():
            try:
                passed = verify_candidate(tree, log)
            except (OSError, subprocess.TimeoutExpired) as exc:
                with log.open("a") as stream:
                    stream.write(str(exc) + "\n")
                passed = False
            if passed:
                save(previous, str(log))
        else:
            passed = True
            log = Path(previous.read_text())
        failed = not passed
        lines += ["## Проверка кандидата", "", "Сборка и тесты прошли." if passed else
                  "Сборка или тесты не прошли. Перед переносом разобрать ошибку в журнале.",
                  "", f"[Журнал проверки]({log})", ""]
    body = "\n".join(lines)
    save(STATE / f"{stamp}.md", body)
    save(STATE / "latest.md", body)
    print(f"{title}. Изменённых файлов в релизе: {len(released)}, после релиза: {len(pending)}. План: {STATE / 'latest.md'}")
    if failed:
        raise SystemExit("Не пройдена проверка кандидата. Подробности сохранены в плане.")
    save(marker, state)


if __name__ == "__main__":
    STATE.mkdir(exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            check()
        except subprocess.CalledProcessError as exc:
            sys.exit(exc.stderr.decode(errors="replace").strip() or str(exc))
