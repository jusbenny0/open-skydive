#!/usr/bin/env python3
"""Direct PowerPoint (.pptx) inspection, template filling, creation, and reordering.

Implements the Open Skydive local document module contract:
    def run(operation, inputs, output, options) -> dict

Inputs are strictly read-only. Write operations always save to a new temporary
output path, reopen the saved file from disk to verify titles, slide order,
theme preservation, image aspect ratios, text bounds, overlaps, and media
relationships, and run LibreOffice + pdftoppm rendering checks when available.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from lxml import etree
from PIL import Image, ImageOps
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE_TYPE, PP_PLACEHOLDER
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.oxml.ns import qn
from pptx.util import Emu, Inches, Pt

ALLOWED_OPERATIONS = ('inspect', 'fill', 'create', 'reorder')
PPTX_EXTENSIONS = frozenset({'.pptx', '.pptm'})
IMAGE_EXTENSIONS = frozenset({'.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'})
NATIVE_PPTX_IMAGE_EXTS = frozenset({'.png', '.jpg', '.jpeg', '.bmp', '.gif', '.tif', '.tiff'})
PLACEHOLDER_RE = re.compile(r'\{\{\s*([^{}]+?)\s*\}\}')

EMU_PER_PT = 12700
EMU_PER_INCH = 914400
A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
NS = {'a': A_NS, 'r': R_NS}

DEFAULT_THEME_PALETTE = {
    'dk1': '142C2C',
    'lt1': 'F8FBF8',
    'dk2': '123D32',
    'lt2': 'E8F1EB',
    'accent1': '123D32',
    'accent2': 'B9ED91',
    'accent3': '355449',
    'accent4': '425A53',
    'accent5': '52796F',
    'accent6': '84A98C',
}


def _emu_to_pt(value: int | float | None) -> float:
    return round(float(value or 0) / EMU_PER_PT, 2)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as fh:
        for chunk in iter(lambda: fh.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def _normalize_inputs(inputs: Any) -> tuple[list[Path], list[Path], list[Path]]:
    if inputs is None:
        raw_list: list[Any] = []
    elif isinstance(inputs, (str, Path)):
        raw_list = [inputs]
    elif isinstance(inputs, (list, tuple)):
        raw_list = list(inputs)
    else:
        raise ValueError('inputs 必须是路径列表')

    all_paths: list[Path] = []
    pptx_paths: list[Path] = []
    image_paths: list[Path] = []
    for item in raw_list:
        p = Path(item)
        if not p.is_file():
            raise FileNotFoundError(f'输入文件不存在: {p.name}')
        ext = p.suffix.lower()
        all_paths.append(p)
        if ext in PPTX_EXTENSIONS:
            pptx_paths.append(p)
        elif ext in IMAGE_EXTENSIONS:
            image_paths.append(p)
    return all_paths, pptx_paths, image_paths


def _validate_write_output(output: Any, input_paths: list[Path]) -> Path:
    if output is None or (isinstance(output, str) and not output.strip()):
        raise ValueError('写入操作必须提供输出路径 output')
    out_path = Path(output)
    if out_path.suffix.lower() != '.pptx':
        raise ValueError(f'输出文件必须使用 .pptx 扩展名: {out_path.name}')
    if out_path.exists():
        raise FileExistsError(f'输出文件已存在，拒绝覆盖: {out_path.name}')
    resolved_parent = out_path.parent.resolve()
    if not resolved_parent.is_dir():
        raise FileNotFoundError(f'输出目录不存在: {out_path.parent}')
    candidate = resolved_parent / out_path.name
    for inp in input_paths:
        if inp.resolve() == candidate:
            raise ValueError('输出路径不得与只读输入路径相同')
    return out_path


def _inspect_ooxml_package(path: Path) -> tuple[dict[str, Any], dict[str, Any], list[str]]:
    """Check OOXML zip integrity, macros, external links, embeddings, and media rels."""
    warnings: list[str] = []
    has_macros = path.suffix.lower() == '.pptm'
    external_links: list[str] = []
    embedded_objects: list[str] = []
    broken_media: list[dict[str, str]] = []
    media_count = 0

    if not zipfile.is_zipfile(path):
        raise ValueError(f'无效的 PPTX 压缩包: {path.name}')

    with zipfile.ZipFile(path, 'r') as zf:
        names = set(zf.namelist())
        for name in names:
            norm = name.replace('\\', '/')
            if norm.startswith('/') or '..' in norm.split('/'):
                raise ValueError(f'检测到不安全的压缩包路径: {name}')
            low = norm.lower()
            if low.endswith('vbaproject.bin') or '/vbaproject' in low:
                has_macros = True
            if '/embeddings/' in low or low.startswith('ppt/embeddings/'):
                embedded_objects.append(norm)

        for name in sorted(names):
            if not name.endswith('.rels'):
                continue
            try:
                rel_root = etree.fromstring(zf.read(name))
            except Exception as exc:
                broken_media.append({'rels': name, 'error': str(exc)})
                continue

            # Determine base directory of the part owning this .rels file.
            # e.g. ppt/slides/_rels/slide1.xml.rels -> ppt/slides/
            parts = name.split('/')
            if len(parts) >= 2 and parts[-2] == '_rels':
                base_dir = '/'.join(parts[:-2])
            else:
                base_dir = ''

            for rel in rel_root:
                rel_type = rel.get('Type', '')
                target = rel.get('Target', '')
                target_mode = rel.get('TargetMode', '')
                if target_mode.lower() == 'external':
                    external_links.append(target)
                    continue
                if rel_type.endswith('/image') or '/image' in rel_type:
                    media_count += 1
                    resolved = _resolve_zip_target(base_dir, target)
                    if resolved not in names:
                        broken_media.append({'rels': name, 'target': target, 'resolved': resolved})
                    elif zf.getinfo(resolved).file_size == 0:
                        broken_media.append({'rels': name, 'target': target, 'error': 'empty media part'})

    if has_macros:
        warnings.append(f'{path.name} 包含宏（VBA），仅允许只读检查，不得静默修改或执行')
    if external_links:
        warnings.append(f'{path.name} 包含 {len(external_links)} 个外部链接，已保持原样不自动访问')
    if embedded_objects:
        warnings.append(f'{path.name} 包含 {len(embedded_objects)} 个嵌入对象，已保持原样不触发执行')
    if broken_media:
        warnings.append(f'{path.name} 存在 {len(broken_media)} 处媒体关系异常')

    safety = {
        'hasMacros': has_macros,
        'externalLinks': external_links[:20],
        'embeddedObjects': embedded_objects[:20],
    }
    media_relations = {
        'count': media_count,
        'broken': broken_media,
        'valid': len(broken_media) == 0,
    }
    return safety, media_relations, warnings


def _resolve_zip_target(base_dir: str, target: str) -> str:
    if target.startswith('/'):
        return target.lstrip('/')
    combined = f'{base_dir}/{target}' if base_dir else target
    stack: list[str] = []
    for seg in combined.split('/'):
        if not seg or seg == '.':
            continue
        if seg == '..':
            if stack:
                stack.pop()
        else:
            stack.append(seg)
    return '/'.join(stack)


def _extract_theme(prs: Presentation) -> dict[str, Any]:
    info: dict[str, Any] = {
        'name': None,
        'colorSchemeName': None,
        'colors': {},
        'majorFont': None,
        'minorFont': None,
    }
    try:
        theme_part = prs.slide_master.part.part_related_by(RT.THEME)
        root = etree.fromstring(theme_part.blob)
    except Exception:
        return info

    info['name'] = root.get('name')
    clr_scheme = root.find('.//a:clrScheme', NS)
    if clr_scheme is not None:
        info['colorSchemeName'] = clr_scheme.get('name')
        colors: dict[str, str] = {}
        for slot in ('dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'):
            node = clr_scheme.find(f'a:{slot}', NS)
            if node is None:
                continue
            srgb = node.find('a:srgbClr', NS)
            sysc = node.find('a:sysClr', NS)
            if srgb is not None and srgb.get('val'):
                colors[slot] = srgb.get('val')
            elif sysc is not None:
                colors[slot] = sysc.get('lastClr') or sysc.get('val') or ''
        info['colors'] = colors

    maj = root.find('.//a:fontScheme/a:majorFont/a:latin', NS)
    minf = root.find('.//a:fontScheme/a:minorFont/a:latin', NS)
    if maj is not None:
        info['majorFont'] = maj.get('typeface')
    if minf is not None:
        info['minorFont'] = minf.get('typeface')
    return info


def _apply_default_theme(prs: Presentation) -> None:
    """Apply clean 16:9 widescreen dimensions and Express Quotes palette to blank decks."""
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    try:
        theme_part = prs.slide_master.part.part_related_by(RT.THEME)
        root = etree.fromstring(theme_part.blob)
        root.set('name', 'Open Skydive Clean Theme')
        clr_scheme = root.find('.//a:clrScheme', NS)
        if clr_scheme is not None:
            clr_scheme.set('name', 'Open Skydive Clean')
            for slot, hexval in DEFAULT_THEME_PALETTE.items():
                el = clr_scheme.find(f'a:{slot}', NS)
                if el is not None:
                    for child in list(el):
                        el.remove(child)
                    srgb = etree.SubElement(el, f'{{{A_NS}}}srgbClr')
                    srgb.set('val', hexval)
        for tag in ('majorFont', 'minorFont'):
            latin = root.find(f'.//a:fontScheme/a:{tag}/a:latin', NS)
            if latin is not None:
                latin.set('typeface', 'Arial')
        theme_part._blob = etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)
    except Exception:
        pass


def _slide_title(slide) -> str:
    title_shape = getattr(slide.shapes, 'title', None)
    if title_shape is not None and title_shape.has_text_frame:
        text = title_shape.text_frame.text.strip()
        if text:
            return text
    for shape in slide.shapes:
        if shape.is_placeholder and shape.has_text_frame:
            ptype = shape.placeholder_format.type
            if ptype in (PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE, PP_PLACEHOLDER.VERTICAL_TITLE):
                text = shape.text_frame.text.strip()
                if text:
                    return text
    # Fallback to topmost non-empty text frame
    candidates = [
        (shape.top or 0, shape.text_frame.text.strip())
        for shape in slide.shapes
        if shape.has_text_frame and shape.text_frame.text.strip()
    ]
    if candidates:
        candidates.sort(key=lambda item: item[0])
        return candidates[0][1].splitlines()[0].strip()
    return ''


def _shape_bounds_pt(shape) -> dict[str, float]:
    left = _emu_to_pt(shape.left)
    top = _emu_to_pt(shape.top)
    width = _emu_to_pt(shape.width)
    height = _emu_to_pt(shape.height)
    return {
        'left': left,
        'top': top,
        'width': width,
        'height': height,
        'right': round(left + width, 2),
        'bottom': round(top + height, 2),
    }


def _estimate_text_overflow(shape) -> dict[str, Any]:
    """Estimate whether text exceeds the shape's text frame height."""
    tf = shape.text_frame
    width_pt = max(_emu_to_pt(shape.width) - _emu_to_pt(tf.margin_left) - _emu_to_pt(tf.margin_right), 12.0)
    height_pt = max(_emu_to_pt(shape.height) - _emu_to_pt(tf.margin_top) - _emu_to_pt(tf.margin_bottom), 12.0)

    is_title = bool(
        shape.is_placeholder
        and shape.placeholder_format.type
        in (PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE, PP_PLACEHOLDER.VERTICAL_TITLE)
    )
    default_font_pt = 32.0 if is_title else 18.0
    total_height_pt = 0.0
    for para in tf.paragraphs:
        text = para.text or ''
        run_sizes = [r.font.size.pt for r in para.runs if r.font.size is not None]
        font_pt = max(run_sizes) if run_sizes else (para.font.size.pt if para.font.size else default_font_pt)
        line_h = font_pt * 1.25
        if not text.strip():
            total_height_pt += line_h * 0.5
            continue
        for raw_line in text.split('\n'):
            # CJK characters roughly take 1.0em, Latin characters ~0.55em
            em_units = sum(1.0 if ord(ch) > 0x2E7F else 0.56 for ch in raw_line)
            est_line_w = em_units * font_pt
            wrapped = max(1, math.ceil(est_line_w / width_pt))
            total_height_pt += wrapped * line_h
        if para.space_after:
            total_height_pt += para.space_after.pt
        if para.space_before:
            total_height_pt += para.space_before.pt

    overflow = total_height_pt > height_pt * 1.15
    return {
        'estimatedHeightPt': round(total_height_pt, 1),
        'availableHeightPt': round(height_pt, 1),
        'overflow': overflow,
    }


