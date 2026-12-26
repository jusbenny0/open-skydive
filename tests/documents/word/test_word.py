#!/usr/bin/env python3
"""Unit and round-trip fidelity tests for desktop/documents/word.py."""

from __future__ import annotations

import hashlib
import importlib.util
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORD_MODULE_PATH = ROOT / "desktop" / "documents" / "word.py"
FIXTURE_PATH = ROOT / "tests" / "fixtures" / "docx" / "sample-cn.docx"

_spec = importlib.util.spec_from_file_location("open_skydive_word", WORD_MODULE_PATH)
assert _spec and _spec.loader
word = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(word)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _zip_parts(path: Path) -> dict[str, bytes]:
    with zipfile.ZipFile(path, "r") as zf:
        return {name: zf.read(name) for name in zf.namelist()}


class WordDocumentToolTests(unittest.TestCase):
    def setUp(self) -> None:
        self.assertTrue(FIXTURE_PATH.is_file(), f"Missing fixture: {FIXTURE_PATH}")
        self.orig_hash = _sha256(FIXTURE_PATH)
        self.tmp = tempfile.TemporaryDirectory(prefix="skydive-word-test-")
        self.tmp_dir = Path(self.tmp.name)

    def tearDown(self) -> None:
        # Original fixture must NEVER be modified by any operation.
        self.assertEqual(_sha256(FIXTURE_PATH), self.orig_hash, "Original fixture was modified!")
        self.tmp.cleanup()

    def test_inspect_reads_headings_paragraphs_tables_headers_footers_links_images_and_non_fidelity(self) -> None:
        res = word.run("inspect", [FIXTURE_PATH], None, {})
        self.assertIn("summary", res)
        self.assertEqual(res["changes"], [])
        preview = res["preview"]
        stats = preview["stats"]

        self.assertEqual(stats["headings"], 3)
        self.assertEqual(stats["tables"], 1)
        self.assertEqual(stats["images"], 1)
        self.assertEqual(stats["hyperlinks"], 1)
        self.assertEqual(stats["headers"], 1)
        self.assertEqual(stats["footers"], 1)
        self.assertEqual(stats["listParagraphs"], 1)
        self.assertEqual(stats["footerFields"], ["NUMPAGES", "PAGE"])

        self.assertEqual([h["text"] for h in preview["headings"]], [
            "色彩实战工作坊排期说明",
            "场次与教室安排",
            "参考链接与附图",
        ])
        self.assertEqual([h["level"] for h in preview["headings"]], [1, 2, 2])
        self.assertEqual(preview["tables"][0]["rows"], 3)
        self.assertEqual(preview["tables"][0]["cols"], 4)
        self.assertEqual(preview["tables"][0]["previewRows"][1][2], "北翼二号教室")
        self.assertEqual(preview["hyperlinks"][0]["target"], "https://example.com/studio-schedule")
        self.assertTrue(preview["hyperlinks"][0]["external"])
        self.assertEqual(preview["images"][0]["part"], "word/media/image1.png")
        self.assertGreater(preview["images"][0]["bytes"], 50)

        nf_types = {obj["type"] for obj in preview["nonFidelityObjects"]}
        for expected in ("hyperlink", "drawing_or_image", "image", "field", "revision", "header", "footer", "external_relationship"):
            self.assertIn(expected, nf_types)
        self.assertTrue(any("超链接" in w for w in res["warnings"]))
        self.assertTrue(any("修订" in w for w in res["warnings"]))

    def test_inspect_rejects_output_path(self) -> None:
        with self.assertRaises(word.WordDocumentError):
            word.run("inspect", [FIXTURE_PATH], self.tmp_dir / "should-not-write.docx", {})

    def test_cross_run_replace_preserves_formatting_links_images_headers_footers_and_rels(self) -> None:
        out_path = self.tmp_dir / "replaced.docx"
        res = word.run(
            "replace",
            [FIXTURE_PATH],
            out_path,
            {"find": "色彩实战工作坊", "replacement": "实用色彩工坊"},
        )
        self.assertTrue(out_path.is_file())
        self.assertTrue(res["preview"]["verified"])
        impact = res["preview"]["impact"]

        # Expected plain matches:
        # - body paragraph 0 (Heading1)
        # - body paragraph 1 (cross-run: bold red + italic blue)
        # - table 0 row 1 col 3 (cross-run in cell)
        # Skipped untouched:
        # - hyperlink paragraph (para 4)
        # - drawing/image paragraph (para 5)
        # - revision w:ins paragraph (para 8)
        # Header match reported as read-only warning.
        self.assertEqual(impact["totalReplacements"], 3)
        self.assertEqual(impact["changedParagraphCount"], 2)
        self.assertEqual(impact["changedParagraphIndices"], [0, 1])
        self.assertEqual(impact["changedTableCount"], 1)
        self.assertEqual(impact["changedTableIndices"], [0])
        self.assertEqual(impact["changedTableCellCount"], 1)
        self.assertEqual(impact["skippedParagraphCount"], 3)
        self.assertEqual(len(impact["headerFooterMatches"]), 1)

        # Summary must identify changed paragraphs, tables, and counts.
        self.assertIn("3", res["summary"])
        self.assertIn("正文 2 段", res["summary"])
        self.assertIn("1 个表格", res["summary"])

        # Re-open output and verify text, formatting, untouched paragraphs, images, headers, footers, rels!
        orig_parts = _zip_parts(FIXTURE_PATH)
        out_parts = _zip_parts(out_path)
        for part_name in (
            "[Content_Types].xml",
            "_rels/.rels",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/numbering.xml",
            "word/header1.xml",
            "word/footer1.xml",
            "word/media/image1.png",
        ):
            self.assertEqual(out_parts[part_name], orig_parts[part_name], f"Untouched part changed: {part_name}")

        # Verify mc:Ignorable namespace declaration xmlns:w14 survived XML round-trip!
        out_doc_text = out_parts["word/document.xml"].decode("utf-8")
        self.assertIn('xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"', out_doc_text)

        out_root = ET.fromstring(out_parts["word/document.xml"])
        body = out_root.find(word.W_BODY)
        assert body is not None
        ps = body.findall(word.W_P)

        # Cross-run paragraph 1: text replaced, surrounding runs kept their exact rPr formatting!
        self.assertEqual(word._p_text(ps[1]), "本周四安排：实用色彩工坊，共两间教室可选。")
        runs_p1 = ps[1].findall(word.W_R)
        self.assertEqual(len(runs_p1), 4)
        self.assertEqual(runs_p1[0].find(f"{word.W_RPR}/{word.w('color')}").get(word.W_VAL), "333333")
        self.assertIsNotNone(runs_p1[1].find(f"{word.W_RPR}/{word.W_B}"))
        self.assertEqual(runs_p1[1].find(f"{word.W_RPR}/{word.w('color')}").get(word.W_VAL), "C00000")
        self.assertEqual(runs_p1[1].find(word.W_T).text, "实用色彩工坊")
        self.assertIsNotNone(runs_p1[3].find(f"{word.W_RPR}/{word.w('u')}"))
        self.assertEqual(runs_p1[3].find(word.W_T).text, "，共两间教室可选。")

        # Skipped hyperlink, image, and revision paragraphs remain untouched with original text & elements!
        self.assertEqual(word._p_text(ps[4]), "报名详情见 色彩实战工作坊在线排期（含外链，不应静默改动）。")
        self.assertIsNotNone(ps[4].find(word.W_HYPERLINK))
        self.assertEqual(word._p_text(ps[5]), "场地示意图（色彩实战工作坊）：")
        self.assertIsNotNone(ps[5].find(f".//{word.w('drawing')}"))
        self.assertEqual(word._p_text(ps[8]), "审阅备注：色彩实战工作坊待终审")
        self.assertIsNotNone(ps[8].find(word.w("ins")))

        # Unselected paragraph 9 keeps exact bold blue formatting & text.
        self.assertEqual(word._p_text(ps[9]), "未选中保留段落：此段落样式与文字均应原样保留。")
        r9 = ps[9].find(word.W_R)
        assert r9 is not None
        self.assertEqual(r9.find(f"{word.W_RPR}/{word.w('color')}").get(word.W_VAL), "2F5496")

        # Table cell: cross-run cell updated, untouched italic cell preserved!
        tbl = body.find(word.W_TBL)
        assert tbl is not None
        trs = tbl.findall(word.W_TR)
        cell_updated = trs[1].findall(word.W_TC)[3].find(word.W_P)
        cell_untouched = trs[2].findall(word.W_TC)[3].find(word.W_P)
        assert cell_updated is not None and cell_untouched is not None
        self.assertEqual(word._p_text(cell_updated), "实用色彩工坊（12座）")
        self.assertEqual(cell_updated.find(f"{word.W_R}/{word.W_RPR}/{word.w('color')}").get(word.W_VAL), "514791")
        self.assertEqual(word._p_text(cell_untouched), "保留样式单元格（30座）")
        self.assertIsNotNone(cell_untouched.find(f"{word.W_R}/{word.W_RPR}/{word.w('i')}"))

    def test_replace_unmatched_raises_and_does_not_create_output(self) -> None:
        out_path = self.tmp_dir / "unmatched.docx"
        with self.assertRaises(word.NoMatchError) as ctx:
            word.run("replace", [FIXTURE_PATH], out_path, {"find": "完全不存在的目标词", "replacement": "新词"})
        self.assertFalse(out_path.exists(), "Unmatched replace must not emit output file")
        self.assertEqual(ctx.exception.code, "NO_MATCH")

    def test_replace_match_only_in_skipped_hyperlink_raises_no_match(self) -> None:
        out_path = self.tmp_dir / "only-link.docx"
        with self.assertRaises(word.NoMatchError) as ctx:
            word.run("replace", [FIXTURE_PATH], out_path, {"find": "在线排期", "replacement": "日程表"})
        self.assertFalse(out_path.exists())
        self.assertIn("不可保真", str(ctx.exception))
        self.assertEqual(len(ctx.exception.details["skippedMatches"]), 1)

    def test_replace_dry_run_reports_impact_without_writing_file(self) -> None:
        res = word.run(
            "replace",
            [FIXTURE_PATH],
            None,
            {"find": "北翼二号教室", "replacement": "北楼 202 室", "dryRun": True},
        )
        self.assertTrue(res["preview"]["impact"]["dryRun"])
        self.assertFalse(res["preview"]["verified"])
        self.assertEqual(res["preview"]["impact"]["totalReplacements"], 1)
        self.assertEqual(res["preview"]["impact"]["changedTableCount"], 1)
        self.assertEqual(res["preview"]["impact"]["changedTableIndices"], [0])

    def test_replace_forbids_overwriting_input_or_existing_output(self) -> None:
        with self.assertRaises(word.WordDocumentError):
            word.run("replace", [FIXTURE_PATH], FIXTURE_PATH, {"find": "上午场", "replacement": "早场"})
        existing = self.tmp_dir / "existing.docx"
        existing.write_bytes(b"placeholder")
        with self.assertRaises(word.WordDocumentError):
            word.run("replace", [FIXTURE_PATH], existing, {"find": "上午场", "replacement": "早场"})

    def test_insert_sections_table_and_fresh_numbered_list_into_existing_docx(self) -> None:
        out_path = self.tmp_dir / "inserted.docx"
        res = word.run(
            "insert",
            [FIXTURE_PATH],
            out_path,
            {
                "afterHeading": "场次与教室安排",
                "sections": [
                    {
                        "sectionBreak": "continuous",
                        "heading": "新增执行清单",
                        "level": 2,
                        "paragraphs": ["以下为课前物资与签到要求。"],
                        "numbered": ["准备 15 份色卡手册", "测试投影与麦克风", "提前 15 分钟开放签到"],
                        "table": {
                            "headers": ["负责人", "任务", "截止时间"],
                            "rows": [
                                ["林晓", "色卡打印", "周三 18:00"],
                                ["周明", "设备联调", "周四 09:00"],
                            ],
                        },
                    }
                ],
            },
        )
        self.assertTrue(out_path.is_file())
        self.assertTrue(res["preview"]["verified"])
        impact = res["preview"]["impact"]
        self.assertEqual(impact["insertedHeadingCount"], 1)
        self.assertEqual(impact["insertedListItemCount"], 3)
        self.assertEqual(impact["insertedTableCount"], 1)
        self.assertEqual(impact["insertedSectionBreakCount"], 1)

        inspected = word.run("inspect", [out_path], None, {})
        stats = inspected["preview"]["stats"]
        self.assertEqual(stats["tables"], 2)
        self.assertEqual(stats["headings"], 4)
        self.assertEqual(stats["sections"], 2)
        self.assertEqual(stats["listParagraphs"], 4)  # 1 existing + 3 new

        # Verify numbering.xml schema order: every abstractNum precedes every num, and new list has fresh numId=2
        out_parts = _zip_parts(out_path)
        num_root = ET.fromstring(out_parts["word/numbering.xml"])
        tags = [el.tag for el in list(num_root)]
        first_num = tags.index(word.w("num"))
        last_abs = max(i for i, t in enumerate(tags) if t == word.w("abstractNum"))
        self.assertLess(last_abs, first_num, "Schema violation: abstractNum must precede num")

        # Verify untouched parts (image, header, footer, rels, styles) are byte-identical!
        orig_parts = _zip_parts(FIXTURE_PATH)
        for part_name in ("word/media/image1.png", "word/header1.xml", "word/footer1.xml", "word/_rels/document.xml.rels", "word/styles.xml"):
            self.assertEqual(out_parts[part_name], orig_parts[part_name])

    def test_insert_creates_numbering_part_when_source_doc_has_no_numbering(self) -> None:
        # First create a minimal report with NO lists (so no word/numbering.xml)
        base_doc = self.tmp_dir / "no-list.docx"
        word.run("report", [], base_doc, {"title": "无列表基线文档", "sections": [{"heading": "概况", "paragraphs": ["正文一段。"]}]})
        self.assertNotIn("word/numbering.xml", _zip_parts(base_doc))

        # Now insert a numbered list into it
        out_doc = self.tmp_dir / "with-list.docx"
        res = word.run("insert", [base_doc], out_doc, {"afterHeading": "概况", "numbered": ["第一项", "第二项"]})
        self.assertTrue(res["preview"]["verified"])
        parts = _zip_parts(out_doc)
        self.assertIn("word/numbering.xml", parts)
        self.assertIn("/word/numbering.xml", parts["[Content_Types].xml"].decode("utf-8"))
        self.assertIn("numbering.xml", parts["word/_rels/document.xml.rels"].decode("utf-8"))

        inspected = word.run("inspect", [out_doc], None, {})
        self.assertEqual(inspected["preview"]["stats"]["listParagraphs"], 2)

    def test_insert_unmatched_heading_raises_no_match(self) -> None:
        out_path = self.tmp_dir / "bad-anchor.docx"
        with self.assertRaises(word.NoMatchError):
            word.run("insert", [FIXTURE_PATH], out_path, {"afterHeading": "不存在的章节", "paragraphs": ["测试"]})
        self.assertFalse(out_path.exists())

    def test_generate_weekly_report_from_scratch_with_sections_tables_lists_and_page_numbers(self) -> None:
        out_path = self.tmp_dir / "weekly-report.docx"
        res = word.run(
            "report",
            [],
            out_path,
            {
                "title": "研发周报",
                "subtitle": "Open Skydive 文档直编专项",
                "period": "2026-W52",
                "author": "文档小组",
                "date": "2026-12-26",
                "summary": "本周完成 Word OOXML 直编与跨 run 带格式替换能力。",
                "headerText": "Open Skydive · 内部周报",
                "footerText": "文档工具组",
                "pageNumbers": True,
                "sections": [
                    {
                        "heading": "本周进展",
                        "level": 1,
                        "numbered": [
                            "实现标题、段落与表格只读解析",
                            "实现跨 run 查找替换并保留未选内容样式与关系",
                            "补齐不可保真对象检测与显式告警",
                        ],
                    },
                    {
                        "heading": "关键指标",
                        "level": 1,
                        "table": {
                            "headers": ["模块", "状态", "备注"],
                            "rows": [
                                ["word.py inspect", "完成", "支持中英文标题与表格"],
                                ["word.py replace", "完成", "未匹配不谎报成功"],
                            ],
                        },
                    },
                    {
                        "heading": "下周计划",
                        "level": 1,
                        "bullets": ["接入文件选择与审批流", "扩展多文档批量测试夹具"],
                    },
                ],
            },
        )
        self.assertTrue(out_path.is_file())
        self.assertTrue(res["preview"]["verified"])
        self.assertEqual(res["preview"]["impact"]["insertedHeadingCount"], 3)
        self.assertEqual(res["preview"]["impact"]["insertedListItemCount"], 5)
        self.assertEqual(res["preview"]["impact"]["insertedTableCount"], 1)

        inspected = word.run("inspect", [out_path], None, {})
        stats = inspected["preview"]["stats"]
        self.assertEqual(stats["headings"], 3)
        self.assertEqual(stats["tables"], 1)
        self.assertEqual(stats["listParagraphs"], 5)
        self.assertEqual(stats["headers"], 1)
        self.assertEqual(stats["footers"], 1)
        self.assertEqual(stats["footerFields"], ["NUMPAGES", "PAGE"])

    def test_replace_regex_and_multi_rule_strict_unmatched_behavior(self) -> None:
        out_path = self.tmp_dir / "regex.docx"
        res = word.run(
            "replace",
            [FIXTURE_PATH],
            out_path,
            {"find": r"(\d+)座", "replacement": r"\1 个席位", "regex": True},
        )
        self.assertTrue(res["preview"]["verified"])
        self.assertEqual(res["preview"]["impact"]["totalReplacements"], 2)
        self.assertEqual(res["preview"]["impact"]["changedTableCellCount"], 2)

        # Multi-rule where second rule has 0 matches must raise NoMatchError and NOT write file.
        out_fail = self.tmp_dir / "partial-fail.docx"
        with self.assertRaises(word.NoMatchError) as ctx:
            word.run(
                "replace",
                [FIXTURE_PATH],
                out_fail,
                {
                    "replacements": [
                        {"find": "上午场", "replacement": "早场"},
                        {"find": "绝不存在的条目", "replacement": "替换值"},
                    ]
                },
            )
        self.assertFalse(out_fail.exists())
        self.assertEqual(ctx.exception.details["unmatched"], ["绝不存在的条目"])

    def test_report_onto_template_preserves_template_media_headers_and_links(self) -> None:
        out_path = self.tmp_dir / "template-report.docx"
        res = word.run(
            "report",
            [FIXTURE_PATH],
            out_path,
            {
                "title": "第 52 周进度追加",
                "period": "2026-W52",
                "sections": [
                    {
                        "heading": "本周同步",
                        "level": 2,
                        "numbered": ["确认教室预约", "发送签到通知"],
                        "table": {"headers": ["事项", "进度"], "rows": [["物料准备", "已完成"]]},
                    }
                ],
            },
        )
        self.assertTrue(res["preview"]["verified"])
        orig_parts = _zip_parts(FIXTURE_PATH)
        out_parts = _zip_parts(out_path)
        for part_name in ("word/media/image1.png", "word/header1.xml", "word/footer1.xml", "word/_rels/document.xml.rels"):
            self.assertEqual(out_parts[part_name], orig_parts[part_name])
        inspected = word.run("inspect", [out_path], None, {})
        self.assertEqual(inspected["preview"]["stats"]["tables"], 2)
        self.assertEqual(inspected["preview"]["stats"]["images"], 1)
        self.assertEqual(inspected["preview"]["stats"]["hyperlinks"], 1)

    def test_macro_ole_comment_and_equation_objects_are_warned_and_preserved_byte_for_byte(self) -> None:
        # Build a synthetic copy containing vbaProject.bin, OLE embedding, comments.xml, and an equation paragraph.
        complex_doc = self.tmp_dir / "complex.docm"
        orig_parts = _zip_parts(FIXTURE_PATH)
        doc_xml = orig_parts["word/document.xml"].decode("utf-8").replace(
            "<w:sectPr>",
            '<w:p><w:r><w:t>公式段落：</w:t></w:r>'
            '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">'
            '<m:r><m:t>E=mc^2</m:t></m:r></m:oMath></w:p><w:sectPr>',
        )
        orig_parts["word/document.xml"] = doc_xml.encode("utf-8")
        orig_parts["word/vbaProject.bin"] = b"DUMMY-VBA-BINARY-BYTES"
        orig_parts["word/embeddings/oleObject1.bin"] = b"DUMMY-OLE-BINARY-BYTES"
        orig_parts["word/comments.xml"] = (
            b'<?xml version="1.0" encoding="UTF-8"?>'
            b'<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'
        )
        with zipfile.ZipFile(complex_doc, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for name, data in orig_parts.items():
                zf.writestr(name, data)

        inspected = word.run("inspect", [complex_doc], None, {})
        nf_types = {obj["type"] for obj in inspected["preview"]["nonFidelityObjects"]}
        for expected in ("macro", "embedded_ole", "comment", "equation"):
            self.assertIn(expected, nf_types)

        out_doc = self.tmp_dir / "complex-edited.docm"
        res = word.run("replace", [complex_doc], out_doc, {"find": "北翼二号教室", "replacement": "北翼 202 教室"})
        self.assertTrue(res["preview"]["verified"])
        out_parts = _zip_parts(out_doc)
        self.assertEqual(out_parts["word/vbaProject.bin"], b"DUMMY-VBA-BINARY-BYTES")
        self.assertEqual(out_parts["word/embeddings/oleObject1.bin"], b"DUMMY-OLE-BINARY-BYTES")
        self.assertEqual(out_parts["word/comments.xml"], orig_parts["word/comments.xml"])

    def test_invalid_non_zip_input_raises_clear_error(self) -> None:
        bad = self.tmp_dir / "legacy.doc"
        bad.write_bytes(b"Not a zip docx file")
        with self.assertRaises(word.WordDocumentError) as ctx:
            word.run("inspect", [bad], None, {})
        self.assertEqual(ctx.exception.code, "UNSUPPORTED_FORMAT")


if __name__ == "__main__":
    unittest.main()
