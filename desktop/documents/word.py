#!/usr/bin/env python3
"""Direct OOXML (.docx) inspection, cross-run replacement, report generation, and insertion.

Standard-library-only implementation (Python 3.9+) that preserves untouched ZIP parts,
images, headers, footers, styles, and relationships byte-for-byte.

Contract entry point:
    run(operation, inputs, output, options) -> {"summary", "changes", "warnings", "preview"}
"""

from __future__ import annotations

import argparse
import copy
import datetime
import io
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Iterable, Sequence

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
WP_NS = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
PIC_NS = "http://schemas.openxmlformats.org/drawingml/2006/picture"
MC_NS = "http://schemas.openxmlformats.org/markup-compatibility/2006"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
V_NS = "urn:schemas-microsoft-com:vml"
O_NS = "urn:schemas-microsoft-com:office:office"
DC_NS = "http://purl.org/dc/elements/1.1/"
CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
DCTERMS_NS = "http://purl.org/dc/terms/"
XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"
EP_NS = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
XML_NS = "http://www.w3.org/XML/1998/namespace"

REL_TYPE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
REL_TYPE_STYLES = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"
REL_TYPE_NUMBERING = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering"
REL_TYPE_HEADER = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"
REL_TYPE_FOOTER = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer"
REL_TYPE_CORE = "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties"
REL_TYPE_APP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties"
REL_TYPE_HYPERLINK = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
REL_TYPE_IMAGE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"

CT_DOCUMENT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
CT_STYLES = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"
CT_NUMBERING = "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"
CT_HEADER = "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"
CT_FOOTER = "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"
CT_CORE = "application/vnd.openxmlformats-package.core-properties+xml"
CT_APP = "application/vnd.openxmlformats-officedocument.extended-properties+xml"

DEFAULT_NS_PREFIXES = {
    "w": W_NS,
    "r": R_NS,
    "wp": WP_NS,
    "a": A_NS,
    "pic": PIC_NS,
    "mc": MC_NS,
    "m": M_NS,
    "v": V_NS,
    "o": O_NS,
    "dc": DC_NS,
    "cp": CP_NS,
    "dcterms": DCTERMS_NS,
    "xsi": XSI_NS,
}
for _prefix, _uri in DEFAULT_NS_PREFIXES.items():
    ET.register_namespace(_prefix, _uri)


def qn(ns: str, local: str) -> str:
    return f"{{{ns}}}{local}"


def w(local: str) -> str:
    return qn(W_NS, local)


W_BODY = w("body")
W_P = w("p")
W_PPR = w("pPr")
W_PSTYLE = w("pStyle")
W_NUMPR = w("numPr")
W_ILVL = w("ilvl")
W_NUMID = w("numId")
W_SECTPR = w("sectPr")
W_R = w("r")
W_RPR = w("rPr")
W_T = w("t")
W_B = w("b")
W_TBL = w("tbl")
W_TR = w("tr")
W_TC = w("tc")
W_TCPR = w("tcPr")
W_GRIDSPAN = w("gridSpan")
W_VMERGE = w("vMerge")
W_HYPERLINK = w("hyperlink")
W_FLDSIMPLE = w("fldSimple")
W_INSTRTEXT = w("instrText")
W_VAL = w("val")
R_ID = qn(R_NS, "id")
R_EMBED = qn(R_NS, "embed")
R_LINK = qn(R_NS, "link")
XML_SPACE = qn(XML_NS, "space")

PLAIN_P_CHILDREN = {
    w("pPr"),
    w("r"),
    w("proofErr"),
    w("bookmarkStart"),
    w("bookmarkEnd"),
    w("permStart"),
    w("permEnd"),
}
PLAIN_R_CHILDREN = {
    w("rPr"),
    w("t"),
    w("lastRenderedPageBreak"),
}

NON_PLAIN_TAG_MAP = {
    w("hyperlink"): ("hyperlink", "超链接"),
    w("drawing"): ("drawing_or_image", "图片/图形对象"),
    w("pict"): ("drawing_or_image", "旧版图形/图片对象"),
    qn(MC_NS, "AlternateContent"): ("drawing_or_image", "复合图形/文本框内容"),
    w("fldSimple"): ("field", "动态域"),
    w("fldChar"): ("field", "复杂域"),
    w("instrText"): ("field", "域指令"),
    w("delInstrText"): ("field", "修订域指令"),
    w("ins"): ("revision", "修订插入"),
    w("del"): ("revision", "修订删除"),
    w("moveFrom"): ("revision", "修订移动源"),
    w("moveTo"): ("revision", "修订移动目标"),
    w("object"): ("embedded_ole", "嵌入对象（OLE）"),
    w("sdt"): ("content_control", "内容控件（SDT）"),
    qn(M_NS, "oMath"): ("equation", "数学公式"),
    qn(M_NS, "oMathPara"): ("equation", "数学公式段落"),
    w("commentRangeStart"): ("comment", "批注锚点"),
    w("commentRangeEnd"): ("comment", "批注锚点"),
    w("commentReference"): ("comment", "批注引用"),
    w("footnoteReference"): ("footnote_or_endnote", "脚注引用"),
    w("endnoteReference"): ("footnote_or_endnote", "尾注引用"),
    w("txbxContent"): ("textbox", "文本框"),
    w("tab"): ("special_inline", "制表符"),
    w("br"): ("special_inline", "换行/分页符"),
    w("cr"): ("special_inline", "回车符"),
    w("sym"): ("special_inline", "特殊符号"),
}


class WordDocumentError(ValueError):
    """User-facing document operation error."""

    code = "WORD_ERROR"

    def __init__(self, message: str, *, code: str | None = None, details: dict[str, Any] | None = None):
        super().__init__(message)
        if code:
            self.code = code
        self.details = details or {}


class NoMatchError(WordDocumentError):
    """Raised when a requested find/anchor pattern matches nothing replaceable."""

    code = "NO_MATCH"


def _el(tag: str, attrs: dict[str, str] | None = None, text: str | None = None) -> ET.Element:
    elem = ET.Element(tag)
    if attrs:
        for k, v in attrs.items():
            elem.set(k, str(v))
    if text is not None:
        elem.text = text
    return elem


def _sub(parent: ET.Element, tag: str, attrs: dict[str, str] | None = None, text: str | None = None) -> ET.Element:
    elem = ET.SubElement(parent, tag)
    if attrs:
        for k, v in attrs.items():
            elem.set(k, str(v))
    if text is not None:
        elem.text = text
    return elem


def _parse_xml_with_ns(raw: bytes) -> tuple[ET.Element, dict[str, str]]:
    ns_map: dict[str, str] = {}
    for _event, (prefix, uri) in ET.iterparse(io.BytesIO(raw), events=("start-ns",)):
        if prefix not in ns_map:
            ns_map[prefix] = uri
        if prefix:
            ET.register_namespace(prefix, uri)
    root = ET.fromstring(raw)
    return root, ns_map


def _serialize_xml(root: ET.Element, ns_map: dict[str, str] | None = None, default_ns: str | None = None) -> bytes:
    ns_map = ns_map or {}
    for prefix, uri in ns_map.items():
        if prefix:
            ET.register_namespace(prefix, uri)
    if default_ns is not None:
        ET.register_namespace("", default_ns)
    raw = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    # Restore any root xmlns:prefix declarations dropped by ElementTree (e.g. mc:Ignorable prefixes).
    missing = []
    if ns_map:
        text = raw.decode("utf-8")
        m = re.search(r"<[^\s?!>]+[^>]*>", text)
        if m:
            open_tag = m.group(0)
            for prefix, uri in ns_map.items():
                if not prefix:
                    continue
                decl = f'xmlns:{prefix}="'
                if decl not in open_tag:
                    missing.append(f'xmlns:{prefix}="{uri}"')
            if missing:
                insert_at = m.end() - (2 if open_tag.endswith("/>") else 1)
                text = text[:insert_at] + " " + " ".join(missing) + text[insert_at:]
                raw = text.encode("utf-8")
    return raw


def _read_docx_zip(path: Path) -> tuple[list[tuple[zipfile.ZipInfo, bytes]], dict[str, bytes]]:
    if not path.exists():
        raise FileNotFoundError(f"找不到输入文档：{path}")
    if not path.is_file():
        raise WordDocumentError(f"输入路径不是文件：{path}", code="INVALID_INPUT")
    if not zipfile.is_zipfile(path):
        raise WordDocumentError(
            f"不支持的文件格式：{path.name} 不是有效的 .docx（OOXML ZIP）文档；旧版二进制 .doc 需先转换",
            code="UNSUPPORTED_FORMAT",
        )
    entries: list[tuple[zipfile.ZipInfo, bytes]] = []
    by_name: dict[str, bytes] = {}
    with zipfile.ZipFile(path, "r") as zf:
        for info in zf.infolist():
            data = zf.read(info.filename)
            entries.append((info, data))
            by_name[info.filename] = data
    if "word/document.xml" not in by_name:
        raise WordDocumentError(
            f"文档缺少 word/document.xml，不是有效的 Word (.docx) 文件：{path.name}",
            code="INVALID_DOCX",
        )
    return entries, by_name


def _write_docx_zip(
    output: Path,
    base_entries: list[tuple[zipfile.ZipInfo, bytes]],
    overrides: dict[str, bytes],
    added: dict[str, bytes] | None = None,
) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    added = added or {}
    written: set[str] = set()
    try:
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for info, data in base_entries:
                name = info.filename
                payload = overrides.get(name, data)
                new_info = zipfile.ZipInfo(name, date_time=info.date_time)
                new_info.compress_type = info.compress_type if info.compress_type in (
                    zipfile.ZIP_STORED,
                    zipfile.ZIP_DEFLATED,
                ) else zipfile.ZIP_DEFLATED
                zf.writestr(new_info, payload)
                written.add(name)
            for name, payload in added.items():
                if name not in written:
                    zf.writestr(name, payload, compress_type=zipfile.ZIP_DEFLATED)
    except Exception:
        if output.exists():
            output.unlink(missing_ok=True)
        raise