def _inspect_picture_shape(shape, page: int, source_index: int | None = None, source_name: str | None = None) -> dict[str, Any]:
    bounds = _shape_bounds_pt(shape)
    placed_w = bounds['width']
    placed_h = bounds['height']
    placed_aspect = round(placed_w / placed_h, 4) if placed_h > 0 else 0.0

    natural_size: list[int] | None = None
    natural_aspect: float | None = None
    aspect_delta: float | None = None
    aspect_preserved = False
    content_type = None
    target = None
    error = None

    try:
        img_part = shape.image
        content_type = img_part.content_type
        target = str(getattr(img_part, 'filename', '') or '')
        with Image.open(io.BytesIO(img_part.blob)) as im:
            im = ImageOps.exif_transpose(im)
            nw, nh = im.size
        natural_size = [nw, nh]
        natural_aspect = round(nw / nh, 4) if nh > 0 else 0.0
        if natural_aspect > 0 and placed_aspect > 0:
            aspect_delta = round(abs(placed_aspect - natural_aspect) / natural_aspect, 4)
            aspect_preserved = aspect_delta <= 0.015
    except Exception as exc:
        error = str(exc)

    item: dict[str, Any] = {
        'page': page,
        'shapeId': shape.shape_id,
        'shapeName': shape.name,
        'contentType': content_type,
        'naturalSize': natural_size,
        'placedSizePt': [placed_w, placed_h],
        'naturalAspect': natural_aspect,
        'placedAspect': placed_aspect,
        'aspectDelta': aspect_delta,
        'aspectRatioPreserved': aspect_preserved,
        'boundsPt': bounds,
    }
    if target:
        item['target'] = target
    if source_index is not None:
        item['sourceIndex'] = source_index
    if source_name is not None:
        item['sourceName'] = source_name
    if error:
        item['error'] = error
    return item


def _check_slide_layout(slide, page: int, slide_w_pt: float, slide_h_pt: float) -> dict[str, Any]:
    """Check out-of-bounds shapes, estimated text overflow, and pairwise overlaps."""
    issues: list[dict[str, Any]] = []
    content_boxes: list[tuple[Any, dict[str, float]]] = []
    slide_area = max(slide_w_pt * slide_h_pt, 1.0)
    tol = 2.0

    for shape in slide.shapes:
        bounds = _shape_bounds_pt(shape)
        has_content = (
            (shape.has_text_frame and bool(shape.text_frame.text.strip()))
            or shape.shape_type == MSO_SHAPE_TYPE.PICTURE
            or shape.has_table
        )
        if not has_content:
            continue

        # Out-of-bounds check
        if (
            bounds['left'] < -tol
            or bounds['top'] < -tol
            or bounds['right'] > slide_w_pt + tol
            or bounds['bottom'] > slide_h_pt + tol
        ):
            issues.append({
                'kind': 'out_of_bounds',
                'page': page,
                'shapeName': shape.name,
                'boundsPt': bounds,
                'slideSizePt': {'width': slide_w_pt, 'height': slide_h_pt},
            })

        # Text overflow check
        if shape.has_text_frame and shape.text_frame.text.strip():
            ov = _estimate_text_overflow(shape)
            if ov['overflow']:
                issues.append({
                    'kind': 'text_overflow',
                    'page': page,
                    'shapeName': shape.name,
                    'estimatedHeightPt': ov['estimatedHeightPt'],
                    'availableHeightPt': ov['availableHeightPt'],
                })

        # Ignore full-bleed background shapes (>= 90% of slide area) for overlap detection
        shape_area = max(bounds['width'] * bounds['height'], 0.0)
        if shape_area / slide_area < 0.90:
            content_boxes.append((shape, bounds))

    # Pairwise overlap check
    for i in range(len(content_boxes)):
        s1, b1 = content_boxes[i]
        a1 = max(b1['width'] * b1['height'], 1.0)
        for j in range(i + 1, len(content_boxes)):
            s2, b2 = content_boxes[j]
            ix = min(b1['right'], b2['right']) - max(b1['left'], b2['left'])
            iy = min(b1['bottom'], b2['bottom']) - max(b1['top'], b2['top'])
            if ix > 2.0 and iy > 2.0:
                inter_area = ix * iy
                smaller_area = min(a1, max(b2['width'] * b2['height'], 1.0))
                if inter_area > 16.0 and (inter_area / smaller_area) > 0.02:
                    issues.append({
                        'kind': 'overlap',
                        'page': page,
                        'shapes': [s1.name, s2.name],
                        'overlapAreaPt2': round(inter_area, 1),
                    })

    return {
        'overflowCount': sum(1 for x in issues if x['kind'] == 'text_overflow'),
        'overlapCount': sum(1 for x in issues if x['kind'] == 'overlap'),
        'outOfBoundsCount': sum(1 for x in issues if x['kind'] == 'out_of_bounds'),
        'issues': issues,
    }


def _detect_renderer() -> dict[str, Any]:
    if str(os.environ.get('SKYDIVE_SLIDES_DISABLE_RENDER', '')).strip().lower() in ('1', 'true', 'yes'):
        return {'available': False, 'soffice': None, 'pdftoppm': None, 'reason': 'disabled-by-env'}
    soffice = shutil.which('soffice') or shutil.which('libreoffice')
    pdftoppm = shutil.which('pdftoppm')
    if soffice and pdftoppm:
        return {'available': True, 'soffice': soffice, 'pdftoppm': pdftoppm, 'reason': 'ready'}
    missing = [name for name, path in (('soffice/libreoffice', soffice), ('pdftoppm', pdftoppm)) if not path]
    return {
        'available': False,
        'soffice': soffice,
        'pdftoppm': pdftoppm,
        'reason': f'missing-renderer: {", ".join(missing)}',
    }


