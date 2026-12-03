import argparse
import datetime
import hashlib
import json
from pathlib import Path
import sys

AUTOMATED = ('build', 'typecheck', 'tests', 'bootSmoke', 'nativeDependencies', 'artifactVerified')
MANUAL = ('manualUi', 'manualProxy', 'manualFingerprint')
IDENTITY = ('bbVersion', 'upstreamCommit', 'forkCommit', 'tree', 'policy', 'cacheKey')


def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify(report_path, acceptance_path):
    report = json.loads(Path(report_path).read_text())
    if report.get('schemaVersion') != 1 or report.get('status') != 'candidate_ready' or report.get('installed') is not False:
        raise ValueError('Кандидат не готов к приемке')
    if any(not isinstance(report.get(key), str) or not report[key] for key in IDENTITY):
        raise ValueError('Не указана полная версия исходников кандидата')
    if sha(report['artifact']) != report.get('artifactSha256') or sha(report['metadata']) != report.get('metadataSha256'):
        raise ValueError('Контрольная сумма кандидата не совпадает')
    metadata = json.loads(Path(report['metadata']).read_text())
    if any(metadata.get(key) != report[key] for key in IDENTITY):
        raise ValueError('Метаданные относятся к другому кандидату')
    if any(report.get('checks', {}).get(key) is not True or metadata.get('checks', {}).get(key) is not True for key in AUTOMATED):
        raise ValueError('Автоматические проверки пройдены не полностью')
    acceptance = json.loads(Path(acceptance_path).read_text())
    if any(acceptance.get(key) != report.get(key) for key in ('artifactSha256', 'upstreamCommit', 'forkCommit')):
        raise ValueError('Приемка относится к другому кандидату')
    if any(acceptance.get(key) is not True for key in MANUAL):
        raise ValueError('Нужна приемка интерфейса, прокси и исходящих параметров')
    accepted_at = datetime.datetime.fromisoformat(acceptance.get('acceptedAt', ''))
    if accepted_at.utcoffset() is None:
        raise ValueError('Время приемки должно содержать часовой пояс')
    return Path(report['artifact'])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('report', type=Path)
    parser.add_argument('--acceptance', type=Path, required=True)
    args = parser.parse_args()
    try:
        artifact = verify(args.report, args.acceptance)
    except (OSError, ValueError, KeyError) as err:
        print(f'Обновление заблокировано: {err}', file=sys.stderr)
        return 1
    print(f'Проверки и приемка подтверждены. Артефакт: {artifact}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
