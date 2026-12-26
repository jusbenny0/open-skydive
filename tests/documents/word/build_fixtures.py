#!/usr/bin/env python3
"""Deterministic synthetic .docx fixture generator for Open Skydive Word tests.

Generates tests/fixtures/docx/sample-cn.docx containing:
- Chinese + English headings and paragraphs
- Cross-run styled text (bold red + italic blue + normal runs forming one phrase)
- Hyperlink paragraph (external link relationship)
- Table with Chinese headers and cross-run cell text + untouched cells
- Header and footer (with PAGE / NUMPAGES fields)
- Embedded PNG image (word/media/image1.png + drawing + image relationship)
- Existing numbered list
- Non-fidelity objects (dynamic field paragraph + tracked revision w:ins paragraph)
"""

from __future__ import annotations

import base64
import struct
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
FIXTURE_DIR = ROOT / "tests" / "fixtures" / "docx"


def _make_png_bytes(width: int = 8, height: int = 8, rgb: tuple[int, int, int] = (73, 63, 129)) -> bytes:
    """Create a minimal valid RGBA/RGB PNG binary without third-party dependencies."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw_rows = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw_rows, level=9))
        + chunk(b"IEND", b"")
    )


def build_sample_cn_docx(dest: Path) -> Path:
    """Write the synthetic Chinese/English multi-object fixture .docx to `dest`."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    png_bytes = _make_png_bytes()

    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>
"""

    pkg_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>
"""

    doc_rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/studio-schedule" TargetMode="External"/>
  <Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>
"""

    styles_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC"/>
        <w:sz w:val="22"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="322D55"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="493F81"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="ListParagraph">
    <w:name w:val="List Paragraph"/>
    <w:basedOn w:val="Normal"/>
  </w:style>
  <w:style w:type="table" w:styleId="TableGrid">
    <w:name w:val="Table Grid"/>
  </w:style>
</w:styles>
"""

    numbering_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
      <w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1">
    <w:abstractNumId w:val="1"/>
  </w:num>
</w:numbering>
"""

    header_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:r><w:t xml:space="preserve">工作坊排期 · Studio Schedule · 色彩实战工作坊</w:t></w:r>
  </w:p>
</w:hdr>
"""

    footer_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="right"/></w:pPr>
    <w:r><w:t xml:space="preserve">第 </w:t></w:r>
    <w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple>
    <w:r><w:t xml:space="preserve"> / </w:t></w:r>
    <w:fldSimple w:instr="NUMPAGES"><w:r><w:t>1</w:t></w:r></w:fldSimple>
    <w:r><w:t xml:space="preserve"> 页</w:t></w:r>
  </w:p>
</w:ftr>
"""

    document_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"
  mc:Ignorable="w14">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>色彩实战工作坊排期说明</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:color w:val="333333"/></w:rPr><w:t xml:space="preserve">本周四安排：</w:t></w:r>
      <w:r><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr><w:t>色彩实</w:t></w:r>
      <w:r><w:rPr><w:i/><w:color w:val="0070C0"/></w:rPr><w:t>战工作坊</w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">，共两间教室可选。</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>场次与教室安排</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblStyle w:val="TableGrid"/>
        <w:tblW w:w="9000" w:type="dxa"/>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="2250"/>
        <w:gridCol w:w="2250"/>
        <w:gridCol w:w="2250"/>
        <w:gridCol w:w="2250"/>
      </w:tblGrid>
      <w:tr>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>场次</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>时间</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>地点</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>说明</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>上午场</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>09:30</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>北翼</w:t></w:r><w:r><w:t>二号教室</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:color w:val="514791"/></w:rPr><w:t>色彩</w:t></w:r><w:r><w:t>实战工作坊（12座）</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>晚间场</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>17:00</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>南翼一号教室</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>保留样式单元格（30座）</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>参考链接与附图</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">报名详情见 </w:t></w:r>
      <w:hyperlink r:id="rId5" w:history="1">
        <w:r><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr><w:t>色彩实战工作坊在线排期</w:t></w:r>
      </w:hyperlink>
      <w:r><w:t xml:space="preserve">（含外链，不应静默改动）。</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">场地示意图（色彩实战工作坊）：</w:t></w:r>
      <w:r>
        <w:drawing>
          <wp:inline distT="0" distB="0" distL="0" distR="0">
            <wp:extent cx="952500" cy="952500"/>
            <wp:docPr id="1" name="StudioBadge"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr>
                    <pic:cNvPr id="1" name="image1.png"/>
                    <pic:cNvPicPr/>
                  </pic:nvPicPr>
                  <pic:blipFill>
                    <a:blip r:embed="rId6"/>
                    <a:stretch><a:fillRect/></a:stretch>
                  </pic:blipFill>
                  <pic:spPr>
                    <a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm>
                    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                  </pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr>
        <w:pStyle w:val="ListParagraph"/>
        <w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>
      </w:pPr>
      <w:r><w:t>已确认 10 位学员报名，两间教室均可容纳。</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">自动更新时间：</w:t></w:r>
      <w:fldSimple w:instr="DATE"><w:r><w:t>2026-12-26</w:t></w:r></w:fldSimple>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">审阅备注：</w:t></w:r>
      <w:ins w:id="1" w:author="Reviewer" w:date="2026-12-26T09:00:00Z">
        <w:r><w:t>色彩实战工作坊待终审</w:t></w:r>
      </w:ins>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:b/><w:color w:val="2F5496"/></w:rPr><w:t>未选中保留段落：此段落样式与文字均应原样保留。</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId3"/>
      <w:footerReference w:type="default" r:id="rId4"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>
"""

    parts = {
        "[Content_Types].xml": content_types.encode("utf-8"),
        "_rels/.rels": pkg_rels.encode("utf-8"),
        "word/_rels/document.xml.rels": doc_rels.encode("utf-8"),
        "word/styles.xml": styles_xml.encode("utf-8"),
        "word/numbering.xml": numbering_xml.encode("utf-8"),
        "word/header1.xml": header_xml.encode("utf-8"),
        "word/footer1.xml": footer_xml.encode("utf-8"),
        "word/document.xml": document_xml.encode("utf-8"),
        "word/media/image1.png": png_bytes,
    }
    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in parts.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 26, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, data)
    return dest


if __name__ == "__main__":
    out = build_sample_cn_docx(FIXTURE_DIR / "sample-cn.docx")
    print(f"Wrote fixture: {out} ({out.stat().st_size} bytes)")