def _run_render_check(pptx_path: Path, expected_pages: int, slide_aspect: float) -> tuple[dict[str, Any], list[str]]:
    """Render PPTX to PNG via LibreOffice + pdftoppm and verify visually with Pillow."""
    env = _detect_renderer()
    warnings: list[str] = []
    if not env['available']:
        return (
            {
                'mode': 'structural',
                'rendererAvailable': False,
                'renderer': None,
                'reason': env['reason'],
                'renderedPages': 0,
                'renderChecks': [],
            },
            warnings,
        )

    tmp_dir = Path(tempfile.mkdtemp(prefix='skydive-slides-render-'))
    try:
        profile_dir = tmp_dir / 'lo_profile'
        profile_dir.mkdir(parents=True, exist_ok=True)
        cmd = [
            env['soffice'],
            '--headless',
            '--norestore',
            '--nolockcheck',
            f'-env:UserInstallation={profile_dir.resolve().as_uri()}',
            '--convert-to',
            'pdf',
            '--outdir',
            str(tmp_dir),
            str(pptx_path),
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
        pdf_path = tmp_dir / f'{pptx_path.stem}.pdf'
        if res.returncode != 0 or not pdf_path.is_file():
            reason = f'soffice-failed (rc={res.returncode})'
            warnings.append(f'渲染核对降级为结构验证：{reason}')
            return (
                {
                    'mode': 'structural',
                    'rendererAvailable': True,
                    'renderer': 'libreoffice+pdftoppm',
                    'reason': reason,
                    'renderedPages': 0,
                    'renderChecks': [],
                },
                warnings,
            )

        prefix = tmp_dir / 'slide'
        r2 = subprocess.run(
            [env['pdftoppm'], '-png', '-r', '96', str(pdf_path), str(prefix)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        pngs = sorted(tmp_dir.glob('slide-*.png'))
        if r2.returncode != 0 or not pngs:
            reason = f'pdftoppm-failed (rc={r2.returncode})'
            warnings.append(f'渲染核对降级为结构验证：{reason}')
            return (
                {
                    'mode': 'structural',
                    'rendererAvailable': True,
                    'renderer': 'libreoffice+pdftoppm',
                    'reason': reason,
                    'renderedPages': 0,
                    'renderChecks': [],
                },
                warnings,
            )

        checks: list[dict[str, Any]] = []
        if len(pngs) != expected_pages:
            warnings.append(f'渲染页数（{len(pngs)}）与结构页数（{expected_pages}）不一致')

        for idx, png in enumerate(pngs, 1):
            with Image.open(png) as im:
                rgb = im.convert('RGB')
                w, h = rgb.size
                aspect = round(w / h, 4) if h else 0.0
                aspect_ok = abs(aspect - slide_aspect) / max(slide_aspect, 0.01) <= 0.03
                extrema = rgb.getextrema()
                non_blank = any(hi - lo > 4 for lo, hi in extrema)
                # Inspect 2px outer border against top-left background color for unexpected edge clipping
                bg = rgb.getpixel((0, 0))
                edge_pixels = 0
                edge_total = 0
                for x in range(0, w, 4):
                    for y in (0, h - 1):
                        edge_total += 1
                        px = rgb.getpixel((x, y))
                        if sum(abs(px[c] - bg[c]) for c in range(3)) > 90:
                            edge_pixels += 1
                for y in range(0, h, 4):
                    for x in (0, w - 1):
                        edge_total += 1
                        px = rgb.getpixel((x, y))
                        if sum(abs(px[c] - bg[c]) for c in range(3)) > 90:
                            edge_pixels += 1
                edge_ink_ratio = round(edge_pixels / max(edge_total, 1), 4)
                checks.append({
                    'page': idx,
                    'pixelSize': [w, h],
                    'aspect': aspect,
                    'aspectMatch': aspect_ok,
                    'nonBlank': non_blank,
                    'edgeInkRatio': edge_ink_ratio,
                })
                if not non_blank:
                    warnings.append(f'第 {idx} 页渲染结果为空白')
                if not aspect_ok:
                    warnings.append(f'第 {idx} 页渲染宽高比（{aspect}）与幻灯片设置（{round(slide_aspect, 4)}）不符')

        return (
            {
                'mode': 'rendered',
                'rendererAvailable': True,
                'renderer': 'libreoffice+pdftoppm',
                'reason': 'rendered-and-verified',
                'renderedPages': len(pngs),
                'renderChecks': checks,
            },
            warnings,
        )
    except Exception as exc:
        warnings.append(f'渲染核对异常，已降级为结构验证：{exc}')
        return (
            {
                'mode': 'structural',
                'rendererAvailable': True,
                'renderer': 'libreoffice+pdftoppm',
                'reason': f'render-error: {exc}',
                'renderedPages': 0,
                'renderChecks': [],
            },
            warnings,
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def verify_presentation(
    pptx_path: Path,
    *,
    render_check: bool | str = False,
    source_theme: dict[str, Any] | None = None,
    slide_filter: dict[str, Any] | None = None,
    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """Reopen PPTX from disk and return full structured preview + warnings."""
    safety, media_relations, warnings = _inspect_ooxml_package(pptx_path)
    prs = Presentation(str(pptx_path))

    slide_w_pt = _emu_to_pt(prs.slide_width)
    slide_h_pt = _emu_to_pt(prs.slide_height)
    slide_aspect = slide_w_pt / slide_h_pt if slide_h_pt > 0 else 16.0 / 9.0
    theme = _extract_theme(prs)
    if source_theme is not None:
        theme['preserved'] = (
            theme.get('name') == source_theme.get('name')
            and theme.get('colors') == source_theme.get('colors')
            and theme.get('majorFont') == source_theme.get('majorFont')
            and theme.get('minorFont') == source_theme.get('minorFont')
        )
        if not theme['preserved']:
            warnings.append('模板主题与原文件不一致')

    all_slides_info: list[dict[str, Any]] = []
    all_titles: list[str] = []
    all_images: list[dict[str, Any]] = []
    all_issues: list[dict[str, Any]] = []

    for page, slide in enumerate(prs.slides, 1):
        title = _slide_title(slide)
        all_titles.append(title)
        texts: list[dict[str, Any]] = []
        placeholders_found: list[str] = []
        slide_images: list[dict[str, Any]] = []
        tables: list[dict[str, Any]] = []

        for shape in slide.shapes:
            bounds = _shape_bounds_pt(shape)
            if shape.has_text_frame:
                raw_text = shape.text_frame.text
                tokens = PLACEHOLDER_RE.findall(raw_text)
                placeholders_found.extend(tokens)
                sizes = sorted(
                    {
                        round(r.font.size.pt, 1) if r.font.size is not None else 'inherited'
                        for p in shape.text_frame.paragraphs
                        for r in p.runs
                        if r.text
                    },
                    key=lambda v: (isinstance(v, str), v),
                )
                ov = _estimate_text_overflow(shape) if raw_text.strip() else {'overflow': False}
                texts.append({
                    'shapeId': shape.shape_id,
                    'name': shape.name,
                    'isPlaceholder': bool(shape.is_placeholder),
                    'placeholderType': str(shape.placeholder_format.type) if shape.is_placeholder else None,
                    'text': raw_text,
                    'fontSizesPt': sizes or ['inherited'],
                    'boundsPt': bounds,
                    'overflowEstimated': bool(ov['overflow']),
                })
            if shape.shape_type == MSO_SHAPE_TYPE.PICTURE:
                extra = (image_meta_by_shape or {}).get((page, shape.shape_id), {})
                pic_info = _inspect_picture_shape(
                    shape,
                    page,
                    source_index=extra.get('sourceIndex'),
                    source_name=extra.get('sourceName'),
                )
                slide_images.append(pic_info)
                all_images.append(pic_info)
                if not pic_info['aspectRatioPreserved']:
                    warnings.append(
                        f'第 {page} 页图片 {shape.name} 宽高比偏差过大（原 {pic_info["naturalAspect"]}，现 {pic_info["placedAspect"]}）'
                    )
            if shape.has_table:
                tbl = shape.table
                rows_preview = []
                for row in tbl.rows:
                    row_vals = [cell.text.strip() for cell in row.cells]
                    for val in row_vals:
                        placeholders_found.extend(PLACEHOLDER_RE.findall(val))
                    rows_preview.append(row_vals)
                tables.append({
                    'shapeId': shape.shape_id,
                    'name': shape.name,
                    'rows': len(tbl.rows),
                    'cols': len(tbl.columns),
                    'boundsPt': bounds,
                    'data': rows_preview,
                })

        notes_text = ''
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
            notes_text = slide.notes_slide.notes_text_frame.text.strip()
            placeholders_found.extend(PLACEHOLDER_RE.findall(notes_text))

        layout_check = _check_slide_layout(slide, page, slide_w_pt, slide_h_pt)
        all_issues.extend(layout_check['issues'])

        all_slides_info.append({
            'page': page,
            'index': page - 1,
            'slideId': slide.slide_id,
            'layout': slide.slide_layout.name,
            'title': title,
            'texts': texts,
            'placeholders': list(dict.fromkeys(placeholders_found)),
            'images': slide_images,
            'tables': tables,
            'notes': notes_text,
            'layoutChecks': layout_check,
        })

    # Optional filtering for inspect by page number or title
    filtered_slides = all_slides_info
    if slide_filter:
        filtered_slides = _filter_slide_infos(all_slides_info, slide_filter)

    overflow_count = sum(1 for x in all_issues if x['kind'] == 'text_overflow')
    overlap_count = sum(1 for x in all_issues if x['kind'] == 'overlap')
    oob_count = sum(1 for x in all_issues if x['kind'] == 'out_of_bounds')
    if overflow_count:
        warnings.append(f'检测到 {overflow_count} 处文本框可能溢出')
    if overlap_count:
        warnings.append(f'检测到 {overlap_count} 处元素重叠')
    if oob_count:
        warnings.append(f'检测到 {oob_count} 处元素超出页面边界')

    # Render verification when requested / auto
    if render_check in (True, 'auto'):
        verification, render_warnings = _run_render_check(pptx_path, len(prs.slides), slide_aspect)
        warnings.extend(render_warnings)
        if render_check is True and verification['mode'] != 'rendered':
            warnings.append(f'已请求渲染核对，但当前环境无可用渲染器，已标记为结构验证（{verification["reason"]}）')
    else:
        env = _detect_renderer()
        verification = {
            'mode': 'structural',
            'rendererAvailable': env['available'],
            'renderer': 'libreoffice+pdftoppm' if env['available'] else None,
            'reason': 'render-check-not-requested',
            'renderedPages': 0,
            'renderChecks': [],
        }

    preview = {
        'slideCount': len(prs.slides),
        'matchedCount': len(filtered_slides),
        'slideSizePt': {'width': slide_w_pt, 'height': slide_h_pt},
        'slideSizeIn': {'width': round(slide_w_pt / 72.0, 2), 'height': round(slide_h_pt / 72.0, 2)},
        'aspectRatio': round(slide_aspect, 4),
        'theme': theme,
        'layouts': [layout.name for layout in prs.slide_layouts],
        'titles': all_titles,
        'images': all_images,
        'slides': filtered_slides,
        'mediaRelations': media_relations,
        'layoutChecks': {
            'overflowCount': overflow_count,
            'overlapCount': overlap_count,
            'outOfBoundsCount': oob_count,
            'issues': all_issues,
        },
        'verification': verification,
        'ooxmlSafety': safety,
    }
    return preview, list(dict.fromkeys(warnings))


def _filter_slide_infos(slides_info: list[dict[str, Any]], filt: dict[str, Any]) -> list[dict[str, Any]]:
    pages_wanted: set[int] = set()
    if 'page' in filt and filt['page'] is not None:
        pages_wanted.add(int(filt['page']))
    if 'slide' in filt and filt['slide'] is not None:
        pages_wanted.add(int(filt['slide']))
    for key in ('pages', 'slideNumbers'):
        if isinstance(filt.get(key), list):
            for p in filt[key]:
                pages_wanted.add(int(p))

    titles_wanted: list[str] = []
    if isinstance(filt.get('title'), str) and filt['title'].strip():
        titles_wanted.append(filt['title'].strip().lower())
    if isinstance(filt.get('titles'), list):
        for t in filt['titles']:
            if isinstance(t, str) and t.strip():
                titles_wanted.append(t.strip().lower())

    if not pages_wanted and not titles_wanted:
        return slides_info

    matched: list[dict[str, Any]] = []
    for item in slides_info:
        by_page = item['page'] in pages_wanted
        t_low = (item['title'] or '').strip().lower()
        by_title = any(q == t_low or q in t_low for q in titles_wanted)
        if by_page or by_title:
            matched.append(item)
    return matched


def _replace_in_paragraph(paragraph, pattern: re.Pattern[str] | str, repl: str) -> int:
    """Replace matches across DrawingML runs while preserving run properties (a:rPr)."""
    a_r_tag = qn('a:r')
    a_t_tag = qn('a:t')
    runs = paragraph._p.findall(a_r_tag)
    ts = [t for r in runs for t in r.findall(a_t_tag)]
    if not ts:
        return 0
    full = ''.join(t.text or '' for t in ts)
    rx = pattern if isinstance(pattern, re.Pattern) else re.compile(re.escape(pattern))
    matches = [m for m in rx.finditer(full) if m.end() > m.start()]
    if not matches:
        return 0

    for m in reversed(matches):
        pos = 0
        for t in ts:
            txt = t.text or ''
            s, e = pos, pos + len(txt)
            pos = e
            if s < m.end() and e > m.start():
                prefix = txt[:max(m.start() - s, 0)]
                mid = repl if s <= m.start() else ''
                suffix = txt[min(m.end(), e) - s:]
                t.text = prefix + mid + suffix
    return len(matches)


def _replace_fields_in_text_frame(tf, fields: dict[str, Any]) -> list[tuple[str, int]]:
    hits: list[tuple[str, int]] = []
    for key, val in fields.items():
        pat = re.compile(r'\{\{\s*' + re.escape(str(key)) + r'\s*\}\}')
        count = 0
        for para in tf.paragraphs:
            count += _replace_in_paragraph(para, pat, str(val))
        if count:
            hits.append((str(key), count))
    return hits


def _clone_first_rpr(text_frame):
    for para in text_frame.paragraphs:
        for run in para.runs:
            rpr = run._r.find(qn('a:rPr'))
            if rpr is not None:
                return copy.deepcopy(rpr)
    return None


def _set_text_preserve_style(
    text_frame,
    content: str | list[str],
    *,
    font_size_pt: float | None = None,
    bold: bool | None = None,
    color_rgb: tuple[int, int, int] | None = None,
) -> None:
    saved_rpr = _clone_first_rpr(text_frame)
    lines = [str(x) for x in content] if isinstance(content, list) else str(content).split('\n')
    if not lines:
        lines = ['']

    text_frame.word_wrap = True
    text_frame.clear()
    for idx, line in enumerate(lines):
        para = text_frame.paragraphs[0] if idx == 0 else text_frame.add_paragraph()
        run = para.add_run()
        run.text = line
        if saved_rpr is not None:
            existing = run._r.find(qn('a:rPr'))
            if existing is not None:
                run._r.remove(existing)
            run._r.insert(0, copy.deepcopy(saved_rpr))
        if font_size_pt is not None:
            run.font.size = Pt(font_size_pt)
        if bold is not None:
            run.font.bold = bold
        if color_rgb is not None:
            run.font.color.rgb = RGBColor(*color_rgb)


def _resolve_slide_target(prs: Presentation, spec: dict[str, Any]) -> tuple[int, Any]:
    slides = list(prs.slides)
    if not slides:
        raise ValueError('演示文稿为空，无法定位页面')

    if spec.get('page') is not None or spec.get('slide') is not None:
        page = int(spec['page'] if spec.get('page') is not None else spec['slide'])
        if not (1 <= page <= len(slides)):
            raise IndexError(f'页号超出范围（1～{len(slides)}）：{page}')
        return page, slides[page - 1]

    if spec.get('index') is not None:
        idx = int(spec['index'])
        if not (0 <= idx < len(slides)):
            raise IndexError(f'页面索引超出范围（0～{len(slides) - 1}）：{idx}')
        return idx + 1, slides[idx]

    query = spec.get('matchTitle') or spec.get('targetTitle') or spec.get('byTitle')
    if isinstance(query, str) and query.strip():
        q = query.strip()
        q_low = q.lower()
        exact = [(i + 1, s) for i, s in enumerate(slides) if _slide_title(s).strip() == q]
        if len(exact) == 1:
            return exact[0]
        ci_exact = [(i + 1, s) for i, s in enumerate(slides) if _slide_title(s).strip().lower() == q_low]
        if len(ci_exact) == 1:
            return ci_exact[0]
        partial = [(i + 1, s) for i, s in enumerate(slides) if q_low in _slide_title(s).strip().lower()]
        if len(partial) == 1:
            return partial[0]
        if len(partial) > 1:
            raise ValueError(f'按标题匹配到多页，请改用页号或更精确的标题：{q}')
        raise ValueError(f'未找到匹配标题的页面：{q}')

    raise ValueError('编辑页面时必须提供 page / index / matchTitle 之一')


def _find_placeholder_by_role(slide, role: str):
    role_low = role.strip().lower()
    title_types = {PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE, PP_PLACEHOLDER.VERTICAL_TITLE}
    subtitle_types = {PP_PLACEHOLDER.SUBTITLE}
    body_types = {PP_PLACEHOLDER.BODY, PP_PLACEHOLDER.OBJECT, PP_PLACEHOLDER.VERTICAL_BODY}
    picture_types = {PP_PLACEHOLDER.PICTURE}

    if role_low == 'title' and slide.shapes.title is not None:
        return slide.shapes.title

    for shape in slide.shapes:
        if not shape.is_placeholder:
            continue
        ptype = shape.placeholder_format.type
        if role_low == 'title' and ptype in title_types:
            return shape
        if role_low == 'subtitle' and ptype in subtitle_types:
            return shape
        if role_low in ('body', 'content') and ptype in body_types:
            return shape
        if role_low == 'picture' and ptype in picture_types:
            return shape

    for shape in slide.shapes:
        if shape.name.strip().lower() == role_low and shape.has_text_frame:
            return shape
    return None


def _resolve_image_spec(image_inputs: list[Path], spec: Any) -> tuple[int, Path, dict[str, Any]]:
    if isinstance(spec, int):
        idx = spec
        meta: dict[str, Any] = {}
    elif isinstance(spec, dict):
        for forbidden in ('path', 'file', 'filepath', 'src', 'url'):
            if forbidden in spec and spec[forbidden]:
                raise ValueError('图片必须来自用户已选输入清单，禁止直接传入本地路径或 URL，请使用 imageIndex')
        if 'index' not in spec and 'imageIndex' not in spec:
            raise ValueError('图片配置缺少 index / imageIndex')
        idx = int(spec['index'] if 'index' in spec else spec['imageIndex'])
        meta = spec
    else:
        raise ValueError('图片配置必须是整数索引或配置对象')

    if not image_inputs:
        raise ValueError('未在已选输入清单中提供本地图片')
    if not (0 <= idx < len(image_inputs)):
        raise IndexError(f'图片索引超出范围（0～{len(image_inputs) - 1}）：{idx}')
    return idx, image_inputs[idx], meta


def _prepare_image_stream(image_path: Path) -> tuple[io.BytesIO, tuple[int, int]]:
    with Image.open(image_path) as im:
        im = ImageOps.exif_transpose(im)
        size = im.size
        buf = io.BytesIO()
        ext = image_path.suffix.lower()
        if ext in NATIVE_PPTX_IMAGE_EXTS:
            # Re-encode only if EXIF transpose changed orientation
            orig = Image.open(image_path)
            try:
                needs_reencode = orig.size != size
            finally:
                orig.close()
            if not needs_reencode:
                buf.write(image_path.read_bytes())
                buf.seek(0)
                return buf, size
        im.save(buf, format='PNG')
        buf.seek(0)
        return buf, size


def _remove_shape_element(shape) -> None:
    el = shape._element
    parent = el.getparent()
    if parent is not None:
        parent.remove(el)


def _compute_image_box_emu(prs: Presentation, slide, meta: dict[str, Any]) -> tuple[int, int, int, int]:
    sw = int(prs.slide_width)
    sh = int(prs.slide_height)
    margin_x = int(Inches(0.7))
    margin_bottom = int(Inches(0.6))

    # 1. Explicit box in points or inches
    if isinstance(meta.get('box'), dict):
        b = meta['box']
        unit = EMU_PER_INCH if b.get('unit') == 'in' else EMU_PER_PT
        left = int(round(float(b['left']) * unit))
        top = int(round(float(b['top']) * unit))
        width = int(round(float(b['width']) * unit))
        height = int(round(float(b['height']) * unit))
        return left, top, width, height

    slot = str(meta.get('slot', 'auto')).lower()

    # 2. Picture placeholder on the slide
    if slot in ('auto', 'placeholder'):
        pic_ph = _find_placeholder_by_role(slide, 'picture')
        if pic_ph is not None:
            box = (int(pic_ph.left), int(pic_ph.top), int(pic_ph.width), int(pic_ph.height))
            _remove_shape_element(pic_ph)
            return box

    # Determine header bottom from title shape if present
    title_shape = getattr(slide.shapes, 'title', None)
    content_top = int(title_shape.top + title_shape.height + Inches(0.25)) if title_shape is not None else int(Inches(1.5))
    content_height = max(sh - content_top - margin_bottom, int(Inches(2.0)))
    content_width = max(sw - 2 * margin_x, int(Inches(4.0)))

    # 3. Check for existing body text box to avoid overlap by splitting into two clean columns
    title_id = title_shape.shape_id if title_shape is not None else None
    body_shapes = [
        s
        for s in slide.shapes
        if s.shape_id != title_id and s.has_text_frame and s.text_frame.text.strip()
    ]
    if body_shapes and slot in ('auto', 'right'):
        gutter = int(Inches(0.35))
        left_col_w = int(content_width * 0.52)
        img_left = margin_x + left_col_w + gutter
        img_w = max(sw - margin_x - img_left, int(Inches(2.2)))
        for bs in body_shapes:
            # Read inherited geometry before writing any coordinate; setting one
            # coordinate on a placeholder materializes a new xfrm in python-pptx.
            orig_left = int(bs.left or 0)
            orig_top = int(bs.top or content_top)
            orig_width = int(bs.width or content_width)
            orig_height = int(bs.height or content_height)
            if orig_left + orig_width > img_left - int(Inches(0.1)):
                new_top = max(orig_top, content_top)
                max_h = max(sh - new_top - margin_bottom, int(Inches(1.5)))
                new_h = min(orig_height if orig_height > 0 else max_h, max_h)
                bs.left = Emu(margin_x)
                bs.top = Emu(new_top)
                bs.width = Emu(left_col_w)
                bs.height = Emu(new_h)
        return img_left, content_top, img_w, content_height

    if slot == 'left':
        col_w = int(content_width * 0.44)
        return margin_x, content_top, col_w, content_height
    if slot == 'bottom':
        box_h = int(content_height * 0.48)
        return margin_x, sh - margin_bottom - box_h, content_width, box_h

    # Full content area (e.g. Title Only or Blank slide)
    return margin_x, content_top, content_width, content_height


def _place_image_contained(
    prs: Presentation,
    slide,
    page: int,
    image_inputs: list[Path],
    spec: Any,
    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]],
) -> dict[str, Any]:
    idx, img_path, meta = _resolve_image_spec(image_inputs, spec)
    stream, (img_w, img_h) = _prepare_image_stream(img_path)
    box_left, box_top, box_w, box_h = _compute_image_box_emu(prs, slide, meta)

    scale = min(box_w / float(img_w), box_h / float(img_h))
    placed_w = max(1, int(round(img_w * scale)))
    placed_h = max(1, int(round(img_h * scale)))
    placed_left = int(round(box_left + (box_w - placed_w) / 2.0))
    placed_top = int(round(box_top + (box_h - placed_h) / 2.0))

    pic = slide.shapes.add_picture(stream, Emu(placed_left), Emu(placed_top), width=Emu(placed_w), height=Emu(placed_h))
    image_meta_by_shape[(page, pic.shape_id)] = {'sourceIndex': idx, 'sourceName': img_path.name}
    return {
        'type': 'image_placed',
        'page': page,
        'title': _slide_title(slide),
        'imageIndex': idx,
        'imageName': img_path.name,
        'naturalSize': [img_w, img_h],
        'placedSizePt': [_emu_to_pt(placed_w), _emu_to_pt(placed_h)],
    }


def _select_layout(prs: Presentation, layout_hint: Any = None, default_idx: int = 1):
    layouts = list(prs.slide_layouts)
    if isinstance(layout_hint, int):
        if 0 <= layout_hint < len(layouts):
            return layouts[layout_hint]
        raise IndexError(f'版式索引超出范围（0～{len(layouts) - 1}）：{layout_hint}')
    if isinstance(layout_hint, str) and layout_hint.strip():
        q = layout_hint.strip().lower()
        for layout in layouts:
            if layout.name.strip().lower() == q:
                return layout
        for layout in layouts:
            if q in layout.name.strip().lower():
                return layout
    return layouts[min(default_idx, len(layouts) - 1)]


def _clear_existing_slides(prs: Presentation) -> int:
    """Remove all slides and drop their OPC relationships cleanly."""
    sld_id_lst = prs.slides._sldIdLst
    removed = 0
    for sld_id in list(sld_id_lst):
        r_id = sld_id.get(qn('r:id'))
        sld_id_lst.remove(sld_id)
        if r_id:
            prs.part.drop_rel(r_id)
        removed += 1
    return removed


def _add_table_to_slide(prs: Presentation, slide, table_rows: list[list[Any]]) -> None:
    if not table_rows or not table_rows[0]:
        return
    rows = len(table_rows)
    cols = max(len(r) for r in table_rows)
    sw = int(prs.slide_width)
    sh = int(prs.slide_height)
    margin_x = int(Inches(0.8))
    title_shape = getattr(slide.shapes, 'title', None)
    top = int(title_shape.top + title_shape.height + Inches(0.3)) if title_shape is not None else int(Inches(1.8))
    width = sw - 2 * margin_x
    row_h = int(Inches(0.55))
    height = min(rows * row_h, sh - top - int(Inches(0.8)))

    # Remove empty body placeholder so it doesn't overlap with table
    body_ph = _find_placeholder_by_role(slide, 'body')
    if body_ph is not None and body_ph.has_text_frame and not body_ph.text_frame.text.strip():
        _remove_shape_element(body_ph)

    tbl_shape = slide.shapes.add_table(rows, cols, Emu(margin_x), Emu(top), Emu(width), Emu(height))
    tbl = tbl_shape.table
    for r_idx, row_vals in enumerate(table_rows):
        for c_idx in range(cols):
            val = str(row_vals[c_idx]) if c_idx < len(row_vals) else ''
            cell = tbl.cell(r_idx, c_idx)
            cell.text = val
            cell.fill.solid()
            if r_idx == 0:
                cell.fill.fore_color.rgb = RGBColor(0x12, 0x3D, 0x32)
            elif r_idx % 2 == 1:
                cell.fill.fore_color.rgb = RGBColor(0xF8, 0xFB, 0xF8)
            else:
                cell.fill.fore_color.rgb = RGBColor(0xE8, 0xF1, 0xEB)
            for p in cell.text_frame.paragraphs:
                for run in p.runs:
                    run.font.size = Pt(15 if r_idx == 0 else 14)
                    run.font.bold = r_idx == 0
                    run.font.color.rgb = RGBColor(0xFF, 0xFF, 0xFF) if r_idx == 0 else RGBColor(0x14, 0x2C, 0x2C)


def _populate_new_slide(
    prs: Presentation,
    spec: dict[str, Any],
    page: int,
    image_inputs: list[Path],
    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]],
    *,
    is_cover: bool = False,
    from_template: bool = False,
) -> tuple[Any, list[dict[str, Any]]]:
    changes: list[dict[str, Any]] = []
    default_layout = 0 if is_cover else (5 if (spec.get('table') and not spec.get('body') and not spec.get('bullets')) else 1)
    layout = _select_layout(prs, spec.get('layout'), default_idx=default_layout)
    slide = prs.slides.add_slide(layout)

    sw = int(prs.slide_width)
    sh = int(prs.slide_height)
    margin_x = int(Inches(0.8))

    # Title
    title_text = str(spec.get('title', '')).strip()
    title_shape = getattr(slide.shapes, 'title', None)
    if title_shape is not None:
        if not from_template:
            title_shape.left = Emu(margin_x)
            title_shape.width = Emu(sw - 2 * margin_x)
            if is_cover:
                title_shape.top = Emu(int(Inches(1.8)))
                title_shape.height = Emu(int(Inches(1.4)))
            else:
                title_shape.top = Emu(int(Inches(0.55)))
                title_shape.height = Emu(int(Inches(0.95)))
        _set_text_preserve_style(
            title_shape.text_frame,
            title_text,
            font_size_pt=None if from_template else (38 if is_cover else 28),
            bold=None if from_template else True,
            color_rgb=None if from_template else (0x12, 0x3D, 0x32),
        )
    elif title_text:
        tb = slide.shapes.add_textbox(Emu(margin_x), Emu(int(Inches(0.55))), Emu(sw - 2 * margin_x), Emu(int(Inches(0.95))))
        _set_text_preserve_style(tb.text_frame, title_text, font_size_pt=28, bold=True, color_rgb=(0x12, 0x3D, 0x32))

    # Subtitle
    if spec.get('subtitle'):
        sub_shape = _find_placeholder_by_role(slide, 'subtitle')
        if sub_shape is not None:
            if not from_template:
                sub_shape.left = Emu(margin_x)
                sub_shape.top = Emu(int(Inches(3.5)))
                sub_shape.width = Emu(sw - 2 * margin_x)
                sub_shape.height = Emu(int(Inches(1.1)))
            _set_text_preserve_style(
                sub_shape.text_frame,
                str(spec['subtitle']),
                font_size_pt=None if from_template else 20,
                color_rgb=None if from_template else (0x42, 0x5A, 0x53),
            )
        else:
            tb = slide.shapes.add_textbox(Emu(margin_x), Emu(int(Inches(3.5))), Emu(sw - 2 * margin_x), Emu(int(Inches(1.0))))
            _set_text_preserve_style(tb.text_frame, str(spec['subtitle']), font_size_pt=20, color_rgb=(0x42, 0x5A, 0x53))

    # Body / bullets
    is_bullets = isinstance(spec.get('bullets'), list)
    body_lines: list[str] | None = None
    if is_bullets:
        body_lines = [str(item).lstrip('•').strip() for item in spec['bullets']]
    elif spec.get('body') is not None:
        raw_body = spec['body']
        body_lines = [str(x) for x in raw_body] if isinstance(raw_body, list) else str(raw_body).split('\n')

    if body_lines is not None:
        body_shape = _find_placeholder_by_role(slide, 'body')
        if body_shape is not None:
            if not from_template:
                body_shape.left = Emu(margin_x)
                body_shape.top = Emu(int(Inches(1.75)))
                body_shape.width = Emu(sw - 2 * margin_x)
                body_shape.height = Emu(sh - int(Inches(2.4)))
            _set_text_preserve_style(
                body_shape.text_frame,
                body_lines,
                font_size_pt=None if from_template else 20,
                color_rgb=None if from_template else (0x14, 0x2C, 0x2C),
            )
        else:
            tb_lines = [f'• {x}' for x in body_lines] if is_bullets else body_lines
            tb = slide.shapes.add_textbox(
                Emu(margin_x),
                Emu(int(Inches(1.75))),
                Emu(sw - 2 * margin_x),
                Emu(sh - int(Inches(2.4))),
            )
            _set_text_preserve_style(tb.text_frame, tb_lines, font_size_pt=20, color_rgb=(0x14, 0x2C, 0x2C))

    # Table
    if isinstance(spec.get('table'), list) and spec['table']:
        _add_table_to_slide(prs, slide, spec['table'])

    # Notes
    if spec.get('notes'):
        slide.notes_slide.notes_text_frame.text = str(spec['notes'])

    # Per-slide image(s)
    img_specs: list[Any] = []
    if spec.get('image') is not None:
        img_specs.append(spec['image'])
    elif spec.get('imageIndex') is not None:
        img_specs.append(int(spec['imageIndex']))
    if isinstance(spec.get('images'), list):
        img_specs.extend(spec['images'])

    changes.append({
        'type': 'slide_created',
        'page': page,
        'title': title_text,
        'layout': layout.name,
    })

    for img_spec in img_specs:
        changes.append(_place_image_contained(prs, slide, page, image_inputs, img_spec, image_meta_by_shape))

    return slide, changes


def _apply_top_level_image_indices(
    prs: Presentation,
    image_indices: Any,
    image_inputs: list[Path],
    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]],
) -> list[dict[str, Any]]:
    changes: list[dict[str, Any]] = []
    slides = list(prs.slides)
    if not slides or image_indices is None:
        return changes

    if isinstance(image_indices, list):
        if len(image_indices) == len(slides):
            for idx_pos, img_spec in enumerate(image_indices):
                if img_spec is None:
                    continue
                page = idx_pos + 1
                changes.append(_place_image_contained(prs, slides[idx_pos], page, image_inputs, img_spec, image_meta_by_shape))
        else:
            # Place on the last slides or matching picture placeholders in order
            for i, img_spec in enumerate(image_indices):
                if img_spec is None:
                    continue
                target_idx = min(len(slides) - 1, i if len(image_indices) > 1 else len(slides) - 1)
                page = target_idx + 1
                changes.append(_place_image_contained(prs, slides[target_idx], page, image_inputs, img_spec, image_meta_by_shape))
    elif isinstance(image_indices, dict):
        for selector, img_spec in image_indices.items():
            if img_spec is None:
                continue
            key_str = str(selector).strip()
            if key_str.isdigit():
                page, slide = _resolve_slide_target(prs, {'page': int(key_str)})
            else:
                page, slide = _resolve_slide_target(prs, {'matchTitle': key_str})
            changes.append(_place_image_contained(prs, slide, page, image_inputs, img_spec, image_meta_by_shape))
    else:
        raise ValueError('imageIndices 必须是列表或映射对象')
    return changes