def _parse_rels(raw: bytes | None) -> dict[str, dict[str, str]]:
    if not raw:
        return {}
    root = ET.fromstring(raw)
    rels: dict[str, dict[str, str]] = {}
    for rel in root.findall(qn(REL_NS, "Relationship")):
        rid = rel.get("Id", "")
        if rid:
            rels[rid] = {
                "id": rid,
                "type": rel.get("Type", ""),
                "target": rel.get("Target", ""),
                "targetMode": rel.get("TargetMode", "Internal"),
            }
    return rels


def _parse_styles(raw: bytes | None) -> dict[str, dict[str, Any]]:
    if not raw:
        return {}
    root = ET.fromstring(raw)
    styles: dict[str, dict[str, Any]] = {}
    for st in root.findall(w("style")):
        sid = st.get(w("styleId"))
        if not sid:
            continue
        name_el = st.find(w("name"))
        based_el = st.find(w("basedOn"))
        ppr = st.find(w("pPr"))
        rpr = st.find(w("rPr"))
        outline_lvl = None
        num_id = None
        if ppr is not None:
            ol = ppr.find(w("outlineLvl"))
            if ol is not None and ol.get(W_VAL) is not None:
                try:
                    outline_lvl = int(ol.get(W_VAL))
                except ValueError:
                    outline_lvl = None
            npr = ppr.find(W_NUMPR)
            if npr is not None:
                nid_el = npr.find(W_NUMID)
                if nid_el is not None:
                    num_id = nid_el.get(W_VAL)
        bold = _rpr_bold(rpr)
        styles[sid] = {
            "id": sid,
            "name": name_el.get(W_VAL, sid) if name_el is not None else sid,
            "basedOn": based_el.get(W_VAL) if based_el is not None else None,
            "outlineLvl": outline_lvl,
            "numId": num_id,
            "bold": bold,
            "type": st.get(w("type"), ""),
        }
    return styles


def _rpr_bold(rpr: ET.Element | None) -> bool | None:
    if rpr is None:
        return None
    b = rpr.find(W_B)
    if b is None:
        return None
    val = b.get(W_VAL)
    if val is None:
        return True
    return val.lower() not in ("0", "false", "off", "none")


def _resolve_style(styles: dict[str, dict[str, Any]], style_id: str | None) -> dict[str, Any]:
    if not style_id or style_id not in styles:
        return {"id": style_id or "Normal", "name": style_id or "Normal", "outlineLvl": None, "numId": None, "bold": False}
    seen: set[str] = set()
    chain = []
    cur: str | None = style_id
    while cur and cur in styles and cur not in seen:
        seen.add(cur)
        chain.append(styles[cur])
        cur = styles[cur].get("basedOn")
    outline_lvl = None
    num_id = None
    bold = False
    for item in chain:
        if outline_lvl is None and item.get("outlineLvl") is not None:
            outline_lvl = item["outlineLvl"]
        if num_id is None and item.get("numId") is not None:
            num_id = item["numId"]
        if item.get("bold") is not None:
            bold = bool(item["bold"])
            break
    return {
        "id": style_id,
        "name": chain[0]["name"],
        "outlineLvl": outline_lvl,
        "numId": num_id,
        "bold": bold,
    }


def _heading_level(style_id: str | None, styles: dict[str, dict[str, Any]], p: ET.Element) -> int | None:
    ppr = p.find(W_PPR)
    if ppr is not None:
        ol = ppr.find(w("outlineLvl"))
        if ol is not None and ol.get(W_VAL) is not None:
            try:
                lvl = int(ol.get(W_VAL))
                if 0 <= lvl <= 8:
                    return lvl + 1
            except ValueError:
                pass
    resolved = _resolve_style(styles, style_id)
    if resolved["outlineLvl"] is not None and 0 <= resolved["outlineLvl"] <= 8:
        return resolved["outlineLvl"] + 1
    for candidate in (style_id or "", resolved.get("name", "")):
        m = re.match(r"^(?:heading|标题)\s*([1-9])$", candidate.strip(), re.IGNORECASE)
        if m:
            return int(m.group(1))
    return None


def _p_style_id(p: ET.Element) -> str | None:
    ppr = p.find(W_PPR)
    if ppr is None:
        return None
    ps = ppr.find(W_PSTYLE)
    return ps.get(W_VAL) if ps is not None else None


def _p_text(p: ET.Element) -> str:
    return "".join(t.text or "" for t in p.iter(W_T))


def _p_plain_analysis(p: ET.Element) -> tuple[bool, list[tuple[str, str]]]:
    """Return (is_plain_editable, [(type_code, zh_label), ...])."""
    found: dict[str, str] = {}
    for child in list(p):
        if child.tag not in PLAIN_P_CHILDREN:
            code, label = NON_PLAIN_TAG_MAP.get(child.tag, ("unsupported_xml", f"复杂元素({child.tag.split('}')[-1]})"))
            found[code] = label
            for desc in child.iter():
                if desc.tag in NON_PLAIN_TAG_MAP:
                    dc, dl = NON_PLAIN_TAG_MAP[desc.tag]
                    found[dc] = dl
        elif child.tag == W_R:
            for rchild in list(child):
                if rchild.tag not in PLAIN_R_CHILDREN:
                    code, label = NON_PLAIN_TAG_MAP.get(
                        rchild.tag, ("unsupported_xml", f"复杂行内元素({rchild.tag.split('}')[-1]})")
                    )
                    found[code] = label
                    for desc in rchild.iter():
                        if desc.tag in NON_PLAIN_TAG_MAP:
                            dc, dl = NON_PLAIN_TAG_MAP[desc.tag]
                            found[dc] = dl
    return (len(found) == 0), list(found.items())


def _p_is_bold(p: ET.Element, style_info: dict[str, Any]) -> bool:
    runs = [r for r in p.findall(W_R) if "".join(t.text or "" for t in r.findall(W_T)).strip()]
    if not runs:
        return False
    style_bold = bool(style_info.get("bold"))
    for r in runs:
        rb = _rpr_bold(r.find(W_RPR))
        if rb is False or (rb is None and not style_bold):
            return False
    return True


def _p_num_id(p: ET.Element, style_info: dict[str, Any]) -> str | None:
    ppr = p.find(W_PPR)
    if ppr is not None:
        npr = ppr.find(W_NUMPR)
        if npr is not None:
            nid = npr.find(W_NUMID)
            if nid is not None and nid.get(W_VAL) not in (None, "0"):
                return nid.get(W_VAL)
    return style_info.get("numId")


def _extract_fields(root: ET.Element) -> list[str]:
    fields: set[str] = set()
    for el in root.iter(W_FLDSIMPLE):
        instr = (el.get(w("instr")) or "").strip()
        if instr:
            fields.add(instr.split()[0].upper())
    for el in root.iter(W_INSTRTEXT):
        instr = (el.text or "").strip()
        if instr:
            fields.add(instr.split()[0].upper())
    return sorted(fields)


