import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import admin_health as health


class HealthTest(unittest.TestCase):
    def test_setup_plan_does_not_create_instance(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / 'not-created'
            result = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / 'setup.py'),
                                     '--plan', '--no-service', '--home', str(home)],
                                    capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('no changes made', result.stdout)
            self.assertFalse(home.exists())

    def test_minimum_status_handles_prereleases_and_unknown_versions(self):
        self.assertEqual(health.minimum_status('13.0.0rc1', '13.0.0'), 'below minimum')
        self.assertEqual(health.minimum_status('13.0', '13.0.0'), 'meets minimum')
        self.assertEqual(health.minimum_status('unknown', '13.0.0'), 'unknown')
        self.assertEqual(health.minimum_status(None, '13.0.0'), 'missing')
        self.assertEqual(health.minimum_status('13.0.0', None), 'unknown')

    def test_baseline_reports_changes_without_treating_them_as_malware(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'code'
            root.mkdir()
            (root / 'static').mkdir()
            (root / 'app.py').write_text('before')
            (root / 'static' / 'one.js').write_text('one')
            (root / 'static' / 'custom.css').write_text('user style')
            baseline = Path(tmp) / 'baseline.json'
            self.assertEqual(health.create_baseline(root, baseline, '1.0'), 2)
            self.assertEqual(health.integrity(root, baseline)['status'], 'matches baseline')
            with self.assertRaises(FileExistsError):
                health.create_baseline(root, baseline, '1.0')
            (root / 'app.py').write_text('after')
            (root / 'static' / 'one.js').unlink()
            (root / 'static' / 'two.js').write_text('two')
            (root / 'static' / 'custom.css').write_text('changed by administrator')
            result = health.integrity(root, baseline)
            self.assertEqual({(x['path'], x['state']) for x in result['changes']},
                             {('app.py', 'changed'), ('static/one.js', 'missing'), ('static/two.js', 'new')})
            self.assertNotEqual(result['changes'][1].get('actual'), result['changes'][1].get('expected'))

    def test_invalid_and_missing_baseline_are_not_matches(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'baseline.json'
            self.assertEqual(health.integrity(tmp, path)['status'], 'not configured')
            path.write_text('{"format": 1, "files": {"x": "invalid"}}')
            self.assertEqual(health.integrity(tmp, path)['status'], 'baseline unreadable')

    def test_vulnerability_query_is_limited_to_names_and_versions(self):
        payload = {'results': [{'vulns': [{'id': 'PYSEC-2025-1'}], 'next_page_token': 'more'}, {}]}
        class Opener:
            def open(self, req, timeout):
                self.req = req
                return io.BytesIO(json.dumps(payload).encode())
        opener = Opener()
        packages = [{'name': 'Pillow', 'version': '1.0', 'location': 'secret path'},
                    {'name': 'brotli', 'version': None}, {'name': 'qrcode', 'version': '2.0'}]
        with patch.object(health.urllib.request, 'build_opener', return_value=opener):
            result = health.vulnerabilities(packages)
        sent = json.loads(opener.req.data)
        self.assertNotIn('secret path', str(sent))
        self.assertEqual(len(sent['queries']), 2)
        self.assertEqual(result['findings'][0]['url'], 'https://osv.dev/vulnerability/PYSEC-2025-1')
        self.assertEqual(result['findings'][0]['package'], 'Pillow')
        self.assertEqual(result['incomplete'], ['Pillow'])

    def test_incomplete_vulnerability_result_is_an_error(self):
        class Opener:
            def open(self, req, timeout):
                return io.BytesIO(b'{"results": []}')
        with patch.object(health.urllib.request, 'build_opener', return_value=Opener()):
            with self.assertRaises(ValueError):
                health.vulnerabilities([{'name': 'Pillow', 'version': '1'}])


if __name__ == '__main__':
    unittest.main()