def _apply_reorder(prs: Presentation, options: dict[str, Any]) -> list[dict[str, Any]]:
    sld_id_lst = prs.slides._sldIdLst
    n = len(sld_id_lst)
    if n == 0:
        raise ValueError('演示文稿没有可重排的页面')

    before_titles = [_slide_title(s) for s in prs.slides]
    before_ids = [s.slide_id for s in prs.slides]
    changes: list[dict[str, Any]] = []

    if 'order' in options and options['order'] is not None:
        order = options['order']
        if not isinstance(order, list) or len(order) != n:
            raise ValueError(f'order 必须是长度为 {n} 的列表')
        if all(isinstance(x, int) and not isinstance(x, bool) for x in order):
            if sorted(order) == list(range(n)):
                zero_based = list(order)
            elif sorted(order) == list(range(1, n + 1)):
                zero_based = [x - 1 for x in order]
            else:
                raise ValueError(f'order 必须是 0..{n - 1} 或 1..{n} 的完整排列：{order}')
        elif all(isinstance(x, str) for x in order):
            zero_based = []
            used: set[int] = set()
            for title_q in order:
                page, _ = _resolve_slide_target(prs, {'matchTitle': title_q})
                idx = page - 1
                if idx in used:
                    raise ValueError(f'order 中存在重复标题：{title_q}')
                used.add(idx)
                zero_based.append(idx)
        else:
            raise ValueError('order 元素必须全部为整数或全部为标题字符串')

        elements = [sld_id_lst[i] for i in range(n)]
        for el in elements:
            sld_id_lst.remove(el)
        for idx in zero_based:
            sld_id_lst.append(elements[idx])

        after_titles = [_slide_title(s) for s in prs.slides]
        changes.append({
            'type': 'slides_reordered',
            'fromOrder': list(range(1, n + 1)),
            'toOrder': [i + 1 for i in zero_based],
            'beforeTitles': before_titles,
            'afterTitles': after_titles,
            'slideIds': [s.slide_id for s in prs.slides],
            'slideIdsPreserved': sorted(before_ids) == sorted(s.slide_id for s in prs.slides),
        })
        return changes

    moves_raw = []
    if options.get('move') is not None:
        moves_raw.append(options['move'])
    if isinstance(options.get('moves'), list):
        moves_raw.extend(options['moves'])
    if not moves_raw:
        raise ValueError('reorder 操作需要提供 order、move 或 moves 参数')

    for mv in moves_raw:
        if isinstance(mv, (list, tuple)) and len(mv) == 2:
            src, dst = int(mv[0]), int(mv[1])
        elif isinstance(mv, dict):
            src = int(mv.get('src', mv.get('from')))
            dst = int(mv.get('dst', mv.get('to')))
        else:
            raise ValueError(f'无效的移动指令：{mv}')
        if not (1 <= src <= n and 1 <= dst <= n):
            raise IndexError(f'幻灯片位置要在 1～{n}：{src} -> {dst}')
        if src != dst:
            el = sld_id_lst[src - 1]
            sld_id_lst.remove(el)
            sld_id_lst.insert(dst - 1, el)
        changes.append({'type': 'slide_moved', 'src': src, 'dst': dst})
    return changes


