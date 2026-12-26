#!/usr/bin/env python3
"""Comprehensive tests for desktop/documents/pdf.py."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[3]
PDF_MODULE_PATH = REPO_ROOT / 'desktop' / 'documents' / 'pdf.py'
FIXTURE_REPORT_PATH = REPO_ROOT / 'tests' / 'fixtures' / 'pdf' / 'sample-report.json'


def _load_pdf_module():
    spec = importlib.util.spec_from_file_location('skydive_pdf_test', str(PDF_MODULE_PATH))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


pdf_mod = _load_pdf_module()


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_text_pdf(path: Path, pages: list[str], *, title: str = '', rotations: dict[int, int] | None = None) -> Path:
    """Create a real multi-page Chinese/English PDF via pdf_mod.export + optional per-page rotation."""
    pdf_lib, _ = pdf_mod._load_pdf_lib()
    writer = pdf_lib.PdfWriter()
    with tempfile.TemporaryDirectory(prefix='pdf-gen-') as tmp:
        for idx, text in enumerate(pages):
            single = Path(tmp) / f'p{idx + 1}.pdf'
            pdf_mod.run(
                'export',
                [],
                single,
                {
                    'title': title if idx == 0 else '',
                    'text': text,
                    'language': 'zh-CN',
                    'includePageNumbers': False,
                },
            )
            reader = pdf_lib.PdfReader(str(single))
            writer.add_page(reader.pages[0])
            if rotations and (idx + 1) in rotations:
                writer.pages[idx].rotate(rotations[idx + 1])
    with path.open('wb') as fh:
        writer.write(fh)
    return path


def _make_scanned_image_pdf(path: Path, label: str = 'INVOICE 2026 TOTAL 880', *, rotation: int = 0) -> Path:
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new('RGB', (900, 260), 'white')
    draw = ImageDraw.Draw(img)
    font_candidates = [
        '/System/Library/Fonts/Supplemental/Arial.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    ]
    font = None
    for cand in font_candidates:
        if Path(cand).is_file():
            font = ImageFont.truetype(cand, 52)
            break
    if font is None:
        font = ImageFont.load_default()
    draw.text((40, 90), label, fill='black', font=font)

    raw_buf = io.BytesIO()
    img.save(raw_buf, format='PDF', resolution=150.0)
    if rotation == 0:
        path.write_bytes(raw_buf.getvalue())
        return path

    pdf_lib, _ = pdf_mod._load_pdf_lib()
    reader = pdf_lib.PdfReader(io.BytesIO(raw_buf.getvalue()))
    writer = pdf_lib.PdfWriter()
    writer.add_page(reader.pages[0])
    writer.pages[0].rotate(rotation)
    with path.open('wb') as fh:
        writer.write(fh)
    return path


def _encrypt_pdf(src: Path, dst: Path, user_password: str, owner_password: str | None = None) -> Path:
    pdf_lib, _ = pdf_mod._load_pdf_lib()
    reader = pdf_lib.PdfReader(str(src))
    writer = pdf_lib.PdfWriter()
    for p in reader.pages:
        writer.add_page(p)
    if owner_password is not None:
        writer.encrypt(user_password, owner_password)
    else:
        writer.encrypt(user_password)
    with dst.open('wb') as fh:
        writer.write(fh)
    return dst


class TestPdfDocumentModule(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix='skydive-pdf-unit-')
        self.tmp = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_export_bilingual_report_and_reopen_verification(self) -> None:
        report = json.loads(FIXTURE_REPORT_PATH.read_text(encoding='utf-8'))
        out = self.tmp / 'schedule-report.pdf'
        res = pdf_mod.run('export', [], out, report)

        self.assertTrue(out.is_file())
        self.assertGreater(out.stat().st_size, 1000)
        self.assertEqual(res['preview']['verification']['reopened'], True)
        self.assertEqual(res['preview']['verification']['textExtracted'], True)
        self.assertTrue(res['preview']['verification']['embeddedFonts'])
        self.assertEqual(res['preview']['font']['missingGlyphCount'], 0)
        self.assertIn(res['preview']['font']['embeddingPolicy'], ('installable', 'editable', 'preview-print'))

        # Reopen independently with inspect & extract
        insp = pdf_mod.run('inspect', [out], None, {})
        self.assertEqual(insp['preview']['pageCount'], res['preview']['pageCount'])
        self.assertTrue(insp['preview']['allFontsEmbedded'])
        self.assertTrue(all(f['hasToUnicode'] for f in insp['preview']['fonts']))

        ext = pdf_mod.run('extract', [out], None, {'pages': '1'})
        text = ext['preview']['text']
        for phrase in ('工作室日程与双语总结', 'Studio Schedule Report', '实用色彩理论', 'Practical Color Theory', 'Studio 2', '12 seats'):
            self.assertIn(phrase, text)

        # Cross-check with poppler pdftotext & pdffonts when installed locally
        if shutil.which('pdftotext'):
            poppler_text = subprocess.check_output(['pdftotext', str(out), '-']).decode('utf-8')
            self.assertIn('工作室日程与双语总结', poppler_text)
            self.assertIn('Studio Schedule Report', poppler_text)
        if shutil.which('pdffonts'):
            fonts_out = subprocess.check_output(['pdffonts', str(out)]).decode('utf-8')
            self.assertIn('yes', fonts_out)

    def test_export_multipage_wrapping_and_no_fonttools_fallback(self) -> None:
        long_paragraphs = [
            f'第 {i} 节：这是一段较长的中英混合测试段落，用于验证多页自动分页、中英文混排断行与页码渲染（Section {i} bilingual wrapping check）。' * 3
            for i in range(1, 18)
        ]
        out = self.tmp / 'multipage.pdf'
        res = pdf_mod.run(
            'export',
            [],
            out,
            {
                'title': '多页中英报告 Multi-Page Report',
                'sections': [{'heading': '长文本分页测试 Pagination', 'paragraphs': long_paragraphs}],
            },
        )
        self.assertGreaterEqual(res['preview']['pageCount'], 2)
        ext_last = pdf_mod.run('extract', [out], None, {'pages': str(res['preview']['pageCount'])})
        self.assertIn(f'第 {res["preview"]["pageCount"]} / {res["preview"]["pageCount"]} 页', ext_last['preview']['text'])

        # Simulate environment without fontTools.subset (full SFNT extraction path)
        small_ttf = Path('/System/Library/Fonts/Supplemental/Arial.ttf')
        if small_ttf.is_file():
            out_full = self.tmp / 'nosubset.pdf'
            orig_import = __import__

            def block_fonttools(name, *args, **kwargs):
                if name.startswith('fontTools'):
                    raise ImportError('simulated missing fontTools')
                return orig_import(name, *args, **kwargs)

            with mock.patch('builtins.__import__', side_effect=block_fonttools):
                res_full = pdf_mod.run(
                    'export',
                    [],
                    out_full,
                    {
                        'title': 'Full Embed Fallback Test',
                        'text': 'Verifies full SFNT TrueType embedding without fontTools.',
                        'language': 'en',
                        'fontPath': str(small_ttf),
                        'backend': 'builtin',
                    },
                )
            self.assertFalse(res_full['preview']['font']['subsetted'])
            self.assertTrue(res_full['preview']['verification']['textExtracted'])

    def test_font_embedding_rights_and_glyph_coverage_checks(self) -> None:
        # 1. Restricted license font (macOS Songti.ttc[0] has OS/2 fsType=0x0002)
        songti = Path('/System/Library/Fonts/Supplemental/Songti.ttc')
        if songti.is_file():
            info0 = pdf_mod.inspect_local_font(songti, 0)
            if not info0['embeddable']:
                with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
                    pdf_mod.run(
                        'export',
                        [],
                        self.tmp / 'restricted.pdf',
                        {'title': '禁止嵌入测试', 'text': '中文内容', 'fontPath': str(songti), 'fontIndex': 0},
                    )
                self.assertEqual(ctx.exception.code, 'FONT_NOT_EMBEDDABLE')
                self.assertFalse((self.tmp / 'restricted.pdf').exists())

        # 2. Latin-only font missing Chinese glyphs -> strict rejects with exact missing chars
        latin_font = Path('/System/Library/Fonts/Supplemental/Arial.ttf')
        if latin_font.is_file():
            with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
                pdf_mod.run(
                    'export',
                    [],
                    self.tmp / 'missing-glyphs.pdf',
                    {'title': '中文标题', 'text': 'Hello 世界', 'fontPath': str(latin_font)},
                )
            self.assertEqual(ctx.exception.code, 'FONT_GLYPH_MISSING')
            self.assertIn('中', ctx.exception.details.get('missingChars', []))
            self.assertFalse((self.tmp / 'missing-glyphs.pdf').exists())

            # Non-strict mode warns explicitly instead of silently ignoring missing glyphs
            out_warn = self.tmp / 'missing-glyphs-nonstrict.pdf'
            res_warn = pdf_mod.run(
                'export',
                [],
                out_warn,
                {'title': 'Report 中文', 'text': 'Hello 世界', 'fontPath': str(latin_font), 'strictGlyphs': False},
            )
            self.assertTrue(out_warn.is_file())
            self.assertTrue(any('缺少' in w for w in res_warn['warnings']))

    def test_extract_page_ranges_and_missing_pages(self) -> None:
        src = _make_text_pdf(
            self.tmp / 'three-pages.pdf',
            ['第一页 Alpha 内容', '第二页 Beta 内容', '第三页 Gamma 内容'],
        )

        # Specific page range, open-end range, & custom ordering
        res_range = pdf_mod.run('extract', [src], None, {'pages': '2-3'})
        self.assertEqual(res_range['preview']['selectedPages'], [2, 3])
        self.assertNotIn('Alpha', res_range['preview']['text'])
        self.assertIn('Beta', res_range['preview']['text'])
        self.assertIn('Gamma', res_range['preview']['text'])

        res_open_end = pdf_mod.run('extract', [src], None, {'pages': '2-'})
        self.assertEqual(res_open_end['preview']['selectedPages'], [2, 3])

        res_order = pdf_mod.run('extract', [src], None, {'pages': [3, 1]})
        self.assertEqual([p['page'] for p in res_order['preview']['pages']], [3, 1])
        self.assertIn('Gamma', res_order['preview']['pages'][0]['text'])
        self.assertIn('Alpha', res_order['preview']['pages'][1]['text'])

        # Missing/out-of-range page rejected by default
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('extract', [src], None, {'pages': '2-5'})
        self.assertEqual(ctx.exception.code, 'PAGE_OUT_OF_RANGE')
        self.assertEqual(ctx.exception.details['missingPages'], [4, 5])

        # Skip missing pages when explicitly requested
        res_skip = pdf_mod.run('extract', [src], None, {'pages': '2-5', 'skipMissingPages': True})
        self.assertEqual(res_skip['preview']['selectedPages'], [2, 3])
        self.assertEqual(res_skip['preview']['missingPages'], [4, 5])
        self.assertTrue(any('缺失页码' in w for w in res_skip['warnings']))

        # Invalid syntax rejected
        for bad in ('', '0', '3-1', 'abc', '-1'):
            with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
                pdf_mod.run('extract', [src], None, {'pages': bad})
            self.assertEqual(ctx.exception.code, 'INVALID_OPTIONS')

    def test_merge_preserves_input_order_rotations_and_readonly_inputs(self) -> None:
        p1 = _make_text_pdf(self.tmp / 'first.pdf', ['文档一第1页 DOC1-P1', '文档一第2页 DOC1-P2'], rotations={2: 90})
        p2 = _make_text_pdf(self.tmp / 'second.pdf', ['文档二第1页 DOC2-P1'], rotations={1: 180})
        p3 = _make_text_pdf(self.tmp / 'third.pdf', ['文档三第1页 DOC3-P1', '文档三第2页 DOC3-P2'])

        # Mark inputs read-only (0o444) to mirror the document runner
        hashes_before = {}
        for p in (p1, p2, p3):
            os.chmod(p, 0o444)
            hashes_before[p] = _sha256(p)

        try:
            merged = self.tmp / 'merged.pdf'
            res = pdf_mod.run('merge', [p1, p2, p3], merged, {})
            self.assertEqual(res['preview']['pageCount'], 5)
            self.assertEqual(res['preview']['inputOrder'], ['first.pdf', 'second.pdf', 'third.pdf'])
            self.assertTrue(res['preview']['verification']['orderVerified'])
            self.assertTrue(res['preview']['verification']['rotationsVerified'])

            # Independently reopen & verify order and rotations
            ext = pdf_mod.run('extract', [merged], None, {})
            pages = ext['preview']['pages']
            self.assertEqual(len(pages), 5)
            expected_tokens = ['DOC1-P1', 'DOC1-P2', 'DOC2-P1', 'DOC3-P1', 'DOC3-P2']
            expected_rots = [0, 90, 180, 0, 0]
            for idx, (tok, rot) in enumerate(zip(expected_tokens, expected_rots)):
                self.assertIn(tok, pages[idx]['text'])
                self.assertEqual(pages[idx]['rotation'], rot)

            # Verify read-only inputs untouched
            for p, digest in hashes_before.items():
                self.assertEqual(_sha256(p), digest)

            # Merge with per-input pageRanges
            merged_sub = self.tmp / 'merged-sub.pdf'
            res_sub = pdf_mod.run('merge', [p3, p1], merged_sub, {'pageRanges': ['2', '1']})
            self.assertEqual(res_sub['preview']['pageCount'], 2)
            ext_sub = pdf_mod.run('extract', [merged_sub], None, {})
            self.assertIn('DOC3-P2', ext_sub['preview']['pages'][0]['text'])
            self.assertIn('DOC1-P1', ext_sub['preview']['pages'][1]['text'])
        finally:
            for p in (p1, p2, p3):
                os.chmod(p, stat.S_IRUSR | stat.S_IWUSR)

    def test_split_preserves_order_and_rotations(self) -> None:
        src = _make_text_pdf(
            self.tmp / 'four-pages.pdf',
            ['第1页 ONE', '第2页 TWO', '第3页 THREE', '第4页 FOUR'],
            rotations={2: 270, 4: 90},
        )
        part1 = self.tmp / 'part-1.pdf'
        part2 = self.tmp / 'part-2.pdf'

        r1 = pdf_mod.run('split', [src], part1, {'pages': '1-2'})
        r2 = pdf_mod.run('split', [src], part2, {'pages': '4,3'})
        self.assertEqual(r1['preview']['pageCount'], 2)
        self.assertEqual(r2['preview']['pageCount'], 2)

        e1 = pdf_mod.run('extract', [part1], None, {})
        self.assertIn('ONE', e1['preview']['pages'][0]['text'])
        self.assertIn('TWO', e1['preview']['pages'][1]['text'])
        self.assertEqual(e1['preview']['pages'][1]['rotation'], 270)

        e2 = pdf_mod.run('extract', [part2], None, {})
        self.assertIn('FOUR', e2['preview']['pages'][0]['text'])
        self.assertEqual(e2['preview']['pages'][0]['rotation'], 90)
        self.assertIn('THREE', e2['preview']['pages'][1]['text'])
        self.assertEqual(e2['preview']['pages'][1]['rotation'], 0)

    def test_rotated_page_inspection_and_dimensions(self) -> None:
        src = _make_text_pdf(self.tmp / 'rotated.pdf', ['正常页', '横屏旋转页 Rotated 90'], rotations={2: 90})
        insp = pdf_mod.run('inspect', [src], None, {})
        self.assertEqual(insp['preview']['rotatedPages'], [{'page': 2, 'rotation': 90}])
        p2 = insp['preview']['pages'][1]
        self.assertEqual(p2['rotation'], 90)
        self.assertAlmostEqual(p2['effectiveWidth'], p2['height'], delta=0.5)
        self.assertAlmostEqual(p2['effectiveHeight'], p2['width'], delta=0.5)

    def test_encrypted_pdf_handling(self) -> None:
        plain = _make_text_pdf(self.tmp / 'plain.pdf', ['机密文档 Secret Page 1', '机密文档 Secret Page 2'])
        enc = _encrypt_pdf(plain, self.tmp / 'locked.pdf', 's3cr3t!')

        # Without password -> ENCRYPTED_FILE
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('inspect', [enc], None, {})
        self.assertEqual(ctx.exception.code, 'ENCRYPTED_FILE')
        self.assertEqual(ctx.exception.details.get('passwordProvided'), False)

        # Wrong password -> ENCRYPTED_FILE without leaking password
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('extract', [enc], None, {'password': 'wrong-password'})
        self.assertEqual(ctx.exception.code, 'ENCRYPTED_FILE')
        self.assertNotIn('wrong-password', ctx.exception.message)
        self.assertNotIn('wrong-password', json.dumps(ctx.exception.details))

        # Right password -> inspect, extract, split succeed
        insp = pdf_mod.run('inspect', [enc], None, {'password': 's3cr3t!'})
        self.assertTrue(insp['preview']['isEncrypted'])
        self.assertEqual(insp['preview']['pageCount'], 2)

        ext = pdf_mod.run('extract', [enc], None, {'password': 's3cr3t!', 'pages': '2'})
        self.assertIn('Secret Page 2', ext['preview']['text'])

        # Owner-only (empty user password) opens cleanly with warning
        owner_only = _encrypt_pdf(plain, self.tmp / 'owner-only.pdf', '', owner_password='owner-secret')
        insp_owner = pdf_mod.run('inspect', [owner_only], None, {})
        self.assertEqual(insp_owner['preview']['pageCount'], 2)
        self.assertTrue(any('所有者权限' in w for w in insp_owner['warnings']))

    def test_scanned_pdf_unrecognized_and_optional_local_ocr(self) -> None:
        text_pdf = _make_text_pdf(self.tmp / 'p-text.pdf', ['第一页原生文字 Native Text'])
        scan_pdf = _make_scanned_image_pdf(self.tmp / 'p-scan.pdf', 'INVOICE 2026 TOTAL 880')
        mixed = self.tmp / 'mixed-scan.pdf'
        pdf_mod.run('merge', [text_pdf, scan_pdf], mixed, {})

        # Default (ocr=False): explicitly marks page 2 as unrecognized scanned page
        no_ocr = pdf_mod.run('extract', [mixed], None, {})
        self.assertEqual(no_ocr['preview']['unrecognizedPages'], [2])
        self.assertEqual(no_ocr['preview']['pages'][0]['status'], 'text')
        self.assertEqual(no_ocr['preview']['pages'][1]['status'], 'unrecognized_scanned')
        self.assertTrue(no_ocr['preview']['pages'][1]['needsOcr'])
        self.assertTrue(any('未识别' in w for w in no_ocr['warnings']))

        # Optional local OCR with custom injected runner (tests CJK space cleanup too)
        calls = []

        def fake_local_ocr(png_bytes: bytes, page_num: int, lang: str) -> str:
            calls.append((len(png_bytes), page_num, lang))
            return '发 票 编 号 2026'

        with_mock_ocr = pdf_mod.run(
            'extract',
            [mixed],
            None,
            {'ocr': 'auto', 'language': 'zh-CN', 'ocrRunner': fake_local_ocr},
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], 2)
        self.assertEqual(calls[0][2], 'chi_sim+eng')
        self.assertEqual(with_mock_ocr['preview']['ocrPages'], [2])
        self.assertEqual(with_mock_ocr['preview']['unrecognizedPages'], [])
        self.assertIn('发票编号 2026', with_mock_ocr['preview']['pages'][1]['text'])

        # Real local Tesseract OCR end-to-end when tesseract is installed on host
        if shutil.which('tesseract'):
            real_ocr = pdf_mod.run('extract', [mixed], None, {'ocr': 'auto', 'language': 'en'})
            self.assertEqual(real_ocr['preview']['ocrPages'], [2])
            self.assertEqual(real_ocr['preview']['unrecognizedPages'], [])
            self.assertIn('INVOICE', real_ocr['preview']['pages'][1]['text'].upper())
            self.assertIn('2026', real_ocr['preview']['pages'][1]['text'])

        # Graceful degradation when tesseract is unavailable
        with mock.patch.object(pdf_mod, '_probe_tesseract_langs', return_value=(False, set())):
            degraded = pdf_mod.run('extract', [mixed], None, {'ocr': 'auto', 'language': 'en'})
            self.assertEqual(degraded['preview']['unrecognizedPages'], [2])
            self.assertEqual(degraded['preview']['pages'][1]['status'], 'unrecognized_ocr_unavailable')
            self.assertIn('Native Text', degraded['preview']['text'])
            self.assertTrue(any('tesseract' in w.lower() for w in degraded['warnings']))

            with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
                pdf_mod.run('extract', [mixed], None, {'ocr': 'auto', 'language': 'en', 'requireOcr': True})
            self.assertEqual(ctx.exception.code, 'MISSING_DEPENDENCY')

    def test_tesseract_env_sanitization(self) -> None:
        win = pdf_mod._tesseract_env(
            {
                'Path': 'C:\\Tesseract',
                'SystemRoot': 'C:\\Windows',
                'windir': 'C:\\Windows',
                'OPENAI_API_KEY': 'sk-secret',
            },
            platform='win32',
        )
        self.assertEqual(win['PATH'], 'C:\\Tesseract')
        self.assertEqual(win['WINDIR'], 'C:\\Windows')
        self.assertNotIn('OPENAI_API_KEY', win)

        posix = pdf_mod._tesseract_env({'PATH': '/usr/bin', 'ANTHROPIC_API_KEY': 'secret'}, platform='darwin')
        self.assertEqual(posix['PATH'], '/usr/bin')
        self.assertNotIn('ANTHROPIC_API_KEY', posix)

    def test_corrupted_and_huge_files(self) -> None:
        # Empty file
        empty = self.tmp / 'empty.pdf'
        empty.write_bytes(b'')
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('inspect', [empty], None, {})
        self.assertEqual(ctx.exception.code, 'FILE_CORRUPT')

        # Non-PDF bytes
        not_pdf = self.tmp / 'not.pdf'
        not_pdf.write_bytes(b'hello this is plain text, not a pdf')
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('extract', [not_pdf], None, {})
        self.assertEqual(ctx.exception.code, 'FILE_CORRUPT')

        # Truncated PDF header
        trunc = self.tmp / 'truncated.pdf'
        trunc.write_bytes(b'%PDF-1.4\n1 0 obj\n<< /Type /Catalog')
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('inspect', [trunc], None, {})
        self.assertEqual(ctx.exception.code, 'FILE_CORRUPT')

        # Huge file rejected before loading into memory (sparse 120MB file + custom low limit)
        huge = self.tmp / 'huge.pdf'
        with huge.open('wb') as fh:
            fh.write(b'%PDF-1.4\n')
            fh.seek(105 * 1024 * 1024)
            fh.write(b'\n%%EOF\n')
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('inspect', [huge], None, {})
        self.assertEqual(ctx.exception.code, 'FILE_TOO_LARGE')

        # Max pages guard allows narrowed pages selection
        many = _make_text_pdf(self.tmp / 'many.pdf', [f'第 {i} 页' for i in range(1, 7)])
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('extract', [many], None, {'maxPages': 3})
        self.assertEqual(ctx.exception.code, 'FILE_TOO_LARGE')
        narrow = pdf_mod.run('extract', [many], None, {'pages': '1-2', 'maxPages': 3})
        self.assertEqual(narrow['preview']['selectedPages'], [1, 2])

    def test_cancellation_aborts_cleanly_without_partial_output(self) -> None:
        src = _make_text_pdf(self.tmp / 'cancel-src.pdf', ['页1', '页2', '页3', '页4'])
        out = self.tmp / 'cancelled-out.pdf'

        # 1. Cooperative cancelCheck callback triggers mid-split
        checks = 0

        def cancel_after_two() -> bool:
            nonlocal checks
            checks += 1
            return checks >= 4

        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('split', [src], out, {'pages': '1-4', 'cancelCheck': cancel_after_two})
        self.assertEqual(ctx.exception.code, 'CANCELLED')
        self.assertFalse(out.exists())
        self.assertEqual([p.name for p in self.tmp.glob('.skydive-pdf-*.tmp.pdf')], [])

        # 2. Sentinel cancelFlagFile triggers immediately
        flag = self.tmp / 'stop.flag'
        flag.write_text('cancel', encoding='utf-8')
        out2 = self.tmp / 'cancelled-export.pdf'
        with self.assertRaises(pdf_mod.DocumentToolError) as ctx:
            pdf_mod.run('export', [], out2, {'title': '取消测试', 'text': '不应输出', 'cancelFlagFile': str(flag)})
        self.assertEqual(ctx.exception.code, 'CANCELLED')
        self.assertFalse(out2.exists())


if __name__ == '__main__':
    unittest.main()
