"""Tests for optional editor integrity, safe design output and revision handling."""
import concurrent.futures
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HOME = tempfile.TemporaryDirectory(prefix='corium-design-test-')
os.environ['STRATA_HOME'] = HOME.name
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import core
import design_studio as design
import files
core.init_db()


class DesignTest(unittest.TestCase):
    def setUp(self):
        db = core.connect()
        with db:
            db.execute('DELETE FROM design_state')
            db.execute('DELETE FROM design_revision')
        db.close()
        self.project = {'form_position': 'right', 'nodes': [{'tag': 'section', 'style': {'color': '#123456'},
                          'children': [{'tag': 'h1', 'style': {}, 'children': [{'tag': 'text', 'text': 'Hello <script>alert(1)</script>'}]}]}]}

    def test_escaped_text_and_protected_style_allowlist(self):
        rendered = design.render(self.project)
        self.assertNotIn('<script>', rendered)
        self.assertIn('&lt;script&gt;', rendered)
        brace = {'nodes': [{'tag': 'text', 'text': '{{evil}}'}]}
        self.assertNotIn('{{evil}}', design.render(brace))
        for evil in ({'tag': 'script', 'style': {}, 'children': []},
                     {'tag': 'div', 'style': {'background-color': 'url(https://evil.example/x)'}, 'children': []},
                     {'tag': 'div', 'style': {'color': 'red;display:none'}, 'children': []},
                     {'tag': 'form', 'style': {}, 'children': []},
                     {'tag': 'div', 'style': {}, 'children': [], 'onclick': 'evil()'}):
            with self.subTest(evil=evil), self.assertRaises(ValueError):
                design.validate({'nodes': [evil]})

    def test_html_fragments_use_the_design_validation_rules(self):
        nodes = design.import_html('<section style="padding: 24px; color: #123456"><h1>Hello &amp; welcome</h1><a href="/home">Home</a><br></section>')
        rendered = design.render({'nodes': nodes})
        self.assertIn('Hello &amp; welcome', rendered)
        self.assertIn('padding:24px', rendered)
        self.assertIn('href="/home"', rendered)
        for source in ('<script>alert(1)</script>', '<form></form>', '<p onclick="evil()">x</p>',
                       '<a href="javascript:alert(1)">x</a>', '<img src="https://example.org/a.png">',
                       '<div style="background-color:url(https://example.org/a)"></div>',
                       '<div><p>unclosed</div>', '<!doctype html><p>full document</p>'):
            with self.subTest(source=source), self.assertRaises(ValueError):
                design.import_html(source)

    def test_login_preview_uses_real_inert_template_and_empty_design_keeps_background(self):
        empty = {'nodes': [], 'form_position': 'center'}
        self.assertNotIn('class="login-design"', design.decoration(empty))
        page = design.preview_login(empty)
        self.assertIn('class="lock"', page)
        self.assertIn('<input disabled name="password"', page)
        self.assertIn('action=""', page)
        self.assertNotIn('<script', page.lower())
        self.assertIn(":root {", page)
        self.assertNotIn("600;800&display=swap", page)
        self.assertIn("form-action 'none'", page)
        self.assertNotIn('autofocus', page)
        decorated = design.preview_login(self.project)
        self.assertIn('class="login-design"', decorated)
        self.assertIn(' sandbox ', decorated)

    def test_local_recovery_restores_default_without_erasing_draft(self):
        saved = design.save('login', self.project, 'owner', None)
        design.publish(saved['draft'])
        design.reset_login_local()
        self.assertIsNone(design.published_login())
        self.assertEqual(design.state('login')['draft'], saved['draft'])

    def test_protected_form_colors_are_validated_and_applied(self):
        colors = {'background': '#ffffff', 'text': '#111111', 'accent': '#aa2200', 'border': '#333333', 'radius': 12}
        project = dict(self.project, form_style=colors)
        draft = design.save('login', project, 'owner', None)
        design.publish(draft['draft'])
        decoration = design.login_decoration()
        self.assertIn('border-radius:12px', decoration)
        self.assertIn('--color-accent:#aa2200', decoration)
        self.assertIn(' sandbox ', decoration)
        with self.assertRaises(ValueError):
            design.validate(dict(self.project, form_style=dict(colors, background='red;} body{display:none')))
        with self.assertRaises(ValueError):
            design.validate(dict(self.project, form_style=dict(colors, radius=500)))

    def test_links_cannot_use_script_schemes_or_template_syntax(self):
        link = {'tag': 'a', 'style': {}, 'href': '/home', 'children': [{'tag': 'text', 'text': 'Home'}]}
        self.assertIn('href="/home"', design.render({'nodes': [link]}))
        for href in ('javascript:alert(1)', '//evil.example', '/\\evil.example', 'https://user:pass@example.org/'):
            with self.subTest(href=href), self.assertRaises(ValueError):
                design.validate({'nodes': [dict(link, href=href)]})
        self.assertNotIn('{{test}}', design.render({'nodes': [dict(link, href='/{{test}}')]}))

    def test_images_are_embedded_and_external_urls_rejected(self):
        image = {'tag': 'img', 'style': {'width': '50px'}, 'children': [],
                 'src': 'data:image/png;base64,iVBORw0KGgo=', 'alt': 'logo'}
        self.assertIn('src="data:image/png;base64,', design.render({'nodes': [image]}))
        for src in ('https://example.com/logo.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/png;base64,YmFk'):
            with self.subTest(src=src), self.assertRaises(ValueError):
                design.validate({'nodes': [dict(image, src=src)]})

    def test_drafts_publish_restore_and_optimistic_conflict(self):
        first = design.save('login', self.project, 'owner', None)
        rid = first['draft']
        self.assertIsNone(design.published_login())
        design.publish(rid)
        self.assertEqual(design.published_login()['form_position'], 'right')
        with self.assertRaises(ValueError):
            design.save('login', self.project, 'owner', None)
        with self.assertRaises(ValueError):
            design.publish(999999)
        self.assertEqual(design.revision('login', rid), design.validate(self.project))
        design.publish(None)
        self.assertIsNone(design.published_login())
        self.assertEqual(design.state('login')['draft'], rid)

    def test_exclusive_error_page_creation_does_not_overwrite_competing_writer(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'page.html'
            def create(text):
                try:
                    files.write_text('owner', 1, '/page.html', text, create=True, exclusive_create=True)
                    return 'created'
                except files.FileError as e:
                    return e.code
            with mock.patch.object(files, 'get_mount', return_value={'id': 1}), \
                 mock.patch.object(files, 'resolve', return_value=(str(target), ['page.html'])), \
                 mock.patch.object(files, 'purge_targets', return_value=[]):
                with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                    outcomes = list(pool.map(create, ['first', 'second']))
            self.assertCountEqual(outcomes, ['created', 409])
            self.assertIn(target.read_text(), ('first', 'second'))

    def test_uninstall_preserves_designs_and_unrelated_files(self):
        saved = design.save('login', self.project, 'owner', None)
        design.publish(saved['draft'])
        target = Path(design.asset_dir())
        target.mkdir(parents=True, exist_ok=True)
        (target / 'grapes.min.js').write_bytes(b'tampered')
        (target / 'unrelated.txt').write_text('keep me')
        self.assertIsNone(design.asset('grapes.min.js'))
        design.uninstall()
        self.assertFalse((target / 'grapes.min.js').exists())
        self.assertEqual((target / 'unrelated.txt').read_text(), 'keep me')
        self.assertEqual(design.published_login()['form_position'], 'right')

    def test_bad_download_never_installs_files(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, size): return b'untrusted download'
        class Opener:
            def open(self, request, timeout): return Response()
        with mock.patch.object(design.urllib.request, 'build_opener', return_value=Opener()):
            with self.assertRaises(ValueError):
                design.install()
        self.assertFalse(design.installed())
        self.assertFalse(Path(design.asset_dir()).exists())


if __name__ == '__main__':
    unittest.main()