def build_example_slides(has_image: bool = False) -> list[dict[str, Any]]:
    """Build a 3-slide example deck based on tools/fixtures/quotes.html."""
    slide3: dict[str, Any] = {
        'title': 'Recommendation & Visual Snapshot',
        'bullets': [
            'Best total value: Oak at $50 landed ($38 unit + $12 shipping, 3 business days).',
            'Balanced turnaround: Cedar at $72 landed with 2-day delivery.',
            'Fastest urgent option: Juniper delivers in 1 business day at $133 landed.',
        ],
        'notes': 'Lead times are measured in business days; shipping is a fixed fee per order.',
    }
    if has_image:
        slide3['imageIndex'] = 0

    return [
        {
            'title': 'Field Kit Quotes Overview',
            'subtitle': 'Express Quotes · Fixed shipping per order · All prices in USD',
            'notes': 'Cover slide generated from Express Quotes sample fixture.',
        },
        {
            'title': 'Supplier Quote Comparison',
            'table': [
                ['Vendor', 'Unit Price', 'Shipping', 'Landed Total', 'Lead Time'],
                ['Oak', '$38', '$12', '$50', '3 days'],
                ['Cedar', '$45', '$27', '$72', '2 days'],
                ['Pine', '$48', '$40', '$88', '2 days'],
                ['Juniper', '$43', '$90', '$133', '1 day'],
            ],
            'notes': 'Four supplier quotes ranked by total landed cost.',
        },
        slide3,
    ]