def _scan_package_objects(
    by_name: dict[str, bytes],
    doc_root: ET.Element,
    doc_rels: dict[str, dict[str, str]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Scan headers, footers, hyperlinks, images, and all non-fidelity objects."""
    headers: list[dict[str, Any]] = []
    footers: list[dict[str, Any]] = []
    images: list[dict[str, Any]] = []
    hyperlinks: list[dict[str, Any]] = []
    non_fidelity: dict[str, dict[str, Any]] = {}

    def record_nf(kind: str, label: str, reason: str, count: int = 1, scope: str = "document") -> None:
        if kind in non_fidelity:
            non_fidelity[kind]["count"] += count
            if scope not in non_fidelity[kind]["scopes"]:
                non_fidelity[kind]["scopes"].append(scope)
        else:
            non_fidelity[kind] = {
                "type": kind,
                "label": label,
                "count": count,
                "scopes": [scope],
                "fidelity": "preserved_untouched",
                "reason": reason,
            }

    # Macros
    for name in by_name:
        low = name.lower()
        if "vbaproject" in low or "vbadata" in low:
            record_nf("macro", "VBA 宏", "包含宏工程，当前工具不会执行或修改宏，原样保留", scope=name)
        elif low.startswith("word/embeddings/"):
            record_nf("embedded_ole", "嵌入对象（OLE）", "嵌入文件无法由本工具保真编辑，原样保留", scope=name)
        elif low.startswith("word/charts/"):
            record_nf("chart", "图表（Chart）", "图表 XML 无法直接保真编辑，原样保留", scope=name)
        elif low.startswith("word/diagrams/"):
            record_nf("smartart", "SmartArt 图示", "SmartArt 图示无法直接保真编辑，原样保留", scope=name)
        elif low == "word/comments.xml":
            record_nf("comment", "批注（Comments）", "批注内容与锚点不会静默改写，原样保留", scope=name)
        elif low in ("word/footnotes.xml", "word/endnotes.xml"):
            record_nf("footnote_or_endnote", "脚注/尾注", "脚注/尾注不会静默改动，原样保留", scope=name)
        elif low.startswith("customxml/"):
            record_nf("custom_xml", "自定义 XML 部件", "自定义 XML 数据部件原样保留", scope=name)

    # Headers & footers
    for name in sorted(by_name):
        if re.match(r"^word/header\d*\.xml$", name):
            hroot = ET.fromstring(by_name[name])
            htext = "\n".join(_p_text(p) for p in hroot.iter(W_P) if _p_text(p).strip())
            hfields = _extract_fields(hroot)
            headers.append({"part": name, "text": htext, "fields": hfields})
            record_nf("header", "页眉", "页眉默认只读并原样保留，避免破坏版式和页眉域", scope=name)
        elif re.match(r"^word/footer\d*\.xml$", name):
            froot = ET.fromstring(by_name[name])
            ftext = "\n".join(_p_text(p) for p in froot.iter(W_P) if _p_text(p).strip())
            ffields = _extract_fields(froot)
            footers.append({"part": name, "text": ftext, "fields": ffields})
            record_nf("footer", "页脚", "页脚（含页码等域）默认只读并原样保留", scope=name)

    # Relationships: external links and media images
    for rid, rel in sorted(doc_rels.items()):
        if rel.get("targetMode") == "External":
            record_nf(
                "external_relationship",
                "外部链接关系",
                "外部链接关系不会被静默修改或触发网络访问，原样保留",
                scope=f"rel:{rid}",
            )
        if rel.get("type") == REL_TYPE_IMAGE:
            target = rel.get("target", "")
            part_name = target if target.startswith("word/") else f"word/{target.lstrip('/')}"
            size = len(by_name.get(part_name, b""))
            images.append({"part": part_name, "relId": rid, "target": target, "bytes": size})

    # Also catch any word/media/* not directly linked from document.xml (e.g. header/footer images)
    known_img_parts = {img["part"] for img in images}
    for name in sorted(by_name):
        if name.startswith("word/media/") and name not in known_img_parts:
            images.append({"part": name, "relId": "", "target": name.removeprefix("word/"), "bytes": len(by_name[name])})

    if images:
        record_nf(
            "image",
            "嵌入图片",
            "图片二进制与媒体关系原样保留；含图片的段落不会执行文本替换以防丢失版式",
            count=len(images),
            scope="word/media",
        )

    # Document-body hyperlinks & inline non-plain elements
    body = doc_root.find(W_BODY)
    if body is not None:
        p_idx = 0
        for child in list(body):
            if child.tag == W_P:
                _collect_para_objects(child, f"paragraph:{p_idx}", doc_rels, hyperlinks, record_nf)
                p_idx += 1
            elif child.tag == W_TBL:
                for p in child.iter(W_P):
                    _collect_para_objects(p, "table", doc_rels, hyperlinks, record_nf)

    return headers, footers, hyperlinks, images, list(non_fidelity.values())


def _collect_para_objects(
    p: ET.Element,
    location: str,
    doc_rels: dict[str, dict[str, str]],
    hyperlinks: list[dict[str, Any]],
    record_nf,
) -> None:
    for hl in p.iter(W_HYPERLINK):
        rid = hl.get(R_ID)
        anchor = hl.get(w("anchor"))
        rel = doc_rels.get(rid or "", {})
        target = rel.get("target") or (f"#{anchor}" if anchor else None)
        hyperlinks.append(
            {
                "location": location,
                "text": "".join(t.text or "" for t in hl.iter(W_T)),
                "target": target,
                "external": rel.get("targetMode") == "External",
            }
        )
    plain, non_plain = _p_plain_analysis(p)
    if not plain:
        reason_map = {
            "hyperlink": "含超链接的段落不支持直接跨 run 文本替换，编辑时跳过并原样保留",
            "drawing_or_image": "含图片或图形对象的段落编辑时跳过并原样保留",
            "field": "含动态域（如 PAGE/DATE/TOC）的段落编辑时跳过并原样保留",
            "revision": "含修订追踪记录的段落不会静默接受或改写，原样保留",
            "embedded_ole": "含嵌入 OLE 对象的段落不会静默改动，原样保留",
            "content_control": "含内容控件（SDT）的段落无法保证控件绑定保真，原样保留",
            "equation": "含数学公式的段落无法直接文本替换，原样保留",
            "comment": "含批注锚点的段落编辑时跳过以防破坏批注范围，原样保留",
            "footnote_or_endnote": "含脚注/尾注引用的段落编辑时跳过，原样保留",
            "textbox": "含文本框的段落编辑时跳过，原样保留",
            "special_inline": "含制表符/换行符等特殊行内元素的段落编辑时跳过以保留排版",
        }
        for code, label in non_plain:
            record_nf(code, label, reason_map.get(code, "复杂 Word 对象无法完全保真编辑，原样保留"), scope=location)


def _format_non_fidelity_warnings(non_fidelity: list[dict[str, Any]]) -> list[str]:
    out = []
    for item in non_fidelity:
        out.append(f"保真说明：{item['label']}（{item['count']} 处）— {item['reason']}")
    return out


def _extract_tables(body: ET.Element, max_rows: int = 50) -> list[dict[str, Any]]:
    tables = []
    for t_idx, tbl in enumerate(body.findall(W_TBL)):
        trs = tbl.findall(W_TR)
        max_cols = 0
        has_merged = False
        rows_preview: list[list[str]] = []
        for r_idx, tr in enumerate(trs):
            tcs = tr.findall(W_TC)
            max_cols = max(max_cols, len(tcs))
            row_vals: list[str] = []
            for tc in tcs:
                tcpr = tc.find(W_TCPR)
                if tcpr is not None and (tcpr.find(W_GRIDSPAN) is not None or tcpr.find(W_VMERGE) is not None):
                    has_merged = True
                cell_text = "\n".join(_p_text(p) for p in tc.findall(W_P))
                row_vals.append(cell_text)
            if r_idx < max_rows:
                rows_preview.append(row_vals)
        tables.append(
            {
                "index": t_idx,
                "rows": len(trs),
                "cols": max_cols,
                "hasMergedCells": has_merged,
                "previewRows": rows_preview,
                "truncated": len(trs) > max_rows,
            }
        )
    return tables


def inspect_document(input_path: Path, options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Read headings, paragraphs, tables, headers/footers, images, links, and non-fidelity objects."""
    opts = options or {}
    limit = int(opts.get("limit", 100))
    max_table_rows = int(opts.get("maxTableRows", 50))

    _, by_name = _read_docx_zip(input_path)
    doc_root, _ = _parse_xml_with_ns(by_name["word/document.xml"])
    styles = _parse_styles(by_name.get("word/styles.xml"))
    doc_rels = _parse_rels(by_name.get("word/_rels/document.xml.rels"))

    body = doc_root.find(W_BODY)
    if body is None:
        raise WordDocumentError("word/document.xml 缺少 w:body 节点", code="INVALID_DOCX")

    headers, footers, hyperlinks, images, non_fidelity = _scan_package_objects(by_name, doc_root, doc_rels)

    paragraphs: list[dict[str, Any]] = []
    headings: list[dict[str, Any]] = []
    all_body_ps = body.findall(W_P)
    list_para_count = 0

    for idx, p in enumerate(all_body_ps):
        style_id = _p_style_id(p)
        style_info = _resolve_style(styles, style_id)
        h_lvl = _heading_level(style_id, styles, p)
        text = _p_text(p)
        num_id = _p_num_id(p, style_info)
        if num_id is not None:
            list_para_count += 1
        plain, non_plain = _p_plain_analysis(p)
        if h_lvl is not None:
            headings.append({"index": idx, "level": h_lvl, "style": style_info["name"], "text": text})
        if idx < limit:
            paragraphs.append(
                {
                    "index": idx,
                    "text": text,
                    "style": style_info["name"],
                    "styleId": style_id or "Normal",
                    "headingLevel": h_lvl,
                    "bold": _p_is_bold(p, style_info),
                    "listed": num_id is not None,
                    "numId": num_id,
                    "runs": len(p.findall(W_R)),
                    "plainEditable": plain,
                    "nonPlainTypes": [code for code, _ in non_plain],
                }
            )

    tables = _extract_tables(body, max_rows=max_table_rows)
    section_count = 1 + sum(1 for p in all_body_ps if p.find(f"{W_PPR}/{W_SECTPR}") is not None)
    footer_fields = sorted({f for ft in footers for f in ft["fields"]})
    header_fields = sorted({f for hd in headers for f in hd["fields"]})

    warnings = _format_non_fidelity_warnings(non_fidelity)
    summary = (
        f"Word 文档 {input_path.name}：{len(all_body_ps)} 段（含 {len(headings)} 个标题、{list_para_count} 个列表项）、"
        f"{len(tables)} 个表格、{len(images)} 张图片、{len(hyperlinks)} 处超链接、"
        f"页眉 {len(headers)} / 页脚 {len(footers)}"
        + (f"（页脚域：{', '.join(footer_fields)}）" if footer_fields else "")
    )

    return {
        "summary": summary,
        "changes": [],
        "warnings": warnings,
        "preview": {
            "stats": {
                "paragraphs": len(all_body_ps),
                "headings": len(headings),
                "tables": len(tables),
                "images": len(images),
                "hyperlinks": len(hyperlinks),
                "headers": len(headers),
                "footers": len(footers),
                "sections": section_count,
                "listParagraphs": list_para_count,
                "headerFields": header_fields,
                "footerFields": footer_fields,
            },
            "headings": headings,
            "paragraphs": paragraphs,
            "tables": tables,
            "headers": headers,
            "footers": footers,
            "hyperlinks": hyperlinks,
            "images": images,
            "nonFidelityObjects": non_fidelity,
            "truncated": len(all_body_ps) > limit,
        },
    }


def _compile_rules(options: dict[str, Any]) -> list[dict[str, Any]]:
    raw_rules = options.get("replacements")
    if raw_rules is None:
        if "find" not in options:
            raise WordDocumentError("replace 操作必须提供 find 或 replacements 参数", code="INVALID_OPTIONS")
        if "replacement" not in options:
            raise WordDocumentError("replace 操作必须提供 replacement 参数", code="INVALID_OPTIONS")
        raw_rules = [
            {
                "find": options["find"],
                "replacement": options["replacement"],
                "regex": bool(options.get("regex", False)),
                "caseSensitive": bool(options.get("caseSensitive", True)),
            }
        ]
    if not isinstance(raw_rules, list) or not raw_rules:
        raise WordDocumentError("replacements 必须是非空列表", code="INVALID_OPTIONS")

    compiled = []
    for idx, rule in enumerate(raw_rules):
        if not isinstance(rule, dict):
            raise WordDocumentError(f"replacements[{idx}] 必须是对象", code="INVALID_OPTIONS")
        find = rule.get("find")
        repl = rule.get("replacement")
        if not isinstance(find, str) or not find:
            raise WordDocumentError(f"第 {idx + 1} 条替换规则的 find 必须是非空字符串", code="INVALID_OPTIONS")
        if not isinstance(repl, str):
            raise WordDocumentError(f"第 {idx + 1} 条替换规则的 replacement 必须是字符串", code="INVALID_OPTIONS")
        use_regex = bool(rule.get("regex", options.get("regex", False)))
        case_sensitive = bool(rule.get("caseSensitive", options.get("caseSensitive", True)))
        flags = 0 if case_sensitive else re.IGNORECASE
        try:
            pattern = re.compile(find if use_regex else re.escape(find), flags)
        except re.error as exc:
            raise WordDocumentError(f"无效的正则表达式 {find!r}：{exc}", code="INVALID_REGEX") from exc
        compiled.append(
            {
                "index": idx,
                "find": find,
                "replacement": repl,
                "regex": use_regex,
                "caseSensitive": case_sensitive,
                "pattern": pattern,
                "matched": 0,
                "skippedMatches": 0,
            }
        )
    return compiled


def _replace_in_plain_paragraph(p: ET.Element, pattern: re.Pattern[str], replacement: str, use_regex: bool) -> int:
    """Replace across w:r / w:t runs in a verified plain paragraph, preserving surrounding run formatting."""
    runs = p.findall(W_R)
    ts = [t for r in runs for t in r.findall(W_T)]
    if not ts:
        return 0
    full_text = "".join(t.text or "" for t in ts)
    matches = [m for m in pattern.finditer(full_text) if m.end() > m.start()]
    if not matches:
        return 0

    for m in reversed(matches):
        rep_text = m.expand(replacement) if use_regex else replacement
        pos = 0
        for t in ts:
            txt = t.text or ""
            s, e = pos, pos + len(txt)
            pos = e
            if s < m.end() and e > m.start():
                prefix = txt[: max(m.start() - s, 0)]
                middle = rep_text if s <= m.start() else ""
                suffix = txt[min(m.end(), e) - s :]
                t.text = prefix + middle + suffix
                t.set(XML_SPACE, "preserve")
    return len(matches)


def replace_in_document(input_path: Path, output_path: Path | None, options: dict[str, Any]) -> dict[str, Any]:
    """Cross-run formatted find/replace in body paragraphs and optional tables."""
    opts = options or {}
    rules = _compile_rules(opts)
    include_tables = bool(opts.get("includeTables", True))
    dry_run = bool(opts.get("dryRun", False))
    allow_no_match = bool(opts.get("allowNoMatch", False))
    require_all_matches = bool(opts.get("requireAllMatches", True))
    para_filter = set(opts["paragraphIndices"]) if opts.get("paragraphIndices") is not None else None
    table_filter = set(opts["tableIndices"]) if opts.get("tableIndices") is not None else None

    if not dry_run:
        _validate_write_output(output_path, [input_path])

    entries, by_name = _read_docx_zip(input_path)
    doc_root, doc_ns = _parse_xml_with_ns(by_name["word/document.xml"])
    doc_rels = _parse_rels(by_name.get("word/_rels/document.xml.rels"))
    body = doc_root.find(W_BODY)
    if body is None:
        raise WordDocumentError("word/document.xml 缺少 w:body 节点", code="INVALID_DOCX")

    headers, footers, _hyperlinks, _images, non_fidelity = _scan_package_objects(by_name, doc_root, doc_rels)

    changes: list[dict[str, Any]] = []
    skipped_items: list[dict[str, Any]] = []
    warnings = _format_non_fidelity_warnings(non_fidelity)

    changed_para_indices: list[int] = []
    changed_table_indices: set[int] = set()
    changed_table_cells: set[tuple[int, int, int]] = set()

    def process_paragraph(p: ET.Element, meta: dict[str, Any]) -> None:
        plain, non_plain = _p_plain_analysis(p)
        before_text = _p_text(p)
        if not plain:
            would_match = 0
            for rule in rules:
                cnt = sum(1 for m in rule["pattern"].finditer(before_text) if m.end() > m.start())
                if cnt:
                    rule["skippedMatches"] += cnt
                    would_match += cnt
            if would_match:
                labels = [lbl for _, lbl in non_plain]
                skipped_items.append(
                    {
                        **meta,
                        "skippedMatches": would_match,
                        "reasons": [code for code, _ in non_plain],
                        "labels": labels,
                        "text": before_text,
                    }
                )
                loc = (
                    f"第 {meta['paragraphIndex']} 段"
                    if meta["kind"] == "paragraph"
                    else f"表 {meta['tableIndex']} 第 {meta['row']} 行第 {meta['col']} 列"
                )
                warnings.append(
                    f"已跳过 {loc}（含 {'/'.join(labels)}）：检测到 {would_match} 处匹配，但为保真未修改该段落"
                )
            return

        total_hits = 0
        for rule in rules:
            hits = _replace_in_plain_paragraph(p, rule["pattern"], rule["replacement"], rule["regex"])
            if hits:
                rule["matched"] += hits
                total_hits += hits
        if total_hits:
            after_text = _p_text(p)
            changes.append({**meta, "matches": total_hits, "before": before_text, "after": after_text})
            if meta["kind"] == "paragraph":
                changed_para_indices.append(meta["paragraphIndex"])
            else:
                changed_table_indices.add(meta["tableIndex"])
                changed_table_cells.add((meta["tableIndex"], meta["row"], meta["col"]))

    # Body paragraphs
    for p_idx, p in enumerate(body.findall(W_P)):
        if para_filter is not None and p_idx not in para_filter:
            continue
        process_paragraph(p, {"kind": "paragraph", "paragraphIndex": p_idx})

    # Tables
    if include_tables:
        for t_idx, tbl in enumerate(body.findall(W_TBL)):
            if table_filter is not None and t_idx not in table_filter:
                continue
            for r_idx, tr in enumerate(tbl.findall(W_TR)):
                for c_idx, tc in enumerate(tr.findall(W_TC)):
                    for cp_idx, p in enumerate(tc.findall(W_P)):
                        process_paragraph(
                            p,
                            {
                                "kind": "table_cell",
                                "tableIndex": t_idx,
                                "row": r_idx,
                                "col": c_idx,
                                "cellParagraphIndex": cp_idx,
                            },
                        )

    # Check if headers/footers also contain matches (read-only notice)
    hf_matches: list[dict[str, Any]] = []
    for hf in [*headers, *footers]:
        cnt = sum(sum(1 for m in r["pattern"].finditer(hf["text"]) if m.end() > m.start()) for r in rules)
        if cnt:
            hf_matches.append({"part": hf["part"], "matches": cnt})
            warnings.append(f"页眉/页脚 {hf['part']} 中另有 {cnt} 处文本匹配，默认保持原样未修改")

    total_replacements = sum(r["matched"] for r in rules)
    unmatched_rules = [r["find"] for r in rules if r["matched"] == 0]

    if not allow_no_match and (total_replacements == 0 or (require_all_matches and unmatched_rules)):
        skipped_total = sum(r["skippedMatches"] for r in rules)
        hf_total = sum(x["matches"] for x in hf_matches)
        extra_notes = []
        if skipped_total:
            extra_notes.append(f"另有 {skipped_total} 处位于含超链接/图片/域/修订等不可保真对象的段落中已跳过")
        if hf_total:
            extra_notes.append(f"另有 {hf_total} 处位于只读页眉/页脚中未修改")
        detail = f"（{'；'.join(extra_notes)}）" if extra_notes else ""
        raise NoMatchError(
            f"未找到可替换的匹配项：{', '.join(repr(x) for x in unmatched_rules)}，未生成输出文件{detail}",
            details={
                "unmatched": unmatched_rules,
                "skippedMatches": skipped_items,
                "headerFooterMatches": hf_matches,
            },
        )

    impact = {
        "totalReplacements": total_replacements,
        "changedParagraphCount": len(changed_para_indices),
        "changedParagraphIndices": changed_para_indices,
        "changedTableCount": len(changed_table_indices),
        "changedTableIndices": sorted(changed_table_indices),
        "changedTableCellCount": len(changed_table_cells),
        "skippedParagraphCount": len(skipped_items),
        "skippedMatches": skipped_items,
        "headerFooterMatches": hf_matches,
        "unmatchedPatterns": unmatched_rules,
        "dryRun": dry_run,
    }

    verified = False
    if not dry_run and output_path is not None:
        new_doc_xml = _serialize_xml(doc_root, doc_ns)
        _write_docx_zip(output_path, entries, {"word/document.xml": new_doc_xml})
        verified = _verify_replace_output(output_path, changes, by_name)

    if total_replacements == 0:
        warnings.append("警告：本次替换匹配数为 0（allowNoMatch=true），文档内容未发生变化")
        summary = f"未匹配任何可替换文本（跳过 {len(skipped_items)} 处不可保真段落）"
    else:
        action_verb = "预计替换" if dry_run else "已替换"
        parts = []
        if changed_para_indices:
            idx_str = "、".join(str(i) for i in changed_para_indices[:10])
            if len(changed_para_indices) > 10:
                idx_str += "…"
            parts.append(f"正文 {len(changed_para_indices)} 段（索引 {idx_str}）")
        if changed_table_indices:
            t_str = "、".join(str(i) for i in sorted(changed_table_indices))
            parts.append(f"{len(changed_table_indices)} 个表格（表 {t_str}，共 {len(changed_table_cells)} 个单元格）")
        summary = f"{action_verb} {total_replacements} 处：改动{'、'.join(parts)}" + (
            f"；跳过 {len(skipped_items)} 处含不可保真对象的段落" if skipped_items else ""
        )

    return {
        "summary": summary,
        "changes": changes,
        "warnings": warnings,
        "preview": {
            "impact": impact,
            "verified": verified,
            "nonFidelityObjects": non_fidelity,
        },
    }


def _verify_replace_output(output_path: Path, changes: list[dict[str, Any]], orig_by_name: dict[str, bytes]) -> bool:
    """Re-open output .docx and verify changed paragraphs/cells and untouched package parts."""
    _, out_by_name = _read_docx_zip(output_path)
    out_root, _ = _parse_xml_with_ns(out_by_name["word/document.xml"])
    body = out_root.find(W_BODY)
    if body is None:
        raise WordDocumentError("输出校验失败：word/document.xml 缺少 w:body", code="VERIFY_FAILED")

    body_ps = body.findall(W_P)
    tables = body.findall(W_TBL)
    for ch in changes:
        if ch["kind"] == "paragraph":
            actual = _p_text(body_ps[ch["paragraphIndex"]])
        else:
            tr = tables[ch["tableIndex"]].findall(W_TR)[ch["row"]]
            tc = tr.findall(W_TC)[ch["col"]]
            actual = _p_text(tc.findall(W_P)[ch["cellParagraphIndex"]])
        if actual != ch["after"]:
            raise WordDocumentError(
                f"输出校验失败：写入后重开文本不一致（期望 {ch['after']!r}，实际 {actual!r}）",
                code="VERIFY_FAILED",
            )

    # Confirm all non-document.xml parts remain byte-for-byte identical.
    for name, orig_bytes in orig_by_name.items():
        if name == "word/document.xml":
            continue
        if out_by_name.get(name) != orig_bytes:
            raise WordDocumentError(f"输出校验失败：未选部件 {name} 发生意外变更", code="VERIFY_FAILED")
    return True


# ---------------------------------------------------------------------------
# Numbering, paragraph, heading, and table builders
# ---------------------------------------------------------------------------

def _ensure_numbering(
    by_name: dict[str, bytes],
    overrides: dict[str, bytes],
    added: dict[str, bytes],
) -> tuple[ET.Element, dict[str, str]]:
    """Return (numbering_root, ns_map), creating word/numbering.xml + rel + content-type if absent."""
    if "word/numbering.xml" in overrides:
        return _parse_xml_with_ns(overrides["word/numbering.xml"])
    if "word/numbering.xml" in by_name:
        return _parse_xml_with_ns(by_name["word/numbering.xml"])

    numbering_root = _el(w("numbering"))
    ns_map = {"w": W_NS}

    # Add Content-Type override
    ct_raw = overrides.get("[Content_Types].xml", by_name["[Content_Types].xml"])
    ct_root = ET.fromstring(ct_raw)
    has_override = any(
        el.get("PartName") == "/word/numbering.xml" for el in ct_root.findall(qn(CT_NS, "Override"))
    )
    if not has_override:
        _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/numbering.xml", "ContentType": CT_NUMBERING})
        overrides["[Content_Types].xml"] = _serialize_xml(ct_root, default_ns=CT_NS)

    # Add relationship in word/_rels/document.xml.rels
    rels_key = "word/_rels/document.xml.rels"
    rels_raw = overrides.get(rels_key, by_name.get(rels_key))
    if rels_raw:
        rels_root = ET.fromstring(rels_raw)
    else:
        rels_root = _el(qn(REL_NS, "Relationships"))
    existing_rels = rels_root.findall(qn(REL_NS, "Relationship"))
    if not any(r.get("Type") == REL_TYPE_NUMBERING for r in existing_rels):
        used_nums = []
        for r in existing_rels:
            m = re.match(r"^rId(\d+)$", r.get("Id", ""))
            if m:
                used_nums.append(int(m.group(1)))
        next_rid = f"rId{(max(used_nums) if used_nums else 0) + 1}"
        _sub(
            rels_root,
            qn(REL_NS, "Relationship"),
            {"Id": next_rid, "Type": REL_TYPE_NUMBERING, "Target": "numbering.xml"},
        )
        rels_bytes = _serialize_xml(rels_root, default_ns=REL_NS)
        if rels_key in by_name:
            overrides[rels_key] = rels_bytes
        else:
            added[rels_key] = rels_bytes

    return numbering_root, ns_map


def _allocate_list_num_id(numbering_root: ET.Element, ordered: bool = True) -> str:
    """Create a fresh abstractNum + num starting at 1 in schema order (abstractNum before num)."""
    ids = [0]
    for el in numbering_root.findall(w("abstractNum")):
        val = el.get(w("abstractNumId"))
        if val and val.isdigit():
            ids.append(int(val))
    for el in numbering_root.findall(w("num")):
        val = el.get(w("numId"))
        if val and val.isdigit():
            ids.append(int(val))
    nid = str(max(ids) + 1)

    abs_num = _el(w("abstractNum"), {w("abstractNumId"): nid})
    lvl = _sub(abs_num, w("lvl"), {w("ilvl"): "0"})
    _sub(lvl, w("start"), {W_VAL: "1"})
    _sub(lvl, w("numFmt"), {W_VAL: "decimal" if ordered else "bullet"})
    _sub(lvl, w("lvlText"), {W_VAL: "%1." if ordered else "•"})
    _sub(lvl, w("lvlJc"), {W_VAL: "left"})
    ppr = _sub(lvl, W_PPR)
    _sub(ppr, w("ind"), {w("left"): "420", w("hanging"): "420"})
    if not ordered:
        rpr = _sub(lvl, W_RPR)
        _sub(rpr, w("rFonts"), {w("ascii"): "Symbol", w("hAnsi"): "Symbol", w("hint"): "default"})

    children = list(numbering_root)
    insert_pos = len(children)
    for i, ch in enumerate(children):
        if ch.tag == w("num"):
            insert_pos = i
            break
    numbering_root.insert(insert_pos, abs_num)

    num = _sub(numbering_root, w("num"), {w("numId"): nid})
    _sub(num, w("abstractNumId"), {W_VAL: nid})
    return nid


def _make_run(text: str, *, bold: bool = False, color: str | None = None, size_hp: int | None = None) -> ET.Element:
    r = _el(W_R)
    if bold or color or size_hp:
        rpr = _sub(r, W_RPR)
        if bold:
            _sub(rpr, W_B)
            _sub(rpr, w("bCs"))
        if color:
            _sub(rpr, w("color"), {W_VAL: color.lstrip("#")})
        if size_hp:
            _sub(rpr, w("sz"), {W_VAL: str(size_hp)})
            _sub(rpr, w("szCs"), {W_VAL: str(size_hp)})
    t = _sub(r, W_T, {XML_SPACE: "preserve"}, text)
    return r


def _make_paragraph(
    text: str,
    *,
    style_id: str | None = None,
    num_id: str | None = None,
    bold: bool = False,
    color: str | None = None,
    size_hp: int | None = None,
    page_break_before: bool = False,
    space_before: int | None = None,
    space_after: int | None = None,
) -> ET.Element:
    p = _el(W_P)
    need_ppr = any(
        x is not None and x is not False
        for x in (style_id, num_id, page_break_before, space_before, space_after)
    )
    if need_ppr:
        ppr = _sub(p, W_PPR)
        if style_id:
            _sub(ppr, W_PSTYLE, {W_VAL: style_id})
        if page_break_before:
            _sub(ppr, w("pageBreakBefore"))
        if num_id:
            npr = _sub(ppr, W_NUMPR)
            _sub(npr, W_ILVL, {W_VAL: "0"})
            _sub(npr, W_NUMID, {W_VAL: str(num_id)})
        if space_before is not None or space_after is not None:
            attrs = {}
            if space_before is not None:
                attrs[w("before")] = str(space_before)
            if space_after is not None:
                attrs[w("after")] = str(space_after)
            _sub(ppr, w("spacing"), attrs)
    if text:
        p.append(_make_run(text, bold=bold, color=color, size_hp=size_hp))
    return p


def _make_section_break_paragraph(section_type: str = "nextPage", template_sect_pr: ET.Element | None = None) -> ET.Element:
    """Create a paragraph carrying w:pPr/w:sectPr for a real Word section break."""
    p = _el(W_P)
    ppr = _sub(p, W_PPR)
    if template_sect_pr is not None:
        sect_pr = copy.deepcopy(template_sect_pr)
        for old in sect_pr.findall(w("type")):
            sect_pr.remove(old)
        # Place w:type after headerReference/footerReference/footnotePr/endnotePr per CT_SectPr order.
        before_type = {w("headerReference"), w("footerReference"), w("footnotePr"), w("endnotePr")}
        idx = 0
        for ch in list(sect_pr):
            if ch.tag in before_type:
                idx += 1
            else:
                break
        sect_pr.insert(idx, _el(w("type"), {W_VAL: section_type}))
    else:
        sect_pr = _el(W_SECTPR)
        _sub(sect_pr, w("type"), {W_VAL: section_type})
        _sub(sect_pr, w("pgSz"), {w("w"): "11906", w("h"): "16838"})
        _sub(sect_pr, w("pgMar"), {w("top"): "1440", w("right"): "1440", w("bottom"): "1440", w("left"): "1440"})
    ppr.append(sect_pr)
    return p


def _make_table(spec: dict[str, Any], has_table_grid_style: bool = True) -> ET.Element:
    headers = spec.get("headers") or []
    rows = spec.get("rows") or []
    if not isinstance(headers, list) or not isinstance(rows, list):
        raise WordDocumentError("表格配置需包含 headers（列表）和/或 rows（二维列表）", code="INVALID_OPTIONS")
    all_rows: list[tuple[bool, list[str]]] = []
    if headers:
        all_rows.append((True, [str(c) for c in headers]))
    for row in rows:
        if not isinstance(row, list):
            raise WordDocumentError("表格 rows 中的每一行必须是列表", code="INVALID_OPTIONS")
        all_rows.append((False, [str(c) for c in row]))
    if not all_rows:
        raise WordDocumentError("表格不能为空（缺少 headers 和 rows）", code="INVALID_OPTIONS")

    num_cols = max(len(r) for _, r in all_rows)
    if num_cols == 0:
        raise WordDocumentError("表格列数不能为 0", code="INVALID_OPTIONS")
    col_width = max(1200, 9026 // num_cols)

    tbl = _el(W_TBL)
    tbl_pr = _sub(tbl, w("tblPr"))
    if has_table_grid_style:
        _sub(tbl_pr, w("tblStyle"), {W_VAL: "TableGrid"})
    _sub(tbl_pr, w("tblW"), {w("w"): str(col_width * num_cols), w("type"): "dxa"})
    borders = _sub(tbl_pr, w("tblBorders"))
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        _sub(borders, w(edge), {W_VAL: "single", w("sz"): "4", w("space"): "0", w("color"): "BFBFBF"})
    cell_mar = _sub(tbl_pr, w("tblCellMar"))
    _sub(cell_mar, w("top"), {w("w"): "80", w("type"): "dxa"})
    _sub(cell_mar, w("bottom"), {w("w"): "80", w("type"): "dxa"})
    _sub(cell_mar, w("left"), {w("w"): "120", w("type"): "dxa"})
    _sub(cell_mar, w("right"), {w("w"): "120", w("type"): "dxa"})

    grid = _sub(tbl, w("tblGrid"))
    for _ in range(num_cols):
        _sub(grid, w("gridCol"), {w("w"): str(col_width)})

    for is_header, cells in all_rows:
        tr = _sub(tbl, W_TR)
        if is_header:
            trpr = _sub(tr, w("trPr"))
            _sub(trpr, w("tblHeader"))
        padded = cells + [""] * (num_cols - len(cells))
        for cell_val in padded:
            tc = _sub(tr, W_TC)
            tcpr = _sub(tc, W_TCPR)
            _sub(tcpr, w("tcW"), {w("w"): str(col_width), w("type"): "dxa"})
            if is_header:
                _sub(tcpr, w("shd"), {W_VAL: "clear", w("color"): "auto", w("fill"): "F2F4F8"})
            tc.append(_make_paragraph(cell_val, bold=is_header))
    return tbl


def _find_heading_style_id(styles: dict[str, dict[str, Any]], level: int) -> str | None:
    lvl = max(1, min(9, int(level)))
    target_names = {f"heading {lvl}", f"heading{lvl}", f"标题 {lvl}", f"标题{lvl}"}
    for sid, info in styles.items():
        if info.get("outlineLvl") == lvl - 1 or info.get("name", "").lower() in target_names or sid.lower() in target_names:
            return sid
    return f"Heading{lvl}" if f"Heading{lvl}" in styles else None


def _build_content_elements(
    options: dict[str, Any],
    styles: dict[str, dict[str, Any]],
    alloc_num_id,
    *,
    default_para_style: str | None = None,
    template_sect_pr: ET.Element | None = None,
) -> tuple[list[ET.Element], list[dict[str, Any]], dict[str, int]]:
    """Build XML elements for sections, paragraphs, lists, and tables."""
    elements: list[ET.Element] = []
    changes: list[dict[str, Any]] = []
    counts = {
        "insertedParagraphCount": 0,
        "insertedHeadingCount": 0,
        "insertedListItemCount": 0,
        "insertedTableCount": 0,
        "insertedSectionBreakCount": 0,
    }
    has_table_grid = "TableGrid" in styles

    def add_list(items: Sequence[str], ordered: bool) -> None:
        if not items:
            return
        nid = alloc_num_id(ordered)
        list_style = "ListParagraph" if "ListParagraph" in styles else None
        for item in items:
            text = str(item)
            elements.append(_make_paragraph(text, style_id=list_style, num_id=nid))
            counts["insertedParagraphCount"] += 1
            counts["insertedListItemCount"] += 1
        changes.append(
            {
                "kind": "insert_list",
                "ordered": ordered,
                "numId": nid,
                "count": len(items),
                "items": [str(x) for x in items],
            }
        )

    def add_table(spec: dict[str, Any]) -> None:
        tbl = _make_table(spec, has_table_grid_style=has_table_grid)
        elements.append(tbl)
        counts["insertedTableCount"] += 1
        rows = len(tbl.findall(W_TR))
        cols = len(tbl.findall(W_TR)[0].findall(W_TC)) if rows else 0
        changes.append({"kind": "insert_table", "rows": rows, "cols": cols, "headers": spec.get("headers") or []})

    # Top-level paragraphs
    top_paras = options.get("paragraphs") or []
    if isinstance(top_paras, str):
        top_paras = [top_paras]
    para_style = options.get("style", default_para_style)
    for text in top_paras:
        elements.append(_make_paragraph(str(text), style_id=para_style))
        counts["insertedParagraphCount"] += 1
        changes.append({"kind": "insert_paragraph", "text": str(text), "style": para_style or "Normal"})

    # Top-level lists
    if options.get("numbered"):
        add_list(options["numbered"], ordered=True)
    if options.get("bullets"):
        add_list(options["bullets"], ordered=False)
    if options.get("list"):
        lst = options["list"]
        if isinstance(lst, dict):
            add_list(lst.get("items") or [], ordered=bool(lst.get("ordered", True)))
        elif isinstance(lst, list):
            add_list(lst, ordered=bool(options.get("ordered", True)))
    elif options.get("items"):
        add_list(options["items"], ordered=bool(options.get("ordered", True)))

    # Top-level tables
    if options.get("table"):
        add_table(options["table"])
    for tbl_spec in options.get("tables") or []:
        add_table(tbl_spec)

    # Structured sections
    for sec in options.get("sections") or []:
        if not isinstance(sec, dict):
            raise WordDocumentError("sections 中的每一项必须是对象", code="INVALID_OPTIONS")
        sec_break = sec.get("sectionBreak")
        if sec_break:
            sec_type = sec_break if isinstance(sec_break, str) else "nextPage"
            elements.append(_make_section_break_paragraph(sec_type, template_sect_pr))
            counts["insertedParagraphCount"] += 1
            counts["insertedSectionBreakCount"] += 1
            changes.append({"kind": "insert_section_break", "sectionType": sec_type})

        heading = sec.get("heading")
        if heading:
            level = int(sec.get("level", 2))
            h_style = _find_heading_style_id(styles, level)
            elements.append(
                _make_paragraph(
                    str(heading),
                    style_id=h_style,
                    bold=(h_style is None),
                    size_hp=32 if (h_style is None and level == 1) else (28 if h_style is None else None),
                    page_break_before=bool(sec.get("pageBreakBefore", False)),
                )
            )
            counts["insertedParagraphCount"] += 1
            counts["insertedHeadingCount"] += 1
            changes.append({"kind": "insert_heading", "level": level, "text": str(heading)})

        for text in sec.get("paragraphs") or []:
            elements.append(_make_paragraph(str(text), style_id=para_style))
            counts["insertedParagraphCount"] += 1
            changes.append({"kind": "insert_paragraph", "text": str(text), "style": para_style or "Normal"})

        if sec.get("numbered"):
            add_list(sec["numbered"], ordered=True)
        if sec.get("bullets"):
            add_list(sec["bullets"], ordered=False)
        if sec.get("items"):
            add_list(sec["items"], ordered=bool(sec.get("ordered", True)))

        if sec.get("table"):
            add_table(sec["table"])
        for tbl_spec in sec.get("tables") or []:
            add_table(tbl_spec)

    return elements, changes, counts


# ---------------------------------------------------------------------------
# Operation 4: insert
# ---------------------------------------------------------------------------

def insert_into_document(input_path: Path, output_path: Path | None, options: dict[str, Any]) -> dict[str, Any]:
    """Insert sectioned content, paragraphs, tables, and numbered/bullet lists into an existing .docx."""
    opts = options or {}
    dry_run = bool(opts.get("dryRun", False))
    if not dry_run:
        _validate_write_output(output_path, [input_path])

    entries, by_name = _read_docx_zip(input_path)
    doc_root, doc_ns = _parse_xml_with_ns(by_name["word/document.xml"])
    styles = _parse_styles(by_name.get("word/styles.xml"))
    doc_rels = _parse_rels(by_name.get("word/_rels/document.xml.rels"))
    body = doc_root.find(W_BODY)
    if body is None:
        raise WordDocumentError("word/document.xml 缺少 w:body 节点", code="INVALID_DOCX")

    _headers, _footers, _hyperlinks, _images, non_fidelity = _scan_package_objects(by_name, doc_root, doc_rels)
    warnings = _format_non_fidelity_warnings(non_fidelity)

    body_children = list(body)
    body_ps = [el for el in body_children if el.tag == W_P]
    trailing_sect_pr = body.find(W_SECTPR)

    # Resolve insertion index inside body_children
    anchor_desc = "文档末尾"
    inherited_style: str | None = None
    insert_idx = len(body_children) - (1 if (body_children and body_children[-1].tag == W_SECTPR) else 0)

    if opts.get("afterParagraph") is not None:
        p_idx = int(opts["afterParagraph"])
        if not (0 <= p_idx < len(body_ps)):
            raise NoMatchError(f"afterParagraph 超出范围：{p_idx}（文档共 {len(body_ps)} 段）")
        target_p = body_ps[p_idx]
        insert_idx = body_children.index(target_p) + 1
        inherited_style = _p_style_id(target_p)
        anchor_desc = f"第 {p_idx} 段之后"
    elif opts.get("beforeParagraph") is not None:
        p_idx = int(opts["beforeParagraph"])
        if not (0 <= p_idx < len(body_ps)):
            raise NoMatchError(f"beforeParagraph 超出范围：{p_idx}（文档共 {len(body_ps)} 段）")
        target_p = body_ps[p_idx]
        insert_idx = body_children.index(target_p)
        inherited_style = _p_style_id(target_p)
        anchor_desc = f"第 {p_idx} 段之前"
    elif opts.get("afterHeading") is not None:
        needle = str(opts["afterHeading"])
        matched_p = None
        matched_idx = -1
        for i, p in enumerate(body_ps):
            if _heading_level(_p_style_id(p), styles, p) is not None and needle in _p_text(p):
                matched_p = p
                matched_idx = i
                break
        if matched_p is None:
            raise NoMatchError(f"未找到匹配的标题：{needle!r}，未生成输出文件")
        insert_idx = body_children.index(matched_p) + 1
        anchor_desc = f"标题「{_p_text(matched_p)}」（第 {matched_idx} 段）之后"
    elif opts.get("afterText") is not None:
        needle = str(opts["afterText"])
        matched_p = None
        matched_idx = -1
        for i, p in enumerate(body_ps):
            if needle in _p_text(p):
                matched_p = p
                matched_idx = i
                break
        if matched_p is None:
            raise NoMatchError(f"未找到包含文本 {needle!r} 的段落，未生成输出文件")
        insert_idx = body_children.index(matched_p) + 1
        inherited_style = _p_style_id(matched_p)
        anchor_desc = f"段落「{_p_text(matched_p)[:30]}」（第 {matched_idx} 段）之后"
    elif opts.get("position") == "start":
        insert_idx = 0
        anchor_desc = "文档开头"

    overrides: dict[str, bytes] = {}
    added: dict[str, bytes] = {}
    numbering_state: dict[str, Any] = {"root": None, "ns": None, "dirty": False}

    def alloc_num_id(ordered: bool) -> str:
        if numbering_state["root"] is None:
            nroot, nns = _ensure_numbering(by_name, overrides, added)
            numbering_state["root"] = nroot
            numbering_state["ns"] = nns
        numbering_state["dirty"] = True
        return _allocate_list_num_id(numbering_state["root"], ordered=ordered)

    new_elements, changes, counts = _build_content_elements(
        opts,
        styles,
        alloc_num_id,
        default_para_style=inherited_style,
        template_sect_pr=trailing_sect_pr,
    )
    if not new_elements:
        raise WordDocumentError("insert 操作缺少待插入的内容（sections / paragraphs / numbered / bullets / table）", code="INVALID_OPTIONS")

    for offset, elem in enumerate(new_elements):
        body.insert(insert_idx + offset, elem)

    verified = False
    if not dry_run and output_path is not None:
        overrides["word/document.xml"] = _serialize_xml(doc_root, doc_ns)
        if numbering_state["dirty"]:
            num_bytes = _serialize_xml(numbering_state["root"], numbering_state["ns"])
            if "word/numbering.xml" in by_name:
                overrides["word/numbering.xml"] = num_bytes
            else:
                added["word/numbering.xml"] = num_bytes
        _write_docx_zip(output_path, entries, overrides, added)
        verified = _verify_insert_output(output_path, len(body_ps) + counts["insertedParagraphCount"], len(body.findall(W_TBL)), by_name, set(overrides) | set(added))

    action_verb = "预计在" if dry_run else "已在"
    summary = (
        f"{action_verb}{anchor_desc}插入 {counts['insertedParagraphCount']} 段"
        f"（含 {counts['insertedHeadingCount']} 个标题、{counts['insertedListItemCount']} 个列表项）、"
        f"{counts['insertedTableCount']} 个表格"
        + (f"、{counts['insertedSectionBreakCount']} 处分节符" if counts["insertedSectionBreakCount"] else "")
    )
    return {
        "summary": summary,
        "changes": changes,
        "warnings": warnings,
        "preview": {
            "anchor": anchor_desc,
            "impact": {**counts, "dryRun": dry_run},
            "verified": verified,
            "nonFidelityObjects": non_fidelity,
        },
    }


def _verify_insert_output(
    output_path: Path,
    expected_paragraphs: int,
    expected_tables: int,
    orig_by_name: dict[str, bytes],
    allowed_changed_parts: set[str],
) -> bool:
    _, out_by_name = _read_docx_zip(output_path)
    out_root, _ = _parse_xml_with_ns(out_by_name["word/document.xml"])
    body = out_root.find(W_BODY)
    if body is None:
        raise WordDocumentError("输出校验失败：word/document.xml 缺少 w:body", code="VERIFY_FAILED")
    actual_p = len(body.findall(W_P))
    actual_t = len(body.findall(W_TBL))
    if actual_p != expected_paragraphs or actual_t != expected_tables:
        raise WordDocumentError(
            f"输出校验失败：段落/表格数不符（期望 {expected_paragraphs} 段 {expected_tables} 表，实际 {actual_p} 段 {actual_t} 表）",
            code="VERIFY_FAILED",
        )
    for name, orig_bytes in orig_by_name.items():
        if name in allowed_changed_parts:
            continue
        if out_by_name.get(name) != orig_bytes:
            raise WordDocumentError(f"输出校验失败：未选部件 {name} 发生意外变更", code="VERIFY_FAILED")
    return True


# ---------------------------------------------------------------------------
# Operation 3: report (Weekly report generator from scratch or onto template)
# ---------------------------------------------------------------------------

def _default_styles_xml() -> bytes:
    styles = _el(w("styles"))
    doc_defaults = _sub(styles, w("docDefaults"))
    rpr_def = _sub(_sub(doc_defaults, w("rPrDefault")), W_RPR)
    _sub(
        rpr_def,
        w("rFonts"),
        {
            w("ascii"): "Calibri",
            w("hAnsi"): "Calibri",
            w("eastAsia"): "PingFang SC",
            w("cs"): "Calibri",
        },
    )
    _sub(rpr_def, w("sz"), {W_VAL: "22"})
    _sub(rpr_def, w("szCs"), {W_VAL: "22"})
    _sub(rpr_def, w("lang"), {w("val"): "en-US", w("eastAsia"): "zh-CN"})

    ppr_def = _sub(_sub(doc_defaults, w("pPrDefault")), W_PPR)
    _sub(ppr_def, w("spacing"), {w("after"): "120", w("line"): "276", w("lineRule"): "auto"})

    def add_pstyle(sid: str, name: str, *, default: bool = False, outline: int | None = None, size: int | None = None, bold: bool = False, color: str | None = None, before: int | None = None, after: int | None = None) -> None:
        attrs = {w("type"): "paragraph", w("styleId"): sid}
        if default:
            attrs[w("default")] = "1"
        st = _sub(styles, w("style"), attrs)
        _sub(st, w("name"), {W_VAL: name})
        if sid != "Normal":
            _sub(st, w("basedOn"), {W_VAL: "Normal"})
        ppr = _sub(st, W_PPR)
        if outline is not None:
            _sub(ppr, w("outlineLvl"), {W_VAL: str(outline)})
            _sub(ppr, w("keepNext"))
        if before is not None or after is not None:
            sp = {}
            if before is not None:
                sp[w("before")] = str(before)
            if after is not None:
                sp[w("after")] = str(after)
            _sub(ppr, w("spacing"), sp)
        if size or bold or color:
            rpr = _sub(st, W_RPR)
            if bold:
                _sub(rpr, W_B)
                _sub(rpr, w("bCs"))
            if color:
                _sub(rpr, w("color"), {W_VAL: color})
            if size:
                _sub(rpr, w("sz"), {W_VAL: str(size)})
                _sub(rpr, w("szCs"), {W_VAL: str(size)})

    add_pstyle("Normal", "Normal", default=True)
    add_pstyle("Title", "Title", size=40, bold=True, color="1F2A44", before=0, after=160)
    add_pstyle("Subtitle", "Subtitle", size=22, color="5A6475", before=0, after=200)
    add_pstyle("Heading1", "heading 1", outline=0, size=32, bold=True, color="1F3864", before=240, after=100)
    add_pstyle("Heading2", "heading 2", outline=1, size=26, bold=True, color="2F5496", before=200, after=80)
    add_pstyle("Heading3", "heading 3", outline=2, size=23, bold=True, color="2F5496", before=160, after=60)
    add_pstyle("ListParagraph", "List Paragraph", after=60)

    tbl_st = _sub(styles, w("style"), {w("type"): "table", w("styleId"): "TableGrid"})
    _sub(tbl_st, w("name"), {W_VAL: "Table Grid"})
    return _serialize_xml(styles, {"w": W_NS})


def _make_header_footer_xml(tag: str, text: str, include_page_numbers: bool = False) -> bytes:
    root = _el(w(tag))
    p = _sub(root, W_P)
    ppr = _sub(p, W_PPR)
    _sub(ppr, w("jc"), {W_VAL: "right" if tag == "ftr" else "left"})
    if text:
        p.append(_make_run(text, color="666666", size_hp=18))
    if include_page_numbers:
        if text:
            p.append(_make_run(" · 第 ", color="666666", size_hp=18))
        else:
            p.append(_make_run("第 ", color="666666", size_hp=18))
        fld = _sub(p, W_FLDSIMPLE, {w("instr"): "PAGE"})
        fld.append(_make_run("1", color="666666", size_hp=18))
        p.append(_make_run(" / ", color="666666", size_hp=18))
        fld_total = _sub(p, W_FLDSIMPLE, {w("instr"): "NUMPAGES"})
        fld_total.append(_make_run("1", color="666666", size_hp=18))
        p.append(_make_run(" 页", color="666666", size_hp=18))
    return _serialize_xml(root, {"w": W_NS})


def generate_report(output_path: Path | None, options: dict[str, Any], template_path: Path | None = None) -> dict[str, Any]:
    """Generate a structured weekly report .docx (from scratch or appended onto an input template)."""
    opts = options or {}
    dry_run = bool(opts.get("dryRun", False))

    if template_path is not None:
        # Build structured report sections and insert into a copy of the template.
        merged_opts = dict(opts)
        prefix_paras = []
        if opts.get("title"):
            prefix_paras.append({"heading": str(opts["title"]), "level": 1})
        meta_parts = [p for p in (opts.get("period"), opts.get("author"), opts.get("date")) if p]
        if meta_parts:
            if prefix_paras:
                prefix_paras[0]["paragraphs"] = [" | ".join(str(x) for x in meta_parts)]
            else:
                prefix_paras.append({"paragraphs": [" | ".join(str(x) for x in meta_parts)]})
        if opts.get("summary"):
            if prefix_paras:
                prefix_paras[0].setdefault("paragraphs", []).append(str(opts["summary"]))
            else:
                prefix_paras.append({"paragraphs": [str(opts["summary"])]})
        merged_opts["sections"] = [*prefix_paras, *(opts.get("sections") or [])]
        return insert_into_document(template_path, output_path, merged_opts)

    if not dry_run:
        _validate_write_output(output_path, [])

    title = str(opts.get("title") or "项目周报")
    subtitle = opts.get("subtitle")
    meta_bits = []
    if opts.get("period"):
        meta_bits.append(f"周期：{opts['period']}")
    if opts.get("author"):
        meta_bits.append(f"汇报人：{opts['author']}")
    if opts.get("date"):
        meta_bits.append(f"日期：{opts['date']}")
    summary_text = opts.get("summary")

    styles_bytes = _default_styles_xml()
    styles = _parse_styles(styles_bytes)

    doc_root = _el(w("document"))
    body = _sub(doc_root, W_BODY)

    changes: list[dict[str, Any]] = []
    counts = {
        "insertedParagraphCount": 0,
        "insertedHeadingCount": 0,
        "insertedListItemCount": 0,
        "insertedTableCount": 0,
        "insertedSectionBreakCount": 0,
    }

    body.append(_make_paragraph(title, style_id="Title"))
    counts["insertedParagraphCount"] += 1
    changes.append({"kind": "insert_title", "text": title})

    if subtitle:
        body.append(_make_paragraph(str(subtitle), style_id="Subtitle"))
        counts["insertedParagraphCount"] += 1
        changes.append({"kind": "insert_paragraph", "text": str(subtitle), "style": "Subtitle"})

    if meta_bits:
        meta_line = "  |  ".join(meta_bits)
        body.append(_make_paragraph(meta_line, style_id="Subtitle"))
        counts["insertedParagraphCount"] += 1
        changes.append({"kind": "insert_paragraph", "text": meta_line, "style": "Subtitle"})

    if summary_text:
        body.append(_make_paragraph(str(summary_text), style_id="Normal"))
        counts["insertedParagraphCount"] += 1
        changes.append({"kind": "insert_paragraph", "text": str(summary_text), "style": "Normal"})

    numbering_root = _el(w("numbering"))
    used_numbering = False

    def alloc_num_id(ordered: bool) -> str:
        nonlocal used_numbering
        used_numbering = True
        return _allocate_list_num_id(numbering_root, ordered=ordered)

    content_elements, content_changes, content_counts = _build_content_elements(opts, styles, alloc_num_id)
    for elem in content_elements:
        body.append(elem)
    changes.extend(content_changes)
    for k, v in content_counts.items():
        counts[k] += v

    # Optional header / footer
    header_text = opts.get("headerText")
    footer_text = opts.get("footerText")
    page_numbers = bool(opts.get("pageNumbers", False))
    want_header = bool(header_text)
    want_footer = bool(footer_text) or page_numbers

    # Build relationships and content types
    doc_rels_root = _el(qn(REL_NS, "Relationships"))
    rid_counter = 1

    def add_doc_rel(rel_type: str, target: str) -> str:
        nonlocal rid_counter
        rid = f"rId{rid_counter}"
        rid_counter += 1
        _sub(doc_rels_root, qn(REL_NS, "Relationship"), {"Id": rid, "Type": rel_type, "Target": target})
        return rid

    add_doc_rel(REL_TYPE_STYLES, "styles.xml")
    if used_numbering:
        add_doc_rel(REL_TYPE_NUMBERING, "numbering.xml")
    header_rid = add_doc_rel(REL_TYPE_HEADER, "header1.xml") if want_header else None
    footer_rid = add_doc_rel(REL_TYPE_FOOTER, "footer1.xml") if want_footer else None

    sect_pr = _sub(body, W_SECTPR)
    if header_rid:
        _sub(sect_pr, w("headerReference"), {w("type"): "default", R_ID: header_rid})
    if footer_rid:
        _sub(sect_pr, w("footerReference"), {w("type"): "default", R_ID: footer_rid})
    _sub(sect_pr, w("pgSz"), {w("w"): "11906", w("h"): "16838"})
    _sub(
        sect_pr,
        w("pgMar"),
        {
            w("top"): "1440",
            w("right"): "1440",
            w("bottom"): "1440",
            w("left"): "1440",
            w("header"): "708",
            w("footer"): "708",
            w("gutter"): "0",
        },
    )

    verified = False
    if not dry_run and output_path is not None:
        ct_root = _el(qn(CT_NS, "Types"))
        _sub(ct_root, qn(CT_NS, "Default"), {"Extension": "rels", "ContentType": "application/vnd.openxmlformats-package.relationships+xml"})
        _sub(ct_root, qn(CT_NS, "Default"), {"Extension": "xml", "ContentType": "application/xml"})
        _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/document.xml", "ContentType": CT_DOCUMENT})
        _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/styles.xml", "ContentType": CT_STYLES})
        _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/docProps/core.xml", "ContentType": CT_CORE})
        _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/docProps/app.xml", "ContentType": CT_APP})
        if used_numbering:
            _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/numbering.xml", "ContentType": CT_NUMBERING})
        if want_header:
            _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/header1.xml", "ContentType": CT_HEADER})
        if want_footer:
            _sub(ct_root, qn(CT_NS, "Override"), {"PartName": "/word/footer1.xml", "ContentType": CT_FOOTER})

        pkg_rels = _el(qn(REL_NS, "Relationships"))
        _sub(pkg_rels, qn(REL_NS, "Relationship"), {"Id": "rId1", "Type": REL_TYPE_DOCUMENT, "Target": "word/document.xml"})
        _sub(pkg_rels, qn(REL_NS, "Relationship"), {"Id": "rId2", "Type": REL_TYPE_CORE, "Target": "docProps/core.xml"})
        _sub(pkg_rels, qn(REL_NS, "Relationship"), {"Id": "rId3", "Type": REL_TYPE_APP, "Target": "docProps/app.xml"})

        now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        core = _el(qn(CP_NS, "coreProperties"))
        _sub(core, qn(DC_NS, "title"), text=title)
        if opts.get("author"):
            _sub(core, qn(DC_NS, "creator"), text=str(opts["author"]))
        _sub(core, qn(DCTERMS_NS, "created"), {qn(XSI_NS, "type"): "dcterms:W3CDTF"}, now_iso)
        _sub(core, qn(DCTERMS_NS, "modified"), {qn(XSI_NS, "type"): "dcterms:W3CDTF"}, now_iso)

        app = _el(qn(EP_NS, "Properties"))
        _sub(app, qn(EP_NS, "Application"), text="Open Skydive Word Tool")

        parts: dict[str, bytes] = {
            "[Content_Types].xml": _serialize_xml(ct_root, default_ns=CT_NS),
            "_rels/.rels": _serialize_xml(pkg_rels, default_ns=REL_NS),
            "docProps/core.xml": _serialize_xml(core, {"cp": CP_NS, "dc": DC_NS, "dcterms": DCTERMS_NS, "xsi": XSI_NS}),
            "docProps/app.xml": _serialize_xml(app, default_ns=EP_NS),
            "word/document.xml": _serialize_xml(doc_root, {"w": W_NS, "r": R_NS}),
            "word/styles.xml": styles_bytes,
            "word/_rels/document.xml.rels": _serialize_xml(doc_rels_root, default_ns=REL_NS),
        }
        if used_numbering:
            parts["word/numbering.xml"] = _serialize_xml(numbering_root, {"w": W_NS})
        if want_header:
            parts["word/header1.xml"] = _make_header_footer_xml("hdr", str(header_text), False)
        if want_footer:
            parts["word/footer1.xml"] = _make_header_footer_xml("ftr", str(footer_text or ""), page_numbers)

        _write_docx_zip(output_path, [], {}, parts)
        reopened = inspect_document(output_path)
        if reopened["preview"]["stats"]["paragraphs"] != counts["insertedParagraphCount"]:
            raise WordDocumentError("周报输出校验失败：重开段落数量不符", code="VERIFY_FAILED")
        if reopened["preview"]["stats"]["tables"] != counts["insertedTableCount"]:
            raise WordDocumentError("周报输出校验失败：重开表格数量不符", code="VERIFY_FAILED")
        verified = True

    verb = "预计生成" if dry_run else "已生成"
    summary = (
        f"{verb}周报「{title}」：{counts['insertedParagraphCount']} 段"
        f"（含 {counts['insertedHeadingCount']} 个分节标题、{counts['insertedListItemCount']} 个列表项）、"
        f"{counts['insertedTableCount']} 个表格"
    )
    return {
        "summary": summary,
        "changes": changes,
        "warnings": [],
        "preview": {
            "title": title,
            "impact": {**counts, "dryRun": dry_run},
            "verified": verified,
        },
    }


# ---------------------------------------------------------------------------
# Contract entry point & CLI
# ---------------------------------------------------------------------------

def _normalize_inputs(inputs: Any) -> list[Path]:
    if inputs is None:
        return []
    if isinstance(inputs, (str, Path)):
        raise WordDocumentError("inputs 必须是 pathlib.Path 列表，不能是单个路径字符串", code="INVALID_OPTIONS")
    return [Path(p) for p in inputs]


def _validate_write_output(output: Path | None, inputs: Sequence[Path]) -> None:
    if output is None:
        raise WordDocumentError("写入操作必须提供临时目录中的 output 路径（或设置 dryRun=true）", code="INVALID_OUTPUT")
    if output.exists():
        raise WordDocumentError(f"输出路径已存在，禁止覆写：{output}", code="OUTPUT_EXISTS")
    out_resolved = output.resolve()
    for inp in inputs:
        if inp.resolve() == out_resolved:
            raise WordDocumentError(f"禁止覆写原件：{inp}", code="OVERWRITE_INPUT")


def run(operation: str, inputs: Sequence[Path | str], output: Path | str | None, options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Unified document tool contract entry point."""
    in_paths = _normalize_inputs(inputs)
    out_path = Path(output) if output is not None else None
    opts = dict(options) if options is not None else {}

    if operation == "inspect":
        if len(in_paths) != 1:
            raise WordDocumentError("inspect 操作需要恰好 1 个输入 .docx 文件", code="INVALID_INPUTS")
        if out_path is not None:
            raise WordDocumentError("只读操作 inspect 的 output 必须为 None", code="INVALID_OUTPUT")
        return inspect_document(in_paths[0], opts)

    if operation == "replace":
        if len(in_paths) != 1:
            raise WordDocumentError("replace 操作需要恰好 1 个输入 .docx 文件", code="INVALID_INPUTS")
        return replace_in_document(in_paths[0], out_path, opts)

    if operation == "insert":
        if len(in_paths) != 1:
            raise WordDocumentError("insert 操作需要恰好 1 个输入 .docx 文件", code="INVALID_INPUTS")
        return insert_into_document(in_paths[0], out_path, opts)

    if operation == "report":
        if len(in_paths) > 1:
            raise WordDocumentError("report 操作最多接受 1 个模板 .docx 文件（0 个表示新建）", code="INVALID_INPUTS")
        return generate_report(out_path, opts, template_path=in_paths[0] if in_paths else None)

    raise WordDocumentError(
        f"不支持的操作：{operation!r}（支持：inspect, replace, insert, report）",
        code="UNSUPPORTED_OPERATION",
    )


def _cli(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Open Skydive Word (.docx) document tool")
    parser.add_argument("--operation", choices=("inspect", "replace", "insert", "report"))
    parser.add_argument("--input", action="append", default=[], dest="inputs")
    parser.add_argument("--output", default=None)
    parser.add_argument("--options-json", default=None)
    parser.add_argument("--stdin-json", action="store_true", help="Read {operation, inputs, output, options} JSON from stdin")
    args = parser.parse_args(argv)

    try:
        if args.stdin_json:
            payload = json.load(sys.stdin)
            op = payload.get("operation")
            inputs = payload.get("inputs", [])
            output = payload.get("output")
            options = payload.get("options", {})
        else:
            if not args.operation:
                raise WordDocumentError("请提供 --operation 或 --stdin-json", code="INVALID_OPTIONS")
            op = args.operation
            inputs = args.inputs
            output = args.output
            options = json.loads(args.options_json) if args.options_json else {}
        result = run(op, inputs, output, options)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0
    except WordDocumentError as exc:
        err = {"error": str(exc), "code": exc.code, "details": exc.details}
        sys.stderr.write(json.dumps(err, ensure_ascii=False) + "\n")
        return 2 if isinstance(exc, NoMatchError) else 1
    except Exception as exc:
        err = {"error": str(exc), "code": "INTERNAL_ERROR"}
        sys.stderr.write(json.dumps(err, ensure_ascii=False) + "\n")
        return 1


if __name__ == "__main__":
    # The CLI exchanges UTF-8 JSON even when Windows pipes default to a legacy code page.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    raise SystemExit(_cli())
