"""Generated real documents exercise extraction; network boundary is deterministic."""
import hashlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError

import fitz
from docx import Document
from python_core.executor import document_parse as parser
from python_core.shared.service.runtime_service import RuntimeService


class DocumentParseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.pdf = self.root / 'sample.pdf'
        with fitz.open() as doc:
            doc.set_metadata({'title': 'Sample PDF'})
            doc.new_page().insert_text((72, 72), 'First page')
            doc.new_page().insert_text((72, 72), 'Second page')
            doc.save(self.pdf)
        self.docx = self.root / 'sample.docx'
        doc = Document()
        doc.core_properties.title = 'Sample DOCX'
        doc.add_heading('标题', 1)
        doc.add_paragraph('中文🙂 paragraph')
        table = doc.add_table(rows=2, cols=2)
        for row, values in zip(table.rows, [('A', 'B'), ('甲', '乙')]):
            for cell, value in zip(row.cells, values):
                cell.text = value
        doc.add_paragraph('After table')
        doc.save(self.docx)

    def parse(self, **args):
        return parser.parse_document(args, lambda p: self.root / p)

    def assert_anchors(self, result):
        self.assertTrue(result['ok'], result)
        end = 0
        for i, block in enumerate(result['blocks']):
            self.assertEqual(block['index'], i)
            self.assertEqual(block['char_start'], end + (2 if i else 0))
            self.assertEqual(result['text'][block['char_start']:block['char_end']], block['text'])
            end = block['char_end']
        self.assertEqual(end, len(result['text']))
        self.assertEqual(result['text'], '\n\n'.join(b['text'] for b in result['blocks']))

    def test_pdf(self):
        result = self.parse(path='sample.pdf')
        self.assert_anchors(result)
        self.assertEqual(result['metadata']['page_count'], 2)
        self.assertEqual(result['metadata']['title'], 'Sample PDF')
        self.assertEqual(result['metadata']['sha256'], hashlib.sha256(self.pdf.read_bytes()).hexdigest())
        self.assertEqual([b['page'] for b in result['blocks']], [1, 2])
        self.assertEqual(result['text'], 'First page\n\nSecond page')

    def test_docx(self):
        result = self.parse(file_path=str(self.docx))
        self.assert_anchors(result)
        self.assertIsNone(result['metadata']['page_count'])
        self.assertEqual(result['metadata']['title'], 'Sample DOCX')
        self.assertEqual([b['type'] for b in result['blocks']], ['heading', 'paragraph', 'table', 'paragraph'])
        self.assertTrue(all(b['page'] is None for b in result['blocks']))
        self.assertEqual(result['text'], '标题\n\n中文🙂 paragraph\n\nA\tB\n甲\t乙\n\nAfter table')

    def test_missing_unsupported_invalid(self):
        self.assertIn('File not found', self.parse(path='missing.pdf')['error'])
        (self.root / 'test.txt').write_text('plain text')
        self.assertIn('Unsupported', self.parse(path='test.txt')['error'])
        for args in ({}, {'path': 1}, {'path':'x','url':'https://example.com/x'}):
            self.assertFalse(self.parse(**args)['ok'])

    def test_url_download_and_cleanup(self):
        for path in (self.pdf, self.docx):
            with self.subTest(path=path), patch.object(parser, 'build_opener') as opener:
                opener.return_value.open.return_value = io.BytesIO(path.read_bytes())
                original = parser._parse
                downloaded = []
                def capture(path):
                    downloaded.append(path)
                    return original(path)
                with patch.object(parser, '_parse', side_effect=capture):
                    result = self.parse(url='https://bucket.cos.example/object?signature=secret')
                self.assert_anchors(result)
                self.assertFalse(downloaded[0].exists())
                self.assertEqual(result['text'], self.parse(path=str(path))['text'])

    def test_download_failure(self):
        with patch.object(parser, 'build_opener') as opener:
            opener.return_value.open.side_effect = URLError('https://example.com?secret')
            result = self.parse(url='https://example.com/file.pdf')
        self.assertIn('Download failed', result['error'])
        self.assertNotIn('secret', result['error'])
        self.assertIn('only HTTPS', self.parse(url='http://example.com/file.pdf')['error'])
        with self.assertRaises(parser.DocumentError):
            parser.HTTPSRedirectHandler().redirect_request(None, None, 302, '', {}, 'http://example.com')

    def test_missing_dependencies(self):
        for path, package in ((self.pdf, 'PyMuPDF'), (self.docx, 'python-docx')):
            with patch.object(parser.importlib, 'import_module', side_effect=ImportError):
                result = self.parse(path=str(path))
            self.assertIn('python -m pip install ' + package, result['error'])

    def test_size_limit_and_corrupt_document(self):
        with patch.object(parser, 'MAX_BYTES', 1):
            self.assertIn('limit', self.parse(path='sample.pdf')['error'])
            with patch.object(parser, 'build_opener') as opener:
                opener.return_value.open.return_value = io.BytesIO(b'large')
                self.assertIn('limit', self.parse(url='https://example.com/x')['error'])
        self.pdf.write_bytes(b'%PDF-1.7 invalid')
        self.assertIn('Document parse failed', self.parse(path='sample.pdf')['error'])

    def test_runtime_dispatch_and_path_policy(self):
        service = object.__new__(RuntimeService)
        with patch.object(service, '_resolve_workspace_path', return_value=self.pdf) as resolve:
            result = service._run_local_tool_task('local_document_parse', {'path': 'sample.pdf'})
            self.assert_anchors(result)
            resolve.assert_called_once_with('sample.pdf')
        with patch.object(service, '_resolve_workspace_path', side_effect=PermissionError):
            self.assertFalse(service._run_local_tool_task('local_document_parse', {'path': '../x'})['ok'])


if __name__ == '__main__':
    unittest.main()