def _assert_inputs_unchanged(before_hashes: list[tuple[Path, str]]) -> None:
    for path, digest in before_hashes:
        if not path.is_file() or _sha256_file(path) != digest:
            raise RuntimeError(f'输入文件被意外修改: {path.name}')


def _run_inspect(pptx_paths: list[Path], output: Any, options: dict[str, Any]) -> dict[str, Any]:
    if output is not None:
        raise ValueError('inspect 为只读操作，output 必须为 None')
    if not pptx_paths:
        raise ValueError('inspect 需要至少一个 .pptx / .pptm 输入文件')

    src = pptx_paths[0]
    render_check = options.get('renderCheck', False)
    preview, warnings = verify_presentation(src, render_check=render_check, slide_filter=options)
    mode_label = '渲染验证' if preview['verification']['mode'] == 'rendered' else '结构验证'
    summary = (
        f'演示文稿共 {preview["slideCount"]} 页（{preview["slideSizeIn"]["width"]}×{preview["slideSizeIn"]["height"]} in），'
        f'匹配 {preview["matchedCount"]} 页，含 {len(preview["images"])} 张图片；核验模式：{mode_label}'
    )
    return {
        'summary': summary,
        'changes': [],
        'warnings': warnings,
        'preview': {**preview, 'changes': []},
    }


