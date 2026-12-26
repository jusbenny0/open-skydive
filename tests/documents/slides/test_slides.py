"""Unit and integration tests for desktop/documents/slides.py."""

from __future__ import annotations

import hashlib
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from PIL import Image
from pptx import Presentation
from pptx.util import Inches, Pt

REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO_ROOT / 'desktop' / 'documents'))

import slides  # noqa: E402

FIXTURES_DIR = REPO_ROOT / 'tests' / 'fixtures' / 'pptx'
TEMPLATE_PPTX = FIXTURES_DIR / 'template-quotes.pptx'
LANDSCAPE_PNG = FIXTURES_DIR / 'quote-comparison.png'
PORTRAIT_PNG = FIXTURES_DIR / 'kit-portrait.png'


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class SlidesModuleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix='skydive-slides-test-'))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_inspect_full_and_filtered_by_page_and_title(self) -> None:
        res = slides.run('inspect', [TEMPLATE_PPTX], None, {})
        self.assertEqual(res['changes'], [])
        preview = res['preview']
        self.assertEqual(preview['slideCount'], 2)
        self.assertEqual(preview['matchedCount'], 2)
        self.assertEqual(preview['titles'], ['{{deck_title}}', '{{section_title}}'])
        self.assertEqual(preview['theme']['name'], 'Express Quotes Theme')
        self.assertEqual(preview['theme']['colors']['accent1'], '123D32')
        self.assertEqual(preview['theme']['colors']['accent2'], 'B9ED91')
        self.assertEqual(preview['theme']['majorFont'], 'Arial')
        self.assertEqual(preview['verification']['mode'], 'structural')
        self.assertTrue(preview['mediaRelations']['valid'])

        # Filter by 1-based page number
        by_page = slides.run('inspect', [TEMPLATE_PPTX], None, {'page': 2})
        self.assertEqual(by_page['preview']['matchedCount'], 1)
        self.assertEqual(by_page['preview']['slides'][0]['page'], 2)
        self.assertIn('winner', by_page['preview']['slides'][0]['placeholders'])
        self.assertIn('source_name', by_page['preview']['slides'][0]['placeholders'])

        # Filter by title substring
        by_title = slides.run('inspect', [TEMPLATE_PPTX], None, {'title': 'deck_title'})
        self.assertEqual(by_title['preview']['matchedCount'], 1)
        self.assertEqual(by_title['preview']['slides'][0]['page'], 1)

    def test_create_three_slide_example_standalone_with_landscape_image(self) -> None:
        out = self.tmp / 'example-standalone.pptx'
        img_hash = sha256(LANDSCAPE_PNG)

        res = slides.run('create', [LANDSCAPE_PNG], out, {'example': True, 'renderCheck': False})
        self.assertTrue(out.is_file())
        self.assertEqual(sha256(LANDSCAPE_PNG), img_hash)

        preview = res['preview']
        self.assertEqual(preview['slideCount'], 3)
        self.assertEqual(
            preview['titles'],
            [
                'Field Kit Quotes Overview',
                'Supplier Quote Comparison',
                'Recommendation & Visual Snapshot',
            ],
        )
        self.assertEqual(len(preview['images']), 1)
        img_info = preview['images'][0]
        self.assertEqual(img_info['page'], 3)
        self.assertEqual(img_info['naturalSize'], [960, 540])
        self.assertTrue(img_info['aspectRatioPreserved'])
        self.assertLessEqual(img_info['aspectDelta'], 0.015)
        self.assertTrue(preview['mediaRelations']['valid'])
        self.assertEqual(preview['mediaRelations']['count'], 1)
        self.assertEqual(preview['layoutChecks']['overflowCount'], 0)
        self.assertEqual(preview['layoutChecks']['overlapCount'], 0)
        self.assertEqual(preview['layoutChecks']['outOfBoundsCount'], 0)
        self.assertGreaterEqual(len(preview['changes']), 4)

        # Independently reopen with python-pptx to confirm persisted state
        reopened = Presentation(str(out))
        self.assertEqual(len(reopened.slides), 3)
        self.assertEqual(reopened.slides[0].shapes.title.text, 'Field Kit Quotes Overview')
        self.assertEqual(reopened.slides[1].shapes.title.text, 'Supplier Quote Comparison')
        self.assertEqual(reopened.slides[2].shapes.title.text, 'Recommendation & Visual Snapshot')

    def test_create_from_template_preserves_theme_and_portrait_aspect_ratio(self) -> None:
        out = self.tmp / 'example-from-template.pptx'
        tpl_hash = sha256(TEMPLATE_PPTX)
        img_hash = sha256(PORTRAIT_PNG)

        res = slides.run(
            'create',
            [TEMPLATE_PPTX, PORTRAIT_PNG, LANDSCAPE_PNG],
            out,
            {
                'slides': [
                    {'title': 'Field Kit Cover', 'subtitle': 'Express Quotes Template Test'},
                    {'title': 'Portrait Spec Sheet', 'bullets': ['Oak: $50 total', 'Lead time: 3 days'], 'imageIndex': 0},
                    {'title': 'Cost Comparison Chart', 'imageIndex': 1},
                ],
                'renderCheck': False,
            },
        )
        self.assertEqual(sha256(TEMPLATE_PPTX), tpl_hash)
        self.assertEqual(sha256(PORTRAIT_PNG), img_hash)

        preview = res['preview']
        self.assertEqual(preview['slideCount'], 3)
        self.assertTrue(preview['theme']['preserved'])
        self.assertEqual(preview['theme']['name'], 'Express Quotes Theme')
        self.assertEqual(preview['theme']['colors']['accent1'], '123D32')
        self.assertEqual(len(preview['images']), 2)

        portrait_info = preview['images'][0]
        self.assertEqual(portrait_info['naturalSize'], [420, 700])
        self.assertAlmostEqual(portrait_info['naturalAspect'], 0.6, places=2)
        self.assertAlmostEqual(portrait_info['placedAspect'], 0.6, places=2)
        self.assertTrue(portrait_info['aspectRatioPreserved'])

        landscape_info = preview['images'][1]
        self.assertEqual(landscape_info['naturalSize'], [960, 540])
        self.assertAlmostEqual(landscape_info['placedAspect'], 16 / 9, places=2)
        self.assertTrue(landscape_info['aspectRatioPreserved'])

        self.assertTrue(preview['mediaRelations']['valid'])
        self.assertEqual(preview['mediaRelations']['count'], 2)
        self.assertEqual(preview['layoutChecks']['overlapCount'], 0)
        self.assertEqual(preview['layoutChecks']['outOfBoundsCount'], 0)

    def test_fill_template_placeholders_and_edit_by_title_and_page(self) -> None:
        out = self.tmp / 'filled-quotes.pptx'
        tpl_hash = sha256(TEMPLATE_PPTX)

        res = slides.run(
            'fill',
            [TEMPLATE_PPTX, LANDSCAPE_PNG],
            out,
            {
                'fields': {
                    'deck_title': 'Q4 Field Kit Quotes',
                    'subtitle': 'Supplier Evaluation',
                    'owner': 'Ops Team',
                    'section_title': 'Executive Recommendation',
                    'winner': 'Oak',
                    'landed_cost': '$50 ($38 + $12 shipping)',
                    'lead_time': '3 business days',
                    'source_name': 'Express Quotes HTML',
                },
                'slides': [
                    {
                        'matchTitle': 'Executive Recommendation',
                        'notes': 'Verified from Express Quotes table.',
                        'imageIndex': 0,
                    },
                    {
                        'page': 1,
                        'replacements': {'Ops Team': 'Procurement Ops'},
                    },
                ],
                'appendSlides': [
                    {
                        'title': 'Next Steps',
                        'bullets': ['Confirm Oak stock for 50 units', 'Lock fixed $12 shipping rate'],
                    }
                ],
                'renderCheck': False,
            },
        )
        self.assertEqual(sha256(TEMPLATE_PPTX), tpl_hash)
        preview = res['preview']
        self.assertEqual(preview['slideCount'], 3)
        self.assertTrue(preview['theme']['preserved'])
        self.assertEqual(preview['titles'], ['Q4 Field Kit Quotes', 'Executive Recommendation', 'Next Steps'])
        self.assertEqual(preview['slides'][0]['placeholders'], [])
        self.assertEqual(preview['slides'][1]['placeholders'], [])
        self.assertIn('Procurement Ops', preview['slides'][0]['texts'][1]['text'])
        self.assertEqual(preview['slides'][1]['notes'], 'Verified from Express Quotes table.')
        self.assertEqual(len(preview['images']), 1)
        self.assertTrue(preview['images'][0]['aspectRatioPreserved'])
        self.assertTrue(preview['mediaRelations']['valid'])
        self.assertEqual(preview['layoutChecks']['overlapCount'], 0)
        self.assertEqual(preview['layoutChecks']['outOfBoundsCount'], 0)

        # Verify font formatting on title was preserved from template (40pt bold)
        reopened = Presentation(str(out))
        title_runs = reopened.slides[0].shapes.title.text_frame.paragraphs[0].runs
        self.assertTrue(any(r.font.size and round(r.font.size.pt) == 40 for r in title_runs))

    def test_fill_role_fallback_and_webp_image_conversion(self) -> None:
        # Test 17's UI example: fields: { title: '季度汇报' } on a deck without {{title}}
        base = self.tmp / 'base.pptx'
        webp_path = self.tmp / 'sample.webp'
        Image.open(LANDSCAPE_PNG).save(webp_path, format='WEBP')
        slides.run('create', [], base, {'titles': ['旧标题', '第二页'], 'renderCheck': False})

        out = self.tmp / 'role-filled.pptx'
        res = slides.run(
            'fill',
            [base, webp_path],
            out,
            {'fields': {'title': '季度汇报'}, 'imageIndices': {'第二页': 0}, 'renderCheck': False},
        )
        self.assertEqual(res['preview']['titles'], ['季度汇报', '第二页'])
        self.assertEqual(len(res['preview']['images']), 1)
        self.assertEqual(res['preview']['images'][0]['page'], 2)
        self.assertTrue(res['preview']['images'][0]['aspectRatioPreserved'])
        self.assertTrue(res['preview']['mediaRelations']['valid'])

    def test_reorder_zero_based_one_based_titles_and_move(self) -> None:
        src = self.tmp / 'deck.pptx'
        slides.run('create', [LANDSCAPE_PNG], src, {'example': True, 'renderCheck': False})
        orig_inspect = slides.run('inspect', [src], None, {})
        orig_ids = [s['slideId'] for s in orig_inspect['preview']['slides']]
        orig_titles = orig_inspect['preview']['titles']

        # 0-based order [0, 2, 1] (matching 17's UI example)
        out0 = self.tmp / 'reorder-0.pptx'
        res0 = slides.run('reorder', [src], out0, {'order': [0, 2, 1], 'renderCheck': False})
        self.assertEqual(res0['preview']['titles'], [orig_titles[0], orig_titles[2], orig_titles[1]])
        self.assertEqual([s['slideId'] for s in res0['preview']['slides']], [orig_ids[0], orig_ids[2], orig_ids[1]])
        # Image that was on slide 3 moved cleanly to slide 2 with intact media rels
        self.assertEqual(res0['preview']['images'][0]['page'], 2)
        self.assertTrue(res0['preview']['mediaRelations']['valid'])

        # 1-based order [3, 1, 2]
        out1 = self.tmp / 'reorder-1.pptx'
        res1 = slides.run('reorder', [src], out1, {'order': [3, 1, 2], 'renderCheck': False})
        self.assertEqual(res1['preview']['titles'], [orig_titles[2], orig_titles[0], orig_titles[1]])

        # Title order
        out_t = self.tmp / 'reorder-title.pptx'
        res_t = slides.run('reorder', [src], out_t, {'order': [orig_titles[1], orig_titles[2], orig_titles[0]], 'renderCheck': False})
        self.assertEqual(res_t['preview']['titles'], [orig_titles[1], orig_titles[2], orig_titles[0]])

        # Move instruction (1-based)
        out_m = self.tmp / 'reorder-move.pptx'
        res_m = slides.run('reorder', [src], out_m, {'move': {'src': 3, 'dst': 1}, 'renderCheck': False})
        self.assertEqual(res_m['preview']['titles'], [orig_titles[2], orig_titles[0], orig_titles[1]])

    def test_layout_overflow_overlap_and_out_of_bounds_detection(self) -> None:
        bad = self.tmp / 'bad-layout.pptx'
        prs = Presentation()
        prs.slide_width = Inches(10)
        prs.slide_height = Inches(5.625)
        s = prs.slides.add_slide(prs.slide_layouts[6])  # Blank

        # Overflowing small textbox
        tb1 = s.shapes.add_textbox(Inches(0.5), Inches(0.5), Inches(3.0), Inches(0.4))
        p1 = tb1.text_frame.paragraphs[0]
        r1 = p1.add_run()
        r1.text = 'This text is intentionally much longer than the tiny box height allows so overflow must trigger.' * 3
        r1.font.size = Pt(20)

        # Overlapping textbox
        tb2 = s.shapes.add_textbox(Inches(1.0), Inches(0.55), Inches(3.0), Inches(1.2))
        tb2.text_frame.text = 'Overlapping box'

        # Out-of-bounds textbox
        tb3 = s.shapes.add_textbox(Inches(8.5), Inches(4.5), Inches(3.0), Inches(2.0))
        tb3.text_frame.text = 'Out of slide bounds'
        prs.save(bad)

        res = slides.run('inspect', [bad], None, {})
        checks = res['preview']['layoutChecks']
        self.assertGreaterEqual(checks['overflowCount'], 1)
        self.assertGreaterEqual(checks['overlapCount'], 1)
        self.assertGreaterEqual(checks['outOfBoundsCount'], 1)

    def test_safety_guards_macros_raw_image_path_and_output_collision(self) -> None:
        # 1. Read-only inspect rejects output path
        with self.assertRaises(ValueError):
            slides.run('inspect', [TEMPLATE_PPTX], self.tmp / 'nope.pptx', {})

        # 2. Raw image path rejected (must come from selected inputs via imageIndex)
        with self.assertRaises(ValueError):
            slides.run(
                'create',
                [LANDSCAPE_PNG],
                self.tmp / 'reject-path.pptx',
                {'slides': [{'title': 'Bad', 'image': {'path': str(LANDSCAPE_PNG)}}], 'renderCheck': False},
            )

        # 3. Existing output file rejected
        existing = self.tmp / 'existing.pptx'
        existing.write_bytes(b'placeholder')
        with self.assertRaises(FileExistsError):
            slides.run('create', [], existing, {'titles': ['A'], 'renderCheck': False})

        # 4. Macro-bearing .pptm blocked on write, allowed read-only on inspect with warning
        macro_file = self.tmp / 'macro.pptm'
        shutil.copy2(TEMPLATE_PPTX, macro_file)
        with zipfile.ZipFile(macro_file, 'a') as zf:
            zf.writestr('ppt/vbaProject.bin', b'fake-vba')

        insp = slides.run('inspect', [macro_file], None, {})
        self.assertTrue(insp['preview']['ooxmlSafety']['hasMacros'])
        self.assertTrue(any('宏' in w for w in insp['warnings']))

        with self.assertRaises(ValueError):
            slides.run('fill', [macro_file], self.tmp / 'macro-out.pptx', {'fields': {'deck_title': 'X'}})

    def test_render_verification_real_and_structural_fallback(self) -> None:
        # 1. Explicit structural fallback when renderer disabled
        out_struct = self.tmp / 'structural.pptx'
        with mock.patch.dict(os.environ, {'SKYDIVE_SLIDES_DISABLE_RENDER': '1'}):
            res_s = slides.run('create', [LANDSCAPE_PNG], out_struct, {'example': True, 'renderCheck': 'auto'})
        self.assertEqual(res_s['preview']['verification']['mode'], 'structural')
        self.assertFalse(res_s['preview']['verification']['rendererAvailable'])

        # 2. Real LibreOffice + pdftoppm rendering verification when installed
        env = slides._detect_renderer()
        if not env['available']:
            self.skipTest(f'Renderer unavailable in environment: {env["reason"]}')

        out_render = self.tmp / 'rendered.pptx'
        res_r = slides.run('create', [TEMPLATE_PPTX, LANDSCAPE_PNG], out_render, {'example': True, 'renderCheck': True})
        ver = res_r['preview']['verification']
        self.assertEqual(ver['mode'], 'rendered')
        self.assertTrue(ver['rendererAvailable'])
        self.assertEqual(ver['renderedPages'], 3)
        self.assertEqual(len(ver['renderChecks']), 3)
        for page_check in ver['renderChecks']:
            self.assertTrue(page_check['nonBlank'])
            self.assertTrue(page_check['aspectMatch'])


if __name__ == '__main__':
    unittest.main()
