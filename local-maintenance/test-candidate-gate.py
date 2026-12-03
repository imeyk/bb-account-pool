import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('candidate_gate', Path(__file__).with_name('candidate-gate.py'))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class CandidateGateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        artifact = self.root / 'candidate.tar.gz'
        artifact.write_bytes(b'checked artifact')
        self.report = dict(schemaVersion=1, status='candidate_ready', installed=False,
                           bbVersion='0.52.0', upstreamCommit='upstream', forkCommit='fork',
                           tree='tree', policy='policy', cacheKey='cache', artifact=str(artifact),
                           artifactSha256=gate.sha(artifact), checks={key: True for key in gate.AUTOMATED})
        self.metadata = self.root / 'metadata.json'
        self.metadata.write_text(json.dumps(self.report))
        self.report.update(metadata=str(self.metadata), metadataSha256=gate.sha(self.metadata))
        self.acceptance = {key: self.report[key] for key in ('artifactSha256', 'upstreamCommit', 'forkCommit')}
        self.acceptance.update({key: True for key in gate.MANUAL})
        self.acceptance['acceptedAt'] = '2026-12-03T15:00:00+05:00'

    def check(self):
        report = self.root / 'latest.json'
        acceptance = self.root / 'acceptance.json'
        report.write_text(json.dumps(self.report))
        acceptance.write_text(json.dumps(self.acceptance))
        return gate.verify(report, acceptance)

    def test_exact_checked_and_accepted_artifact_passes(self):
        self.assertEqual(self.check(), Path(self.report['artifact']))

    def test_without_manual_acceptance_refuses(self):
        self.acceptance['manualProxy'] = False
        with self.assertRaisesRegex(ValueError, 'приемка'):
            self.check()

    def test_tampered_artifact_refuses(self):
        Path(self.report['artifact']).write_bytes(b'replaced')
        with self.assertRaisesRegex(ValueError, 'сумма'):
            self.check()

    def test_acceptance_for_other_source_refuses(self):
        self.acceptance['forkCommit'] = 'other fork'
        with self.assertRaisesRegex(ValueError, 'другому'):
            self.check()

    def test_blocked_report_never_passes(self):
        self.report['status'] = 'blocked'
        with self.assertRaisesRegex(ValueError, 'не готов'):
            self.check()

    def test_unverified_automated_check_refuses(self):
        self.report['checks']['nativeDependencies'] = False
        with self.assertRaisesRegex(ValueError, 'Автоматические'):
            self.check()


if __name__ == '__main__':
    unittest.main()