def _run_fill(
    all_inputs: list[Path],
    pptx_paths: list[Path],
    image_inputs: list[Path],
    output: Any,
    options: dict[str, Any],
) -> dict[str, Any]:
    if not pptx_paths:
        raise ValueError('fill 需要至少一个模板或待编辑的 .pptx 输入文件')
    src = pptx_paths[0]
    out_path = _validate_write_output(output, all_inputs)

    safety, _, _ = _inspect_ooxml_package(src)
    if safety['hasMacros']:
        raise ValueError(f'{src.name} 包含宏，已阻止写入以防止静默改动或触发宏')

    before_hashes = [(p, _sha256_file(p)) for p in all_inputs]
    prs = Presentation(str(src))
    source_theme = _extract_theme(prs)
    changes: list[dict[str, Any]] = []
    extra_warnings: list[str] = []
    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]] = {}

    # 1. Global template placeholder fields
    fields = options.get('fields')
    if isinstance(fields, dict) and fields:
        matched_keys: set[str] = set()
        for page, slide in enumerate(prs.slides, 1):
            for shape in slide.shapes:
                if shape.has_text_frame:
                    for key, cnt in _replace_fields_in_text_frame(shape.text_frame, fields):
                        matched_keys.add(key)
                        changes.append({
                            'type': 'placeholder_filled',
                            'page': page,
                            'field': key,
                            'count': cnt,
                            'shapeName': shape.name,
                        })
                if shape.has_table:
                    for row in shape.table.rows:
                        for cell in row.cells:
                            for key, cnt in _replace_fields_in_text_frame(cell.text_frame, fields):
                                matched_keys.add(key)
                                changes.append({
                                    'type': 'placeholder_filled',
                                    'page': page,
                                    'field': key,
                                    'count': cnt,
                                    'shapeName': shape.name,
                                })
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
                for key, cnt in _replace_fields_in_text_frame(slide.notes_slide.notes_text_frame, fields):
                    matched_keys.add(key)
                    changes.append({
                        'type': 'placeholder_filled',
                        'page': page,
                        'field': key,
                        'count': cnt,
                        'shapeName': 'notes',
                    })

        # Fallback: match standard placeholder roles (e.g. fields: {"title": "季度汇报"}) on slide 1
        unmatched = [str(k) for k in fields if str(k) not in matched_keys]
        if unmatched and len(prs.slides) > 0:
            first_slide = prs.slides[0]
            still_unmatched: list[str] = []
            for key in unmatched:
                ph = _find_placeholder_by_role(first_slide, key)
                if ph is not None and ph.has_text_frame:
                    _set_text_preserve_style(ph.text_frame, str(fields[key]))
                    changes.append({
                        'type': 'placeholder_role_filled',
                        'page': 1,
                        'field': key,
                        'shapeName': ph.name,
                    })
                else:
                    still_unmatched.append(key)
            for key in still_unmatched:
                extra_warnings.append(f'未匹配到模板占位符字段：{key}')

    # 2. Direct per-slide edits by page number or title
    edits = options.get('slides') or options.get('edits') or []
    if isinstance(edits, list):
        for edit in edits:
            if not isinstance(edit, dict):
                raise ValueError('slides / edits 每项必须是对象')
            page, slide = _resolve_slide_target(prs, edit)

            if isinstance(edit.get('fields'), dict):
                for shape in slide.shapes:
                    if shape.has_text_frame:
                        for key, cnt in _replace_fields_in_text_frame(shape.text_frame, edit['fields']):
                            changes.append({'type': 'placeholder_filled', 'page': page, 'field': key, 'count': cnt})

            if edit.get('title') is not None:
                title_shape = _find_placeholder_by_role(slide, 'title')
                if title_shape is not None and title_shape.has_text_frame:
                    _set_text_preserve_style(title_shape.text_frame, str(edit['title']))
                else:
                    tb = slide.shapes.add_textbox(Inches(0.8), Inches(0.55), prs.slide_width - Inches(1.6), Inches(0.95))
                    _set_text_preserve_style(tb.text_frame, str(edit['title']), font_size_pt=28, bold=True)
                changes.append({'type': 'title_updated', 'page': page, 'title': str(edit['title'])})

            if edit.get('subtitle') is not None:
                sub_shape = _find_placeholder_by_role(slide, 'subtitle')
                if sub_shape is not None and sub_shape.has_text_frame:
                    _set_text_preserve_style(sub_shape.text_frame, str(edit['subtitle']))
                    changes.append({'type': 'subtitle_updated', 'page': page})

            is_bullets = isinstance(edit.get('bullets'), list)
            body_lines = None
            if is_bullets:
                body_lines = [str(x).lstrip('•').strip() for x in edit['bullets']]
            elif edit.get('body') is not None:
                raw = edit['body']
                body_lines = [str(x) for x in raw] if isinstance(raw, list) else str(raw).split('\n')

            if body_lines is not None:
                body_shape = _find_placeholder_by_role(slide, 'body')
                if body_shape is not None and body_shape.has_text_frame:
                    _set_text_preserve_style(body_shape.text_frame, body_lines)
                else:
                    tb_lines = [f'• {x}' for x in body_lines] if is_bullets else body_lines
                    tb = slide.shapes.add_textbox(
                        Inches(0.8), Inches(1.75), prs.slide_width - Inches(1.6), prs.slide_height - Inches(2.4)
                    )
                    _set_text_preserve_style(tb.text_frame, tb_lines, font_size_pt=20)
                changes.append({'type': 'body_updated', 'page': page, 'lines': len(body_lines)})

            if edit.get('replacements'):
                rep_pairs: list[tuple[str, str]] = []
                if isinstance(edit['replacements'], dict):
                    rep_pairs = [(str(k), str(v)) for k, v in edit['replacements'].items()]
                elif isinstance(edit['replacements'], list):
                    for item in edit['replacements']:
                        if isinstance(item, dict) and 'find' in item:
                            rep_pairs.append((str(item['find']), str(item.get('replace', ''))))
                for find_txt, repl_txt in rep_pairs:
                    total_hits = 0
                    for shape in slide.shapes:
                        if shape.has_text_frame:
                            for para in shape.text_frame.paragraphs:
                                total_hits += _replace_in_paragraph(para, find_txt, repl_txt)
                    changes.append({'type': 'text_replaced', 'page': page, 'find': find_txt, 'count': total_hits})

            if edit.get('notes') is not None:
                slide.notes_slide.notes_text_frame.text = str(edit['notes'])
                changes.append({'type': 'notes_updated', 'page': page})

            img_specs: list[Any] = []
            if edit.get('image') is not None:
                img_specs.append(edit['image'])
            elif edit.get('imageIndex') is not None:
                img_specs.append(int(edit['imageIndex']))
            if isinstance(edit.get('images'), list):
                img_specs.extend(edit['images'])
            for img_spec in img_specs:
                changes.append(_place_image_contained(prs, slide, page, image_inputs, img_spec, image_meta_by_shape))

    # 3. Optional appended slides using template layouts
    if isinstance(options.get('appendSlides'), list):
        for spec in options['appendSlides']:
            if not isinstance(spec, dict):
                raise ValueError('appendSlides 每项必须是对象')
            page = len(prs.slides) + 1
            _, add_changes = _populate_new_slide(
                prs,
                spec,
                page,
                image_inputs,
                image_meta_by_shape,
                is_cover=False,
                from_template=True,
            )
            changes.extend(add_changes)

    # 4. Top-level imageIndices placement
    if options.get('imageIndices') is not None:
        changes.extend(_apply_top_level_image_indices(prs, options['imageIndices'], image_inputs, image_meta_by_shape))

    # 5. Optional reorder
    if options.get('order') is not None or options.get('move') is not None or options.get('moves') is not None:
        changes.extend(_apply_reorder(prs, options))

    prs.save(str(out_path))
    _assert_inputs_unchanged(before_hashes)

    render_check = options.get('renderCheck', 'auto')
    preview, warnings = verify_presentation(
        out_path,
        render_check=render_check,
        source_theme=source_theme,
        image_meta_by_shape=image_meta_by_shape,
    )
    warnings = list(dict.fromkeys([*extra_warnings, *warnings]))
    mode_label = '渲染验证' if preview['verification']['mode'] == 'rendered' else '结构验证'
    summary = (
        f'已完成模板填充与编辑：共 {preview["slideCount"]} 页，记录 {len(changes)} 项变更，'
        f'含 {len(preview["images"])} 张图片；核验模式：{mode_label}'
    )
    return {
        'summary': summary,
        'changes': changes,
        'warnings': warnings,
        'preview': {**preview, 'changes': changes},
    }


def _run_create(
    all_inputs: list[Path],
    pptx_paths: list[Path],
    image_inputs: list[Path],
    output: Any,
    options: dict[str, Any],
) -> dict[str, Any]:
    out_path = _validate_write_output(output, all_inputs)
    before_hashes = [(p, _sha256_file(p)) for p in all_inputs]

    from_template = bool(pptx_paths)
    source_theme: dict[str, Any] | None = None
    changes: list[dict[str, Any]] = []

    if from_template:
        src = pptx_paths[0]
        safety, _, _ = _inspect_ooxml_package(src)
        if safety['hasMacros']:
            raise ValueError(f'{src.name} 包含宏，已阻止写入以防止静默改动或触发宏')
        prs = Presentation(str(src))
        source_theme = _extract_theme(prs)
        if not options.get('keepExistingSlides', False):
            removed = _clear_existing_slides(prs)
            if removed:
                changes.append({'type': 'template_slides_cleared', 'count': removed, 'template': src.name})
    else:
        prs = Presentation()
        _apply_default_theme(prs)

    # Determine slide specs
    if isinstance(options.get('slides'), list) and options['slides']:
        slide_specs = [dict(s) if isinstance(s, dict) else {'title': str(s)} for s in options['slides']]
    elif isinstance(options.get('titles'), list) and options['titles']:
        slide_specs = [{'title': str(t)} for t in options['titles']]
    else:
        # Default / example=True generates the 3-slide Express Quotes example deck
        slide_specs = build_example_slides(has_image=bool(image_inputs) and options.get('imageIndices') is None)

    image_meta_by_shape: dict[tuple[int, int], dict[str, Any]] = {}
    start_page = len(prs.slides)
    for idx, spec in enumerate(slide_specs):
        page = start_page + idx + 1
        _, slide_changes = _populate_new_slide(
            prs,
            spec,
            page,
            image_inputs,
            image_meta_by_shape,
            is_cover=(idx == 0 and start_page == 0 and not spec.get('table') and not spec.get('bullets')),
            from_template=from_template,
        )
        changes.extend(slide_changes)

    if options.get('imageIndices') is not None:
        changes.extend(_apply_top_level_image_indices(prs, options['imageIndices'], image_inputs, image_meta_by_shape))

    if options.get('order') is not None or options.get('move') is not None or options.get('moves') is not None:
        changes.extend(_apply_reorder(prs, options))

    prs.save(str(out_path))
    _assert_inputs_unchanged(before_hashes)

    render_check = options.get('renderCheck', 'auto')
    preview, warnings = verify_presentation(
        out_path,
        render_check=render_check,
        source_theme=source_theme,
        image_meta_by_shape=image_meta_by_shape,
    )
    mode_label = '渲染验证' if preview['verification']['mode'] == 'rendered' else '结构验证'
    summary = (
        f'已生成 {preview["slideCount"]} 页演示文稿（含 {len(preview["images"])} 张图片，'
        f'{len(changes)} 项变更）；核验模式：{mode_label}'
    )
    return {
        'summary': summary,
        'changes': changes,
        'warnings': warnings,
        'preview': {**preview, 'changes': changes},
    }


def _run_reorder(
    all_inputs: list[Path],
    pptx_paths: list[Path],
    output: Any,
    options: dict[str, Any],
) -> dict[str, Any]:
    if not pptx_paths:
        raise ValueError('reorder 需要一个 .pptx 输入文件')
    src = pptx_paths[0]
    out_path = _validate_write_output(output, all_inputs)

    safety, _, _ = _inspect_ooxml_package(src)
    if safety['hasMacros']:
        raise ValueError(f'{src.name} 包含宏，已阻止写入以防止静默改动或触发宏')

    before_hashes = [(p, _sha256_file(p)) for p in all_inputs]
    prs = Presentation(str(src))
    source_theme = _extract_theme(prs)
    changes = _apply_reorder(prs, options)

    prs.save(str(out_path))
    _assert_inputs_unchanged(before_hashes)

    render_check = options.get('renderCheck', 'auto')
    preview, warnings = verify_presentation(out_path, render_check=render_check, source_theme=source_theme)
    mode_label = '渲染验证' if preview['verification']['mode'] == 'rendered' else '结构验证'
    summary = f'已重排 {preview["slideCount"]} 页演示文稿；核验模式：{mode_label}'
    return {
        'summary': summary,
        'changes': changes,
        'warnings': warnings,
        'preview': {**preview, 'changes': changes},
    }


def run(operation: str, inputs: list[Path] | tuple[Path, ...], output: Path | None, options: dict[str, Any] | None) -> dict[str, Any]:
    """Unified Open Skydive document module entrypoint."""
    if not isinstance(operation, str) or operation not in ALLOWED_OPERATIONS:
        raise ValueError(f'不支持的操作：{operation}（允许：{", ".join(ALLOWED_OPERATIONS)}）')
    opts = dict(options) if isinstance(options, dict) else {}
    if options is not None and not isinstance(options, dict):
        raise ValueError('options 必须是 JSON 对象')

    all_inputs, pptx_paths, image_inputs = _normalize_inputs(inputs)

    if operation == 'inspect':
        return _run_inspect(pptx_paths, output, opts)
    if operation == 'fill':
        return _run_fill(all_inputs, pptx_paths, image_inputs, output, opts)
    if operation == 'create':
        return _run_create(all_inputs, pptx_paths, image_inputs, output, opts)
    if operation == 'reorder':
        return _run_reorder(all_inputs, pptx_paths, output, opts)
    raise ValueError(f'不支持的操作：{operation}')


def _cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Open Skydive slides module CLI')
    parser.add_argument('--operation', required=True, choices=ALLOWED_OPERATIONS)
    parser.add_argument('--input', dest='inputs', action='append', default=[])
    parser.add_argument('--output', default=None)
    parser.add_argument('--options', default='{}')
    args = parser.parse_args(argv)
    opts = json.loads(args.options) if args.options else {}
    res = run(args.operation, [Path(p) for p in args.inputs], Path(args.output) if args.output else None, opts)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(_cli())
