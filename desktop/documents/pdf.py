#!/usr/bin/env python3
"""Local PDF inspect, extract (with optional local OCR), merge, split, and CJK report export.

Follows the Open Skydive optional document tool contract:
    run(operation, inputs, output, options) -> {summary, changes, warnings, preview}

All operations run strictly locally without modifying read-only inputs or uploading originals.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import warnings as py_warnings
import zlib
from pathlib import Path
from typing import Any

# Support both the shared runner and standalone use.
_THIS_DIR = str(Path(__file__).resolve().parent)
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

try:
    from shared import DocumentToolError, make_result  # type: ignore
except ImportError:
    class DocumentToolError(Exception):
        def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
            super().__init__(message)
            self.code = str(code)
            self.message = str(message)
            self.details = details or {}

    def make_result(
        summary: str,
        *,
        changes: list[Any] | None = None,
        warnings: list[str] | None = None,
        preview: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {
            'summary': str(summary),
            'changes': list(changes or []),
            'warnings': list(warnings or []),
            'preview': dict(preview or {}),
        }


DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024
DEFAULT_MAX_TOTAL_BYTES = 250 * 1024 * 1024
DEFAULT_MAX_PAGES = 2000
DEFAULT_MAX_EXTRACT_CHARS = 2_000_000
DEFAULT_OCR_DPI = 200
DEFAULT_OCR_TIMEOUT_S = 20.0

PAGE_SIZES: dict[str, tuple[float, float]] = {
    'a4': (595.28, 841.89),
    'letter': (612.0, 792.0),
}

_CJK_RE = r'[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uff00-\uffef，：；！？（）《》“”]'
_SPACE_BETWEEN_CJK = re.compile(f'(?<={_CJK_RE})[ \\t]+(?={_CJK_RE})')
_OCR_LANG_RE = re.compile(r'^[a-zA-Z0-9_+]{2,60}$')
_LINE_START_FORBIDDEN = set('，。！？；：、）】》」』”’.,!?;:)]}')
_WINDOWS_ENV_KEYS = ('SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP')

_PROCESS_CANCELLED = False
_TESSERACT_LANGS_CACHE: tuple[bool, set[str]] | None = None


def _handle_cancel_signal(_signum: int, _frame: Any) -> None:
    global _PROCESS_CANCELLED
    _PROCESS_CANCELLED = True


def _check_cancelled(options: dict[str, Any] | None) -> None:
    if _PROCESS_CANCELLED:
        raise DocumentToolError('CANCELLED', 'PDF 任务已取消')
    if not options:
        return
    cancel_check = options.get('cancelCheck')
    if callable(cancel_check) and cancel_check():
        raise DocumentToolError('CANCELLED', 'PDF 任务已取消')
    flag_file = options.get('cancelFlagFile')
    if isinstance(flag_file, (str, Path)) and str(flag_file).strip():
        if Path(flag_file).exists():
            raise DocumentToolError('CANCELLED', 'PDF 任务已取消')


def _load_pdf_lib():
    for name in ('pypdf', 'PyPDF2'):
        try:
            with py_warnings.catch_warnings():
                py_warnings.simplefilter('ignore', DeprecationWarning)
                mod = __import__(name)
            if hasattr(mod, 'PdfReader') and hasattr(mod, 'PdfWriter'):
                return mod, name
        except ImportError:
            continue
    raise DocumentToolError(
        'MISSING_DEPENDENCY',
        '缺少 PDF 处理依赖：请安装 pypdf（或 PyPDF2）',
        {'module': 'pdf', 'package': 'pypdf'},
    )


def _normalize_inputs(inputs: Any) -> list[Path]:
    if inputs is None:
        return []
    if isinstance(inputs, (str, Path)):
        inputs = [inputs]
    if not isinstance(inputs, (list, tuple)):
        raise DocumentToolError('INVALID_OPTIONS', 'inputs 必须是文件路径列表')
    return [Path(p) for p in inputs]


def _normalize_output(output: Any, *, required: bool) -> Path | None:
    if output is None:
        if required:
            raise DocumentToolError('INVALID_OUTPUT', '当前写入操作需要提供临时输出文件路径')
        return None
    if not required:
        raise DocumentToolError('INVALID_OUTPUT', '只读操作不应提供输出文件路径')
    out_path = Path(output)
    if out_path.exists():
        raise DocumentToolError('INVALID_OUTPUT', f'输出路径已存在，拒绝覆盖：{out_path.name}')
    return out_path


def _resolve_password(options: dict[str, Any], index: int, path: Path) -> str | None:
    passwords = options.get('passwords')
    if isinstance(passwords, list) and 0 <= index < len(passwords):
        val = passwords[index]
        return None if val is None else str(val)
    if isinstance(passwords, dict):
        for key in (path.name, str(index), index):
            if key in passwords and passwords[key] is not None:
                return str(passwords[key])
    if isinstance(passwords, str):
        return passwords
    pw = options.get('password')
    return None if pw is None else str(pw)


def _positive_int_option(options: dict[str, Any], key: str, default: int) -> int:
    val = options.get(key, default)
    if isinstance(val, bool) or not isinstance(val, (int, float)) or val <= 0:
        raise DocumentToolError('INVALID_OPTIONS', f'{key} 必须是正整数')
    return int(val)


def parse_page_spec(
    spec: Any,
    total_pages: int,
    *,
    skip_missing: bool = False,
) -> tuple[list[int], list[int]]:
    """Parse 1-based page selections such as '1-3,5', '2-', '-4', 'all', or [1, 3]."""
    if total_pages <= 0:
        raise DocumentToolError('FILE_CORRUPT', 'PDF 不包含任何页面', {'totalPages': total_pages})

    if spec is None:
        return list(range(1, total_pages + 1)), []

    requested: list[int] = []
    if isinstance(spec, str):
        cleaned = spec.strip()
        if not cleaned:
            raise DocumentToolError('INVALID_OPTIONS', 'pages 页段不能为空')
        if cleaned.lower() in ('all', '*'):
            return list(range(1, total_pages + 1)), []
        normalized = cleaned.replace('，', ',').replace('–', '-').replace('—', '-')
        for raw_token in normalized.split(','):
            token = raw_token.strip()
            if not token:
                raise DocumentToolError('INVALID_OPTIONS', f'无效的页段格式：{spec}')
            if '-' in token:
                parts = token.split('-')
                if len(parts) != 2:
                    raise DocumentToolError('INVALID_OPTIONS', f'无效的页段范围：{token}')
                left_s, right_s = parts[0].strip(), parts[1].strip()
                if not left_s:
                    raise DocumentToolError('INVALID_OPTIONS', f'无效的页段范围（起始页不可为空或负数）：{token}')
                try:
                    start = int(left_s)
                    end = total_pages if not right_s else int(right_s)
                except ValueError:
                    raise DocumentToolError('INVALID_OPTIONS', f'页码必须为整数：{token}')
                if start <= 0 or end <= 0 or start > end:
                    raise DocumentToolError('INVALID_OPTIONS', f'页段起止无效：{token}')
                if end - start > 100_000:
                    raise DocumentToolError('INVALID_OPTIONS', f'页段跨度过大：{token}')
                requested.extend(range(start, end + 1))
            else:
                try:
                    page_num = int(token)
                except ValueError:
                    raise DocumentToolError('INVALID_OPTIONS', f'页码必须为整数：{token}')
                if page_num <= 0:
                    raise DocumentToolError('INVALID_OPTIONS', f'页码必须从 1 开始：{token}')
                requested.append(page_num)
    elif isinstance(spec, (list, tuple)):
        if not spec:
            raise DocumentToolError('INVALID_OPTIONS', 'pages 页码列表不能为空')
        for item in spec:
            if isinstance(item, bool) or not isinstance(item, int) or item <= 0:
                raise DocumentToolError('INVALID_OPTIONS', f'页码必须是正整数：{item!r}')
            requested.append(item)
    elif isinstance(spec, int) and not isinstance(spec, bool):
        if spec <= 0:
            raise DocumentToolError('INVALID_OPTIONS', f'页码必须从 1 开始：{spec}')
        requested.append(spec)
    else:
        raise DocumentToolError('INVALID_OPTIONS', 'pages 参数类型无效，请传入页段字符串或整数列表')

    valid: list[int] = []
    missing: list[int] = []
    for p in requested:
        if p > total_pages:
            if p not in missing:
                missing.append(p)
        else:
            valid.append(p)

    if missing and not skip_missing:
        raise DocumentToolError(
            'PAGE_OUT_OF_RANGE',
            f'请求的页码超出范围：文档共 {total_pages} 页，缺少第 {", ".join(str(p) for p in missing)} 页',
            {'totalPages': total_pages, 'missingPages': missing, 'requested': requested},
        )
    if not valid:
        raise DocumentToolError(
            'PAGE_OUT_OF_RANGE',
            f'没有任何有效页码：文档共 {total_pages} 页',
            {'totalPages': total_pages, 'missingPages': missing},
        )
    return valid, missing


def _open_pdf(
    path: Path,
    options: dict[str, Any],
    *,
    input_index: int = 0,
    max_file_bytes: int | None = None,
):
    """Validate and open a PDF file safely, handling encryption, corruption, and size limits."""
    _check_cancelled(options)
    pdf_lib, lib_name = _load_pdf_lib()

    if not path.exists():
        raise DocumentToolError('FILE_NOT_FOUND', f'找不到 PDF 文件：{path.name}', {'file': path.name})
    if not path.is_file():
        raise DocumentToolError('FILE_CORRUPT', f'输入路径不是常规文件：{path.name}', {'file': path.name})

    size = path.stat().st_size
    if size <= 0:
        raise DocumentToolError('FILE_CORRUPT', f'PDF 文件为空：{path.name}', {'file': path.name})

    limit = max_file_bytes if max_file_bytes is not None else _positive_int_option(
        options, 'maxFileSizeBytes', DEFAULT_MAX_FILE_BYTES
    )
    if size > limit:
        raise DocumentToolError(
            'FILE_TOO_LARGE',
            f'PDF 文件过大（{size:,} 字节，超过限制 {limit:,} 字节）：{path.name}',
            {'file': path.name, 'sizeBytes': size, 'limitBytes': limit},
        )

    try:
        with path.open('rb') as fh:
            head = fh.read(1024)
    except OSError as exc:
        raise DocumentToolError('FILE_CORRUPT', f'无法读取 PDF 文件 {path.name}：{exc}', {'file': path.name})

    if b'%PDF-' not in head:
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'文件不是有效的 PDF（缺少 %PDF- 文件头）：{path.name}',
            {'file': path.name},
        )

    errors_mod = getattr(pdf_lib, 'errors', None)
    dep_error = getattr(errors_mod, 'DependencyError', ()) if errors_mod else ()
    wrong_pw_error = getattr(errors_mod, 'WrongPasswordError', ()) if errors_mod else ()
    not_dec_error = getattr(errors_mod, 'FileNotDecryptedError', ()) if errors_mod else ()

    try:
        reader = pdf_lib.PdfReader(str(path), strict=False)
    except Exception as exc:
        if dep_error and isinstance(exc, dep_error):
            raise DocumentToolError(
                'MISSING_DEPENDENCY',
                f'打开加密 PDF 需要额外加密依赖（cryptography）：{exc}',
                {'file': path.name, 'package': 'cryptography'},
            )
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'PDF 文件损坏或无法解析（{path.name}）：{exc}',
            {'file': path.name, 'reason': str(exc)},
        )

    was_encrypted = bool(getattr(reader, 'is_encrypted', False))
    decrypted_with_empty = False
    if was_encrypted:
        password = _resolve_password(options, input_index, path)
        try:
            if password is not None:
                res = reader.decrypt(password)
            else:
                res = reader.decrypt('')
                decrypted_with_empty = bool(res)
        except Exception as exc:
            if dep_error and isinstance(exc, dep_error):
                raise DocumentToolError(
                    'MISSING_DEPENDENCY',
                    f'解密 AES 加密 PDF 需要 cryptography 依赖：{exc}',
                    {'file': path.name, 'package': 'cryptography'},
                )
            if wrong_pw_error and isinstance(exc, wrong_pw_error):
                raise DocumentToolError(
                    'ENCRYPTED_FILE',
                    f'PDF 密码错误，无法解密：{path.name}',
                    {'file': path.name, 'passwordProvided': password is not None},
                )
            raise DocumentToolError(
                'ENCRYPTED_FILE',
                f'无法解密 PDF 文件 {path.name}：{exc}',
                {'file': path.name, 'passwordProvided': password is not None},
            )
        if not res:
            msg = (
                f'PDF 密码错误，无法解密：{path.name}'
                if password is not None
                else f'PDF 文件已加密，需要提供密码才能读取：{path.name}'
            )
            raise DocumentToolError(
                'ENCRYPTED_FILE',
                msg,
                {'file': path.name, 'passwordProvided': password is not None},
            )

    try:
        page_count = len(reader.pages)
    except Exception as exc:
        if not_dec_error and isinstance(exc, not_dec_error):
            raise DocumentToolError(
                'ENCRYPTED_FILE',
                f'PDF 文件仍处于加密状态：{path.name}',
                {'file': path.name},
            )
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'无法读取 PDF 页面目录（{path.name}）：{exc}',
            {'file': path.name, 'reason': str(exc)},
        )

    if page_count <= 0:
        raise DocumentToolError('FILE_CORRUPT', f'PDF 不包含任何页面：{path.name}', {'file': path.name})

    return reader, {
        'lib': lib_name,
        'sizeBytes': size,
        'pageCount': page_count,
        'isEncrypted': was_encrypted,
        'decryptedWithEmptyPassword': decrypted_with_empty,
    }


def _deref(obj: Any) -> Any:
    seen = 0
    while hasattr(obj, 'get_object') and seen < 12:
        nxt = obj.get_object()
        if nxt is obj:
            break
        obj = nxt
        seen += 1
    return obj


def _page_rotation(page: Any) -> int:
    try:
        rot = getattr(page, 'rotation', None)
        if rot is not None:
            return int(rot) % 360
    except Exception:
        pass
    node = page
    for _ in range(16):
        node = _deref(node)
        if not hasattr(node, 'get'):
            break
        val = node.get('/Rotate')
        if val is not None:
            try:
                return int(_deref(val)) % 360
            except Exception:
                return 0
        parent = node.get('/Parent')
        if parent is None:
            break
        node = parent
    return 0


def _page_dimensions(page: Any, rotation: int) -> tuple[float, float, float, float]:
    try:
        box = page.mediabox
        w = round(float(box.width), 2)
        h = round(float(box.height), 2)
    except Exception:
        w, h = 0.0, 0.0
    if rotation in (90, 270):
        return w, h, h, w
    return w, h, w, h


def _page_has_images(page: Any) -> bool:
    def _scan_resources(res: Any, depth: int) -> bool:
        if depth > 4:
            return False
        res = _deref(res)
        if not isinstance(res, dict):
            return False
        xobjs = _deref(res.get('/XObject'))
        if not isinstance(xobjs, dict):
            return False
        for obj_ref in xobjs.values():
            obj = _deref(obj_ref)
            if not hasattr(obj, 'get'):
                continue
            subtype = str(obj.get('/Subtype', ''))
            if subtype == '/Image':
                return True
            if subtype == '/Form':
                if _scan_resources(obj.get('/Resources'), depth + 1):
                    return True
        return False

    try:
        if _scan_resources(page.get('/Resources'), 0):
            return True
    except Exception:
        pass
    try:
        return len(getattr(page, 'images', [])) > 0
    except Exception:
        return False


def _inspect_page_fonts(page: Any) -> list[dict[str, Any]]:
    fonts_out: list[dict[str, Any]] = []
    res = _deref(page.get('/Resources')) if hasattr(page, 'get') else None
    if not isinstance(res, dict):
        return fonts_out
    font_dict = _deref(res.get('/Font'))
    if not isinstance(font_dict, dict):
        return fonts_out

    for _res_name, f_ref in font_dict.items():
        f_obj = _deref(f_ref)
        if not isinstance(f_obj, dict):
            continue
        subtype = str(f_obj.get('/Subtype', '')).lstrip('/')
        base_font = str(f_obj.get('/BaseFont', '')).lstrip('/')
        encoding = str(f_obj.get('/Encoding', '')).lstrip('/') if f_obj.get('/Encoding') is not None else ''
        has_to_unicode = f_obj.get('/ToUnicode') is not None
        embedded = False

        if subtype == 'Type0':
            descendants = _deref(f_obj.get('/DescendantFonts'))
            if isinstance(descendants, list) and descendants:
                cid_font = _deref(descendants[0])
                if isinstance(cid_font, dict):
                    fd = _deref(cid_font.get('/FontDescriptor'))
                    if isinstance(fd, dict):
                        embedded = any(k in fd for k in ('/FontFile', '/FontFile2', '/FontFile3'))
                    if not base_font:
                        base_font = str(cid_font.get('/BaseFont', '')).lstrip('/')
        else:
            fd = _deref(f_obj.get('/FontDescriptor'))
            if isinstance(fd, dict):
                embedded = any(k in fd for k in ('/FontFile', '/FontFile2', '/FontFile3'))

        fonts_out.append({
            'name': base_font or str(_res_name).lstrip('/'),
            'subtype': subtype or 'Unknown',
            'embedded': embedded,
            'encoding': encoding,
            'hasToUnicode': has_to_unicode,
        })
    return fonts_out


def _extract_page_text(page: Any, pdf_path: Path, page_index: int, has_fonts: bool) -> str:
    text = ''
    try:
        text = page.extract_text() or ''
    except Exception as exc:
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'提取第 {page_index + 1} 页文字失败（{pdf_path.name}）：{exc}',
            {'file': pdf_path.name, 'page': page_index + 1, 'reason': str(exc)},
        )

    if text.strip() or not has_fonts:
        return text

    # Fallback for complex CID/ToUnicode streams when pypdfium2 is locally available.
    try:
        import pypdfium2  # type: ignore

        doc = pypdfium2.PdfDocument(str(pdf_path))
        try:
            tp = doc[page_index].get_textpage()
            alt = tp.get_text_range() or ''
            if alt.strip():
                return alt
        finally:
            doc.close()
    except Exception:
        pass
    return text


def _read_metadata(reader: Any) -> dict[str, str]:
    meta: dict[str, str] = {}
    try:
        raw = reader.metadata or {}
        for key, label in (
            ('/Title', 'title'),
            ('/Author', 'author'),
            ('/Subject', 'subject'),
            ('/Creator', 'creator'),
            ('/Producer', 'producer'),
        ):
            val = raw.get(key)
            if val:
                meta[label] = str(val)
    except Exception:
        pass
    return meta


# ---------------------------------------------------------------------------
# Optional Local OCR Path (never uploads files, sanitized child environment)
# ---------------------------------------------------------------------------

def _tesseract_env(env: dict[str, str] | None = None, platform: str | None = None) -> dict[str, str]:
    src = os.environ if env is None else env
    plat = sys.platform if platform is None else platform
    out: dict[str, str] = {'LANG': 'C.UTF-8', 'OMP_THREAD_LIMIT': '1'}
    keys = ('PATH', 'LD_LIBRARY_PATH', 'TESSDATA_PREFIX')
    if plat == 'win32':
        keys = keys + _WINDOWS_ENV_KEYS
        lower_map = {k.lower(): v for k, v in src.items()}
        for k in keys:
            val = src.get(k) if k in src else lower_map.get(k.lower())
            if val is not None:
                out[k] = val
    else:
        for k in keys:
            val = src.get(k)
            if val is not None:
                out[k] = val
    return out


def _resolve_ocr_language(options: dict[str, Any]) -> str:
    raw = options.get('ocrLanguage') or options.get('language') or 'chi_sim+eng'
    if not isinstance(raw, str):
        raise DocumentToolError('INVALID_OPTIONS', 'OCR language 必须是字符串')
    s = raw.strip()
    lower = s.lower()
    mapping = {
        'zh': 'chi_sim+eng',
        'zh-cn': 'chi_sim+eng',
        'zh_cn': 'chi_sim+eng',
        'zh-hans': 'chi_sim+eng',
        'zh-en': 'chi_sim+eng',
        'zh-tw': 'chi_tra+eng',
        'zh-hant': 'chi_tra+eng',
        'en': 'eng',
        'en-us': 'eng',
        'en-gb': 'eng',
    }
    lang = mapping.get(lower, s)
    if not _OCR_LANG_RE.match(lang):
        raise DocumentToolError('INVALID_OPTIONS', f'无效的 OCR 语言标识：{raw}')
    return lang


def _probe_tesseract_langs() -> tuple[bool, set[str]]:
    global _TESSERACT_LANGS_CACHE
    if _TESSERACT_LANGS_CACHE is not None:
        return _TESSERACT_LANGS_CACHE
    if not shutil.which('tesseract'):
        _TESSERACT_LANGS_CACHE = (False, set())
        return _TESSERACT_LANGS_CACHE
    try:
        proc = subprocess.run(
            ['tesseract', '--list-langs'],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5.0,
            env=_tesseract_env(),
            check=False,
        )
        if proc.returncode != 0:
            _TESSERACT_LANGS_CACHE = (False, set())
            return _TESSERACT_LANGS_CACHE
        lines = [ln.strip() for ln in proc.stdout.decode('utf-8', errors='replace').splitlines()]
        langs = {ln for ln in lines[1:] if ln and _OCR_LANG_RE.match(ln)}
        _TESSERACT_LANGS_CACHE = (True, langs)
    except Exception:
        _TESSERACT_LANGS_CACHE = (False, set())
    return _TESSERACT_LANGS_CACHE


def _render_page_png(
    pdf_path: Path,
    page: Any,
    page_index: int,
    rotation: int,
    dpi: int,
    password: str | None = None,
) -> bytes | None:
    # 1. Preferred: pypdfium2 (in-memory, honors /Rotate cleanly)
    try:
        import pypdfium2  # type: ignore

        doc = pypdfium2.PdfDocument(str(pdf_path), password=password)
        try:
            pil_img = doc[page_index].render(scale=dpi / 72.0).to_pil()
            buf = io.BytesIO()
            pil_img.save(buf, format='PNG')
            return buf.getvalue()
        finally:
            doc.close()
    except Exception:
        pass

    # 2. Secondary: pdftoppm CLI
    if shutil.which('pdftoppm'):
        with tempfile.TemporaryDirectory(prefix='skydive-pdf-ocr-') as tmp:
            prefix = str(Path(tmp) / 'page')
            cmd = [
                'pdftoppm',
                '-png',
                '-r',
                str(dpi),
                '-f',
                str(page_index + 1),
                '-l',
                str(page_index + 1),
                '-singlefile',
            ]
            if password:
                cmd.extend(['-upw', password])
            cmd.extend([str(pdf_path), prefix])
            try:
                proc = subprocess.run(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=20.0,
                    check=False,
                )
                out_png = Path(prefix + '.png')
                if proc.returncode == 0 and out_png.is_file():
                    return out_png.read_bytes()
            except Exception:
                pass

    # 3. Minimal-env fallback: extract embedded raster image via pypdf + Pillow
    try:
        from PIL import Image  # type: ignore

        imgs = list(getattr(page, 'images', []))
        if imgs:
            # Pick the largest raster image on the scanned page
            largest = max(imgs, key=lambda im: len(getattr(im, 'data', b'')))
            img = Image.open(io.BytesIO(largest.data))
            if rotation in (90, 180, 270):
                # PDF /Rotate is clockwise; PIL.rotate is counter-clockwise.
                img = img.rotate(-rotation, expand=True)
            buf = io.BytesIO()
            img.convert('RGB').save(buf, format='PNG')
            return buf.getvalue()
    except Exception:
        pass

    return None


def _clean_ocr_text(text: str) -> str:
    lines = [_SPACE_BETWEEN_CJK.sub('', ln).strip() for ln in text.splitlines()]
    return '\n'.join(ln for ln in lines if ln).strip()


def _run_local_ocr(
    pdf_path: Path,
    page: Any,
    page_index: int,
    rotation: int,
    options: dict[str, Any],
    password: str | None,
    warnings: list[str],
    warned_keys: set[str],
) -> tuple[str | None, str | None, str]:
    """Run local OCR on a single page.

    Returns (text_or_none, used_lang_or_none, status_code).
    """
    _check_cancelled(options)
    requested_lang = _resolve_ocr_language(options)
    dpi = _positive_int_option(options, 'ocrDpi', DEFAULT_OCR_DPI)
    custom_runner = options.get('ocrRunner')

    png_bytes = _render_page_png(pdf_path, page, page_index, rotation, dpi, password=password)
    if png_bytes is None:
        if custom_runner is None:
            key = 'ocr_render_unavailable'
            if key not in warned_keys:
                warned_keys.add(key)
                warnings.append('本地 PDF 页面渲染不可用（缺少 pypdfium2/pdftoppm/Pillow），无法执行扫描页 OCR。')
            return None, None, 'unrecognized_ocr_unavailable'
        png_bytes = b''

    if callable(custom_runner):
        try:
            raw = custom_runner(png_bytes, page_index + 1, requested_lang)
        except DocumentToolError:
            raise
        except Exception as exc:
            warnings.append(f'第 {page_index + 1} 页自定义本地 OCR 失败：{exc}')
            return None, requested_lang, 'unrecognized_ocr_unavailable'
        cleaned = _clean_ocr_text(str(raw or ''))
        if cleaned:
            return cleaned, requested_lang, 'ocr'
        return None, requested_lang, 'unrecognized_scanned'

    has_tess, avail_langs = _probe_tesseract_langs()
    if not has_tess:
        key = 'tesseract_missing'
        if key not in warned_keys:
            warned_keys.add(key)
            warnings.append('本地 OCR 不可用（未检测到 tesseract），扫描页已标记为未识别。')
        return None, None, 'unrecognized_ocr_unavailable'

    req_parts = [part for part in requested_lang.split('+') if part]
    missing_parts = [p for p in req_parts if p not in avail_langs]
    usable_parts = [p for p in req_parts if p in avail_langs]

    if not usable_parts:
        key = f'tesseract_lang_missing:{requested_lang}'
        if key not in warned_keys:
            warned_keys.add(key)
            warnings.append(
                f'本地 Tesseract 缺少语言包（需要 {requested_lang}，本机仅有 {", ".join(sorted(avail_langs)) or "无"}），扫描页未识别。'
            )
        return None, None, 'unrecognized_ocr_unavailable'

    used_lang = '+'.join(usable_parts)
    if missing_parts:
        key = f'tesseract_lang_fallback:{requested_lang}'
        if key not in warned_keys:
            warned_keys.add(key)
            warnings.append(
                f'本地 Tesseract 缺少语言包 {", ".join(missing_parts)}，已降级使用 {used_lang}（部分字符可能无法识别）。'
            )

    timeout_s = float(options.get('ocrTimeoutSeconds', DEFAULT_OCR_TIMEOUT_S))
    try:
        proc = subprocess.run(
            ['tesseract', 'stdin', 'stdout', '-l', used_lang, '--psm', '3'],
            input=png_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout_s,
            env=_tesseract_env(),
            check=False,
        )
    except subprocess.TimeoutExpired:
        warnings.append(f'第 {page_index + 1} 页本地 OCR 超时，已标记为未识别。')
        return None, used_lang, 'unrecognized_ocr_unavailable'
    except OSError as exc:
        warnings.append(f'第 {page_index + 1} 页调用本地 tesseract 失败：{exc}')
        return None, used_lang, 'unrecognized_ocr_unavailable'

    if proc.returncode != 0:
        err_msg = proc.stderr.decode('utf-8', errors='replace').strip().splitlines()
        detail = err_msg[-1] if err_msg else f'exit {proc.returncode}'
        warnings.append(f'第 {page_index + 1} 页本地 OCR 执行失败：{detail}')
        return None, used_lang, 'unrecognized_ocr_unavailable'

    cleaned = _clean_ocr_text(proc.stdout.decode('utf-8', errors='replace'))
    if cleaned:
        return cleaned, used_lang, 'ocr'
    return None, used_lang, 'unrecognized_scanned'


# ---------------------------------------------------------------------------
# Pure-Python SFNT Font Inspector (OS/2 fsType + cmap glyph coverage + TTC)
# ---------------------------------------------------------------------------

def _sfnt_subfont_offsets(data: bytes) -> list[int]:
    if len(data) < 12:
        raise ValueError('font file too short')
    tag = data[:4]
    if tag == b'ttcf':
        num_fonts = struct.unpack_from('>I', data, 8)[0]
        if num_fonts == 0 or 12 + num_fonts * 4 > len(data):
            raise ValueError('invalid TTC header')
        return list(struct.unpack_from(f'>{num_fonts}I', data, 12))
    if tag in (b'\x00\x01\x00\x00', b'true', b'OTTO'):
        return [0]
    raise ValueError(f'unsupported SFNT signature: {tag!r}')


def _sfnt_tables(data: bytes, offset: int) -> tuple[bytes, dict[bytes, tuple[int, int, int]]]:
    sfnt_ver = data[offset : offset + 4]
    num_tables = struct.unpack_from('>H', data, offset + 4)[0]
    tables: dict[bytes, tuple[int, int, int]] = {}
    pos = offset + 12
    for _ in range(num_tables):
        t_tag, checksum, t_off, t_len = struct.unpack_from('>4sIII', data, pos)
        tables[t_tag] = (t_off, t_len, checksum)
        pos += 16
    return sfnt_ver, tables


def _extract_sfnt_ttf_bytes(data: bytes, offset: int) -> bytes:
    """Extract a standalone single-font TTF byte stream from a TTC (or return TTF as-is)."""
    if offset == 0 and data[:4] != b'ttcf':
        return data
    sfnt_ver, tables = _sfnt_tables(data, offset)
    num_tables = len(tables)
    entry_selector = 0
    search_range = 16
    while search_range * 2 <= num_tables * 16:
        search_range *= 2
        entry_selector += 1
    range_shift = num_tables * 16 - search_range

    header = bytearray(struct.pack('>4sHHHH', sfnt_ver, num_tables, search_range, entry_selector, range_shift))
    directory = bytearray()
    body = bytearray()
    base_offset = 12 + num_tables * 16

    for tag in sorted(tables.keys()):
        t_off, t_len, checksum = tables[tag]
        new_off = base_offset + len(body)
        directory.extend(struct.pack('>4sIII', tag, checksum, new_off, t_len))
        chunk = data[t_off : t_off + t_len]
        body.extend(chunk)
        pad = (-len(chunk)) % 4
        if pad:
            body.extend(b'\x00' * pad)

    return bytes(header + directory + body)


def _parse_sfnt_name(data: bytes, tables: dict[bytes, tuple[int, int, int]]) -> tuple[str, str]:
    if b'name' not in tables:
        return '', ''
    t_off, t_len, _ = tables[b'name']
    count, str_off = struct.unpack_from('>HH', data, t_off + 2)
    storage = t_off + str_off
    ps_name = ''
    family_name = ''
    rec_pos = t_off + 6
    for _ in range(count):
        plat, enc, lang, name_id, length, offset = struct.unpack_from('>HHHHHH', data, rec_pos)
        rec_pos += 12
        if name_id not in (1, 6):
            continue
        raw = data[storage + offset : storage + offset + length]
        try:
            if plat in (0, 3):
                val = raw.decode('utf-16-be', errors='ignore').strip()
            elif plat == 1 and enc == 0:
                val = raw.decode('latin-1', errors='ignore').strip()
            else:
                continue
        except Exception:
            continue
        if not val:
            continue
        if name_id == 6 and (not ps_name or plat == 3):
            ps_name = val
        elif name_id == 1 and (not family_name or plat == 3):
            family_name = val
    return ps_name, family_name


def _parse_sfnt_cmap(data: bytes, tables: dict[bytes, tuple[int, int, int]]) -> dict[int, int]:
    if b'cmap' not in tables:
        return {}
    t_off, _, _ = tables[b'cmap']
    num_sub = struct.unpack_from('>H', data, t_off + 2)[0]
    subtables: list[tuple[int, int, int]] = []
    pos = t_off + 4
    for _ in range(num_sub):
        plat, enc, sub_off = struct.unpack_from('>HHI', data, pos)
        subtables.append((plat, enc, t_off + sub_off))
        pos += 8

    # Prefer Unicode full repertoire (format 12), then BMP Unicode (format 4).
    fmt12_off = None
    fmt4_off = None
    for plat, enc, abs_off in subtables:
        fmt = struct.unpack_from('>H', data, abs_off)[0]
        if fmt == 12 and (plat == 0 or (plat == 3 and enc == 10)):
            fmt12_off = abs_off
            break
        if fmt == 4 and (plat == 0 or (plat == 3 and enc == 1)) and fmt4_off is None:
            fmt4_off = abs_off

    mapping: dict[int, int] = {}
    if fmt12_off is not None:
        n_groups = struct.unpack_from('>I', data, fmt12_off + 12)[0]
        gpos = fmt12_off + 16
        for _ in range(n_groups):
            start_cp, end_cp, start_gid = struct.unpack_from('>III', data, gpos)
            gpos += 12
            if end_cp - start_cp > 200_000:
                continue
            for cp in range(start_cp, end_cp + 1):
                mapping[cp] = start_gid + (cp - start_cp)
        return mapping

    if fmt4_off is not None:
        seg_count_x2 = struct.unpack_from('>H', data, fmt4_off + 6)[0]
        seg_count = seg_count_x2 // 2
        end_codes_off = fmt4_off + 14
        start_codes_off = end_codes_off + seg_count_x2 + 2
        id_delta_off = start_codes_off + seg_count_x2
        id_range_off = id_delta_off + seg_count_x2
        for i in range(seg_count):
            end_c = struct.unpack_from('>H', data, end_codes_off + i * 2)[0]
            start_c = struct.unpack_from('>H', data, start_codes_off + i * 2)[0]
            delta = struct.unpack_from('>h', data, id_delta_off + i * 2)[0]
            ro_pos = id_range_off + i * 2
            ro = struct.unpack_from('>H', data, ro_pos)[0]
            if start_c == 0xFFFF and end_c == 0xFFFF:
                break
            for cp in range(start_c, end_c + 1):
                if ro == 0:
                    gid = (cp + delta) & 0xFFFF
                else:
                    glyph_addr = ro_pos + ro + (cp - start_c) * 2
                    if glyph_addr + 2 > len(data):
                        gid = 0
                    else:
                        g_idx = struct.unpack_from('>H', data, glyph_addr)[0]
                        gid = ((g_idx + delta) & 0xFFFF) if g_idx != 0 else 0
                if gid != 0:
                    mapping[cp] = gid
    return mapping


def _parse_sfnt_metrics(data: bytes, tables: dict[bytes, tuple[int, int, int]]) -> dict[str, Any]:
    head_off = tables[b'head'][0]
    units_per_em = struct.unpack_from('>H', data, head_off + 18)[0]
    x_min, y_min, x_max, y_max = struct.unpack_from('>hhhh', data, head_off + 36)

    hhea_off = tables[b'hhea'][0]
    ascent, descent = struct.unpack_from('>hh', data, hhea_off + 4)
    num_hmetrics = struct.unpack_from('>H', data, hhea_off + 34)[0]

    maxp_off = tables[b'maxp'][0]
    num_glyphs = struct.unpack_from('>H', data, maxp_off + 4)[0]

    hmtx_off = tables[b'hmtx'][0]
    widths: list[int] = []
    last_w = units_per_em
    for i in range(num_hmetrics):
        adv_w = struct.unpack_from('>H', data, hmtx_off + i * 4)[0]
        widths.append(adv_w)
        last_w = adv_w
    if num_glyphs > num_hmetrics:
        widths.extend([last_w] * (num_glyphs - num_hmetrics))

    scale = 1000.0 / float(units_per_em or 1000)
    return {
        'unitsPerEm': units_per_em,
        'bbox': [round(x_min * scale), round(y_min * scale), round(x_max * scale), round(y_max * scale)],
        'ascent': round(ascent * scale),
        'descent': round(descent * scale),
        'capHeight': round(ascent * 0.72 * scale),
        'widths': widths,
        'scale': scale,
    }


def inspect_local_font(font_path: Path, subfont_index: int = 0) -> dict[str, Any]:
    """Inspect a local TTF/TTC font for TrueType outline support, OS/2 fsType permissions, and cmap."""
    data = font_path.read_bytes()
    offsets = _sfnt_subfont_offsets(data)
    if subfont_index < 0 or subfont_index >= len(offsets):
        raise DocumentToolError(
            'FONT_UNAVAILABLE',
            f'字体索引越界：{font_path.name}[{subfont_index}]（共 {len(offsets)} 个子字体）',
            {'fontPath': str(font_path), 'subfontIndex': subfont_index, 'subfontCount': len(offsets)},
        )
    offset = offsets[subfont_index]
    _ver, tables = _sfnt_tables(data, offset)
    has_glyf = b'glyf' in tables and b'loca' in tables
    ps_name, family_name = _parse_sfnt_name(data, tables)

    fs_type = 0
    if b'OS/2' in tables:
        os2_off = tables[b'OS/2'][0]
        fs_type = struct.unpack_from('>H', data, os2_off + 8)[0]

    perm_bits = fs_type & 0x000F
    no_subset = bool(fs_type & 0x0100)
    bitmap_only = bool(fs_type & 0x0200)

    # OpenType spec: 0x0002 alone is Restricted License embedding (must not embed).
    if bitmap_only:
        embeddable = False
        policy = 'bitmap-only'
    elif perm_bits == 0x0002:
        embeddable = False
        policy = 'restricted'
    elif perm_bits & 0x0008:
        embeddable = True
        policy = 'editable'
    elif perm_bits & 0x0004:
        embeddable = True
        policy = 'preview-print'
    elif perm_bits == 0x0000:
        embeddable = True
        policy = 'installable'
    else:
        embeddable = False
        policy = f'unknown({fs_type:#06x})'

    cmap = _parse_sfnt_cmap(data, tables)
    return {
        'path': font_path,
        'subfontIndex': subfont_index,
        'subfontCount': len(offsets),
        'postScriptName': re.sub(r'[^A-Za-z0-9_+-]', '', ps_name or family_name or font_path.stem),
        'familyName': family_name or ps_name or font_path.stem,
        'hasTrueTypeOutlines': has_glyf,
        'fsType': fs_type,
        'embeddingPolicy': policy,
        'embeddable': embeddable and has_glyf,
        'noSubset': no_subset,
        'cmap': cmap,
        'rawBytes': data,
        'subfontOffset': offset,
        'tables': tables,
    }


def _default_font_candidates(language: str) -> list[tuple[Path, int | None]]:
    """Return ordered local embeddable CJK+Latin TrueType font candidates per platform."""
    is_zh = language.lower().startswith('zh')
    if sys.platform == 'darwin':
        # Prefer STHeitiSC (fsType=0x0000 installable) and Arial Unicode (fsType=0x0008 editable).
        sc_idx = 1 if is_zh else 0
        return [
            (Path('/System/Library/Fonts/STHeiti Light.ttc'), sc_idx),
            (Path('/System/Library/Fonts/STHeiti Medium.ttc'), sc_idx),
            (Path('/System/Library/Fonts/Supplemental/Arial Unicode.ttf'), 0),
            (Path('/Library/Fonts/Arial Unicode.ttf'), 0),
            (Path('/System/Library/Fonts/Supplemental/Songti.ttc'), 1),
            (Path('/System/Library/Fonts/Supplemental/Arial.ttf'), 0),
        ]
    if sys.platform == 'win32':
        win_fonts = Path(os.environ.get('WINDIR', 'C:\\Windows')) / 'Fonts'
        return [
            (win_fonts / 'msyh.ttc', 0),
            (win_fonts / 'simhei.ttf', 0),
            (win_fonts / 'simsun.ttc', 0),
            (win_fonts / 'Deng.ttf', 0),
            (win_fonts / 'arial.ttf', 0),
        ]
    return [
        (Path('/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc'), 0),
        (Path('/usr/share/fonts/truetype/wqy/wqy-microhei.ttc'), 0),
        (Path('/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf'), 0),
        (Path('/usr/share/fonts/truetype/arphic/uming.ttc'), 0),
        (Path('/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc'), 0),
        (Path('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'), 0),
    ]


def _missing_glyphs(text: str, cmap: dict[int, int]) -> list[str]:
    missing: list[str] = []
    seen: set[int] = set()
    for ch in text:
        cp = ord(ch)
        if cp in seen or ch in ('\n', '\r', '\t'):
            continue
        seen.add(cp)
        if cp not in cmap:
            missing.append(ch)
    return missing


def resolve_embeddable_font(
    required_text: str,
    options: dict[str, Any],
    warnings: list[str],
) -> dict[str, Any]:
    """Select and validate a local font with embedding rights and glyph coverage."""
    strict_glyphs = bool(options.get('strictGlyphs', True))
    language = str(options.get('language') or 'zh-CN')
    explicit_path = options.get('fontPath')

    if explicit_path is not None:
        font_path = Path(str(explicit_path))
        if not font_path.is_file():
            raise DocumentToolError(
                'FONT_UNAVAILABLE',
                f'指定的本地字体文件不存在：{font_path}',
                {'fontPath': str(font_path)},
            )
        sub_idx = int(options.get('fontIndex', 0))
        info = inspect_local_font(font_path, sub_idx)
        if not info['hasTrueTypeOutlines']:
            raise DocumentToolError(
                'FONT_NOT_EMBEDDABLE',
                f'字体不包含可嵌入的 TrueType 轮廓（glyf）：{font_path.name}[{sub_idx}]',
                {'font': info['postScriptName'], 'fontPath': str(font_path), 'subfontIndex': sub_idx},
            )
        if not info['embeddable']:
            raise DocumentToolError(
                'FONT_NOT_EMBEDDABLE',
                f'字体许可禁止嵌入（fsType={info["fsType"]:#06x}, policy={info["embeddingPolicy"]}）：{info["postScriptName"]}',
                {
                    'font': info['postScriptName'],
                    'fsType': info['fsType'],
                    'embeddingPolicy': info['embeddingPolicy'],
                    'fontPath': str(font_path),
                    'subfontIndex': sub_idx,
                },
            )
        missing = _missing_glyphs(required_text, info['cmap'])
        if missing:
            if strict_glyphs:
                raise DocumentToolError(
                    'FONT_GLYPH_MISSING',
                    f'字体 {info["postScriptName"]} 缺少 {len(missing)} 个字符的字形：{"".join(missing[:20])}',
                    {'font': info['postScriptName'], 'missingChars': missing[:50], 'missingCount': len(missing)},
                )
            warnings.append(
                f'字体 {info["postScriptName"]} 缺少 {len(missing)} 个字形（示例：{"".join(missing[:12])}），已按非严格模式继续。'
            )
        info['missingChars'] = missing
        return info

    raw_candidates = options.get('fontCandidates')
    candidates: list[tuple[Path, int | None]] = []
    if isinstance(raw_candidates, list) and raw_candidates:
        for item in raw_candidates:
            if isinstance(item, dict):
                candidates.append((Path(str(item['path'])), item.get('index')))
            else:
                candidates.append((Path(str(item)), None))
    else:
        candidates = _default_font_candidates(language)

    best_partial: dict[str, Any] | None = None
    best_missing_count = 10**9
    checked: list[dict[str, Any]] = []

    for cand_path, preferred_idx in candidates:
        if not cand_path.is_file():
            continue
        try:
            probe0 = inspect_local_font(cand_path, 0)
        except Exception:
            continue
        sub_indices: list[int] = []
        if preferred_idx is not None and 0 <= preferred_idx < probe0['subfontCount']:
            sub_indices.append(preferred_idx)
        for i in range(probe0['subfontCount']):
            if i not in sub_indices:
                sub_indices.append(i)

        for idx in sub_indices:
            try:
                info = probe0 if idx == 0 else inspect_local_font(cand_path, idx)
            except Exception:
                continue
            checked.append({
                'path': str(cand_path),
                'index': idx,
                'name': info['postScriptName'],
                'embeddable': info['embeddable'],
                'policy': info['embeddingPolicy'],
            })
            if not info['embeddable']:
                continue
            missing = _missing_glyphs(required_text, info['cmap'])
            info['missingChars'] = missing
            if not missing:
                return info
            if len(missing) < best_missing_count:
                best_missing_count = len(missing)
                best_partial = info

    if best_partial is not None and not strict_glyphs:
        missing = best_partial['missingChars']
        warnings.append(
            f'未找到覆盖全部字符的本地可嵌入字体，已选用 {best_partial["postScriptName"]}（缺少 {len(missing)} 字：{"".join(missing[:12])}）。'
        )
        return best_partial

    if best_partial is not None:
        missing = best_partial['missingChars']
        raise DocumentToolError(
            'FONT_GLYPH_MISSING',
            f'本地可嵌入字体无法覆盖全部文本字形（最佳候选 {best_partial["postScriptName"]} 仍缺少 {len(missing)} 字：{"".join(missing[:20])}）',
            {'font': best_partial['postScriptName'], 'missingChars': missing[:50], 'missingCount': len(missing)},
        )

    raise DocumentToolError(
        'FONT_UNAVAILABLE',
        '未找到有权嵌入且包含 TrueType 轮廓的本地字体，请通过 options.fontPath 指定可嵌入字体。',
        {'checked': checked[:20]},
    )


# ---------------------------------------------------------------------------
# Report Layout & Embedded TrueType PDF Writer (ReportLab + Built-in Fallback)
# ---------------------------------------------------------------------------

def _parse_report_blocks(inputs: list[Path], options: dict[str, Any]) -> dict[str, Any]:
    title = str(options.get('title') or '').strip()
    subtitle = str(options.get('subtitle') or '').strip()
    author = str(options.get('author') or '').strip()
    language = str(options.get('language') or 'zh-CN').strip()

    blocks: list[dict[str, Any]] = []
    raw_text = options.get('text')
    if raw_text is None and inputs:
        parts = []
        for p in inputs:
            if p.suffix.lower() in ('.txt', '.md', '.markdown', '.json'):
                parts.append(p.read_text(encoding='utf-8'))
        if parts:
            raw_text = '\n\n'.join(parts)

    if isinstance(raw_text, str) and raw_text.strip():
        for raw_line in raw_text.splitlines():
            line = raw_line.rstrip()
            stripped = line.strip()
            if not stripped:
                blocks.append({'kind': 'spacer'})
            elif stripped.startswith('# ') and not title:
                title = stripped[2:].strip()
            elif stripped.startswith('## '):
                blocks.append({'kind': 'heading', 'text': stripped[3:].strip()})
            elif stripped.startswith('# '):
                blocks.append({'kind': 'heading', 'text': stripped[2:].strip()})
            elif stripped.startswith(('- ', '* ', '• ')):
                blocks.append({'kind': 'bullet', 'text': stripped[2:].strip()})
            else:
                blocks.append({'kind': 'paragraph', 'text': stripped})

    sections = options.get('sections')
    if isinstance(sections, list):
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            heading = str(sec.get('heading') or sec.get('title') or '').strip()
            if heading:
                blocks.append({'kind': 'heading', 'text': heading})
            body = sec.get('text') or sec.get('body')
            if isinstance(body, str) and body.strip():
                for para in body.splitlines():
                    if para.strip():
                        blocks.append({'kind': 'paragraph', 'text': para.strip()})
            for para in sec.get('paragraphs') or []:
                s = str(para).strip()
                if s:
                    blocks.append({'kind': 'paragraph', 'text': s})
            for bullet in sec.get('bullets') or []:
                s = str(bullet).strip()
                if s:
                    blocks.append({'kind': 'bullet', 'text': s})
            table = sec.get('table')
            if isinstance(table, dict):
                headers = [str(c) for c in (table.get('headers') or [])]
                rows = [[str(c) for c in row] for row in (table.get('rows') or []) if isinstance(row, (list, tuple))]
                if headers or rows:
                    blocks.append({'kind': 'table', 'headers': headers, 'rows': rows})

    if not title and not blocks:
        raise DocumentToolError('INVALID_OPTIONS', 'export 操作需要提供 title、text 或 sections 内容')

    return {
        'title': title,
        'subtitle': subtitle,
        'author': author,
        'language': language,
        'blocks': blocks,
    }


def _collect_report_text(doc: dict[str, Any], include_page_numbers: bool) -> str:
    pieces: list[str] = []
    if doc['title']:
        pieces.append(doc['title'])
    if doc['subtitle']:
        pieces.append(doc['subtitle'])
    for blk in doc['blocks']:
        kind = blk['kind']
        if kind in ('heading', 'paragraph', 'bullet'):
            pieces.append(blk['text'])
            if kind == 'bullet':
                pieces.append('• ')
        elif kind == 'table':
            pieces.extend(blk.get('headers', []))
            for row in blk.get('rows', []):
                pieces.extend(row)
    if include_page_numbers:
        if doc['language'].lower().startswith('zh'):
            pieces.append('第 0123456789 / 页')
        else:
            pieces.append('Page 0123456789 /')
    return '\n'.join(pieces)


def _char_width_pt(ch: str, font_size: float, cmap: dict[int, int], widths: list[int], scale: float) -> float:
    gid = cmap.get(ord(ch), 0)
    raw_w = widths[gid] if gid < len(widths) else (widths[-1] if widths else 1000)
    return raw_w * scale * font_size / 1000.0


def _wrap_text_lines(
    text: str,
    max_width: float,
    font_size: float,
    cmap: dict[int, int],
    widths: list[int],
    scale: float,
) -> list[str]:
    """Wrap mixed Chinese/English text accurately using real glyph advance widths."""
    if not text:
        return ['']
    lines: list[str] = []
    current = ''
    current_w = 0.0
    last_space_idx = -1

    for ch in text:
        if ch == '\t':
            ch = ' '
        w = _char_width_pt(ch, font_size, cmap, widths, scale)
        if current and current_w + w > max_width:
            if ch in _LINE_START_FORBIDDEN and len(current) > 1:
                # Keep closing punctuation with previous character if possible.
                lines.append(current + ch)
                current = ''
                current_w = 0.0
                last_space_idx = -1
                continue
            if last_space_idx > 0 and ch.isascii() and not ch.isspace():
                lines.append(current[:last_space_idx].rstrip())
                tail = current[last_space_idx + 1 :] + ch
                current = tail
                current_w = sum(_char_width_pt(c, font_size, cmap, widths, scale) for c in current)
                last_space_idx = current.rfind(' ')
                continue
            lines.append(current.rstrip())
            current = '' if ch == ' ' else ch
            current_w = 0.0 if ch == ' ' else w
            last_space_idx = -1
            continue
        if ch == ' ':
            last_space_idx = len(current)
        current += ch
        current_w += w

    if current or not lines:
        lines.append(current.rstrip())
    return lines


def _layout_report_pages(
    doc: dict[str, Any],
    page_w: float,
    page_h: float,
    font_size: float,
    cmap: dict[int, int],
    widths: list[int],
    scale: float,
    include_page_numbers: bool,
) -> list[list[dict[str, Any]]]:
    """Lay out report blocks into positioned drawing commands across one or more pages."""
    margin_x = 54.0
    margin_top = 56.0
    margin_bottom = 54.0
    content_w = page_w - 2 * margin_x

    pages: list[list[dict[str, Any]]] = [[]]
    y = page_h - margin_top

    def new_page() -> None:
        nonlocal y
        pages.append([])
        y = page_h - margin_top

    def ensure_space(height: float) -> None:
        if y - height < margin_bottom and pages[-1]:
            new_page()

    if doc['title']:
        title_size = round(font_size * 1.65, 2)
        title_lh = title_size * 1.35
        for ln in _wrap_text_lines(doc['title'], content_w, title_size, cmap, widths, scale):
            ensure_space(title_lh)
            pages[-1].append({'op': 'text', 'x': margin_x, 'y': y - title_size, 'size': title_size, 'text': ln})
            y -= title_lh
        if doc['subtitle']:
            sub_size = round(font_size * 1.05, 2)
            sub_lh = sub_size * 1.4
            for ln in _wrap_text_lines(doc['subtitle'], content_w, sub_size, cmap, widths, scale):
                ensure_space(sub_lh)
                pages[-1].append({
                    'op': 'text',
                    'x': margin_x,
                    'y': y - sub_size,
                    'size': sub_size,
                    'text': ln,
                    'gray': 0.35,
                })
                y -= sub_lh
        y -= 4.0
        pages[-1].append({'op': 'rule', 'x1': margin_x, 'x2': page_w - margin_x, 'y': y})
        y -= 14.0

    body_lh = round(font_size * 1.55, 2)
    head_size = round(font_size * 1.25, 2)
    head_lh = round(head_size * 1.45, 2)

    for blk in doc['blocks']:
        kind = blk['kind']
        if kind == 'spacer':
            y -= body_lh * 0.45
            continue
        if kind == 'heading':
            y -= 6.0
            wrapped = _wrap_text_lines(blk['text'], content_w, head_size, cmap, widths, scale)
            ensure_space(head_lh * len(wrapped) + body_lh)
            for ln in wrapped:
                pages[-1].append({'op': 'text', 'x': margin_x, 'y': y - head_size, 'size': head_size, 'text': ln})
                y -= head_lh
            y -= 2.0
        elif kind == 'paragraph':
            for ln in _wrap_text_lines(blk['text'], content_w, font_size, cmap, widths, scale):
                ensure_space(body_lh)
                pages[-1].append({'op': 'text', 'x': margin_x, 'y': y - font_size, 'size': font_size, 'text': ln})
                y -= body_lh
            y -= body_lh * 0.3
        elif kind == 'bullet':
            indent = 16.0
            bullet_lines = _wrap_text_lines(blk['text'], content_w - indent, font_size, cmap, widths, scale)
            for idx, ln in enumerate(bullet_lines):
                ensure_space(body_lh)
                if idx == 0:
                    pages[-1].append({
                        'op': 'text',
                        'x': margin_x + 4.0,
                        'y': y - font_size,
                        'size': font_size,
                        'text': '•',
                    })
                pages[-1].append({
                    'op': 'text',
                    'x': margin_x + indent,
                    'y': y - font_size,
                    'size': font_size,
                    'text': ln,
                })
                y -= body_lh
        elif kind == 'table':
            headers = blk.get('headers') or []
            rows = blk.get('rows') or []
            all_rows = ([headers] if headers else []) + rows
            if not all_rows:
                continue
            col_count = max(len(r) for r in all_rows)
            col_w = content_w / float(max(1, col_count))
            cell_pad = 5.0
            cell_size = max(9.0, round(font_size * 0.92, 2))
            cell_lh = round(cell_size * 1.4, 2)
            for r_idx, row in enumerate(all_rows):
                wrapped_cells = [
                    _wrap_text_lines(
                        row[c] if c < len(row) else '',
                        max(24.0, col_w - 2 * cell_pad),
                        cell_size,
                        cmap,
                        widths,
                        scale,
                    )
                    for c in range(col_count)
                ]
                max_lines = max(len(wc) for wc in wrapped_cells)
                row_h = max_lines * cell_lh + cell_pad * 1.6
                ensure_space(row_h)
                row_top = y
                row_bottom = y - row_h
                if headers and r_idx == 0:
                    pages[-1].append({
                        'op': 'rect',
                        'x': margin_x,
                        'y': row_bottom,
                        'w': content_w,
                        'h': row_h,
                        'fill': 0.93,
                    })
                pages[-1].append({'op': 'rule', 'x1': margin_x, 'x2': page_w - margin_x, 'y': row_top})
                pages[-1].append({'op': 'rule', 'x1': margin_x, 'x2': page_w - margin_x, 'y': row_bottom})
                for c in range(col_count):
                    cx = margin_x + c * col_w + cell_pad
                    cy = row_top - cell_pad * 0.8
                    for ln in wrapped_cells[c]:
                        pages[-1].append({
                            'op': 'text',
                            'x': cx,
                            'y': cy - cell_size,
                            'size': cell_size,
                            'text': ln,
                        })
                        cy -= cell_lh
                y = row_bottom
            y -= body_lh * 0.4

    if include_page_numbers:
        total = len(pages)
        is_zh = doc['language'].lower().startswith('zh')
        footer_size = max(8.5, round(font_size * 0.85, 2))
        for idx, ops in enumerate(pages, start=1):
            label = f'第 {idx} / {total} 页' if is_zh else f'Page {idx} / {total}'
            label_w = sum(_char_width_pt(c, footer_size, cmap, widths, scale) for c in label)
            ops.append({
                'op': 'text',
                'x': page_w - margin_x - label_w,
                'y': 26.0,
                'size': footer_size,
                'text': label,
                'gray': 0.45,
            })

    return pages


def _build_tounicode_cmap(gid_to_cp: dict[int, int]) -> bytes:
    header = [
        '/CIDInit /ProcSet findresource begin',
        '12 dict begin',
        'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /Adobe-Identity-UCS def',
        '/CMapType 2 def',
        '1 begincodespacerange',
        '<0000> <FFFF>',
        'endcodespacerange',
    ]
    items = sorted(gid_to_cp.items())
    body: list[str] = []
    for i in range(0, len(items), 100):
        chunk = items[i : i + 100]
        body.append(f'{len(chunk)} beginbfchar')
        for gid, cp in chunk:
            u16 = chr(cp).encode('utf-16-be').hex().upper()
            body.append(f'<{gid:04X}> <{u16}>')
        body.append('endbfchar')
    footer = [
        'endcmap',
        'CMapName currentdict /CMap defineresource pop',
        'end',
        'end',
    ]
    return '\n'.join(header + body + footer).encode('ascii')


def _subset_ttf_if_available(font_info: dict[str, Any], used_chars: str) -> tuple[bytes, str, dict[int, int], dict[str, Any], bool]:
    """Return (ttf_bytes, base_font_name, cmap, metrics, subsetted)."""
    ps_name = font_info['postScriptName'] or 'EmbeddedCJK'
    codepoints = sorted({ord(ch) for ch in used_chars if ch not in ('\n', '\r', '\t')})

    if not font_info['noSubset']:
        try:
            from fontTools.subset import Options as SubsetOptions, Subsetter  # type: ignore
            from fontTools.ttLib import TTFont  # type: ignore

            subset_logger = logging.getLogger('fontTools.subset')
            prev_level = subset_logger.level
            subset_logger.setLevel(logging.ERROR)
            try:
                tt = TTFont(str(font_info['path']), fontNumber=font_info['subfontIndex'])
                sub_opts = SubsetOptions()
                sub_opts.layout_features = []
                sub_opts.hinting = True
                sub_opts.glyph_names = False
                sub_opts.retain_gids = False
                subsetter = Subsetter(options=sub_opts)
                subsetter.populate(unicodes=codepoints)
                subsetter.subset(tt)
                buf = io.BytesIO()
                tt.save(buf)
                ttf_bytes = buf.getvalue()
                tt.close()
            finally:
                subset_logger.setLevel(prev_level)

            digest = hashlib.sha256(','.join(str(cp) for cp in codepoints).encode('ascii')).digest()
            prefix = ''.join(chr(ord('A') + (b % 26)) for b in digest[:6])
            base_name = f'{prefix}+{ps_name}'
            _ver, tables = _sfnt_tables(ttf_bytes, 0)
            cmap = _parse_sfnt_cmap(ttf_bytes, tables)
            metrics = _parse_sfnt_metrics(ttf_bytes, tables)
            return ttf_bytes, base_name, cmap, metrics, True
        except Exception:
            pass

    ttf_bytes = _extract_sfnt_ttf_bytes(font_info['rawBytes'], font_info['subfontOffset'])
    _ver, tables = _sfnt_tables(ttf_bytes, 0)
    cmap = _parse_sfnt_cmap(ttf_bytes, tables)
    metrics = _parse_sfnt_metrics(ttf_bytes, tables)
    return ttf_bytes, ps_name, cmap, metrics, False


def _pdf_escape_unicode_string(text: str) -> bytes:
    # UTF-16BE with BOM for /Info metadata strings (ASCII + CJK safe)
    return b'<' + (b'\xfe\xff' + text.encode('utf-16-be')).hex().upper().encode('ascii') + b'>'


def _write_builtin_pdf(
    target_path: Path,
    doc: dict[str, Any],
    pages_ops: list[list[dict[str, Any]]],
    page_w: float,
    page_h: float,
    font_info: dict[str, Any],
    used_text: str,
) -> dict[str, Any]:
    """Write a spec-compliant PDF 1.4 with embedded TrueType Type0 CIDFont and ToUnicode CMap."""
    ttf_bytes, base_font, cmap, metrics, subsetted = _subset_ttf_if_available(font_info, used_text)
    widths = metrics['widths']
    scale = metrics['scale']

    used_gids: dict[int, int] = {}
    for ch in used_text:
        if ch in ('\n', '\r', '\t'):
            continue
        cp = ord(ch)
        gid = cmap.get(cp, 0)
        if gid != 0 and gid not in used_gids:
            used_gids[gid] = cp

    w_entries: list[str] = []
    for gid in sorted(used_gids.keys()):
        raw_w = widths[gid] if gid < len(widths) else 1000
        pdf_w = int(round(raw_w * scale))
        w_entries.append(f'{gid} [{pdf_w}]')
    w_array = '[ ' + ' '.join(w_entries) + ' ]'

    tounicode_raw = _build_tounicode_cmap(used_gids)
    tounicode_zlib = zlib.compress(tounicode_raw, level=6)
    font_zlib = zlib.compress(ttf_bytes, level=6)

    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    # 1: Catalog, 2: Pages (placeholders patched below)
    catalog_id = add_obj(b'')
    pages_id = add_obj(b'')

    font_file_id = add_obj(
        f'<< /Length {len(font_zlib)} /Length1 {len(ttf_bytes)} /Filter /FlateDecode >>\nstream\n'.encode('ascii')
        + font_zlib
        + b'\nendstream'
    )
    bbox = metrics['bbox']
    font_desc_id = add_obj(
        (
            f'<< /Type /FontDescriptor /FontName /{base_font} /Flags 32 '
            f'/FontBBox [{bbox[0]} {bbox[1]} {bbox[2]} {bbox[3]}] '
            f'/ItalicAngle 0 /Ascent {metrics["ascent"]} /Descent {metrics["descent"]} '
            f'/CapHeight {metrics["capHeight"]} /StemV 80 /FontFile2 {font_file_id} 0 R >>'
        ).encode('ascii')
    )
    cid_font_id = add_obj(
        (
            f'<< /Type /Font /Subtype /CIDFontType2 /BaseFont /{base_font} '
            f'/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> '
            f'/FontDescriptor {font_desc_id} 0 R /DW 1000 /W {w_array} /CIDToGIDMap /Identity >>'
        ).encode('ascii')
    )
    tounicode_id = add_obj(
        f'<< /Length {len(tounicode_zlib)} /Filter /FlateDecode >>\nstream\n'.encode('ascii')
        + tounicode_zlib
        + b'\nendstream'
    )
    type0_id = add_obj(
        (
            f'<< /Type /Font /Subtype /Type0 /BaseFont /{base_font} /Encoding /Identity-H '
            f'/DescendantFonts [{cid_font_id} 0 R] /ToUnicode {tounicode_id} 0 R >>'
        ).encode('ascii')
    )

    page_ids: list[int] = []
    for ops in pages_ops:
        cmds: list[str] = []
        for item in ops:
            op = item['op']
            if op == 'text':
                gray = item.get('gray', 0.12)
                hex_gids = ''.join(f'{cmap.get(ord(ch), 0):04X}' for ch in item['text'])
                cmds.append(
                    f'BT {gray:.2f} g /F1 {item["size"]:.2f} Tf '
                    f'1 0 0 1 {item["x"]:.2f} {item["y"]:.2f} Tm <{hex_gids}> Tj ET'
                )
            elif op == 'rule':
                cmds.append(
                    f'q 0.78 G 0.6 w {item["x1"]:.2f} {item["y"]:.2f} m '
                    f'{item["x2"]:.2f} {item["y"]:.2f} l S Q'
                )
            elif op == 'rect':
                fill = item.get('fill', 0.94)
                cmds.append(
                    f'q {fill:.2f} g {item["x"]:.2f} {item["y"]:.2f} '
                    f'{item["w"]:.2f} {item["h"]:.2f} re f Q'
                )
        stream_raw = ('\n'.join(cmds) + '\n').encode('ascii')
        stream_zlib = zlib.compress(stream_raw, level=6)
        content_id = add_obj(
            f'<< /Length {len(stream_zlib)} /Filter /FlateDecode >>\nstream\n'.encode('ascii')
            + stream_zlib
            + b'\nendstream'
        )
        page_id = add_obj(
            (
                f'<< /Type /Page /Parent {pages_id} 0 R '
                f'/MediaBox [0 0 {page_w:.2f} {page_h:.2f}] '
                f'/Resources << /Font << /F1 {type0_id} 0 R >> >> '
                f'/Contents {content_id} 0 R >>'
            ).encode('ascii')
        )
        page_ids.append(page_id)

    kids_str = ' '.join(f'{pid} 0 R' for pid in page_ids)
    objects[catalog_id - 1] = f'<< /Type /Catalog /Pages {pages_id} 0 R >>'.encode('ascii')
    objects[pages_id - 1] = f'<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>'.encode('ascii')

    info_parts = [b'/Creator ' + _pdf_escape_unicode_string('Open Skydive PDF Tool')]
    info_parts.append(b'/Producer ' + _pdf_escape_unicode_string('Open Skydive Builtin TrueType Writer'))
    if doc['title']:
        info_parts.append(b'/Title ' + _pdf_escape_unicode_string(doc['title']))
    if doc['author']:
        info_parts.append(b'/Author ' + _pdf_escape_unicode_string(doc['author']))
    info_id = add_obj(b'<< ' + b' '.join(info_parts) + b' >>')

    out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    xref_offsets = [0]
    for obj_num, body in enumerate(objects, start=1):
        xref_offsets.append(len(out))
        out.extend(f'{obj_num} 0 obj\n'.encode('ascii'))
        out.extend(body)
        out.extend(b'\nendobj\n')

    xref_pos = len(out)
    out.extend(f'xref\n0 {len(objects) + 1}\n'.encode('ascii'))
    out.extend(b'0000000000 65535 f \n')
    for off in xref_offsets[1:]:
        out.extend(f'{off:010d} 00000 n \n'.encode('ascii'))
    out.extend(
        (
            f'trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R /Info {info_id} 0 R >>\n'
            f'startxref\n{xref_pos}\n%%EOF\n'
        ).encode('ascii')
    )
    target_path.write_bytes(bytes(out))
    return {'backend': 'builtin', 'baseFont': base_font, 'subsetted': subsetted}


def _write_reportlab_pdf(
    target_path: Path,
    doc: dict[str, Any],
    pages_ops: list[list[dict[str, Any]]],
    page_w: float,
    page_h: float,
    font_info: dict[str, Any],
) -> dict[str, Any]:
    from reportlab.pdfbase import pdfmetrics  # type: ignore
    from reportlab.pdfbase.ttfonts import TTFont as RLTTFont  # type: ignore
    from reportlab.pdfgen import canvas  # type: ignore

    font_tag = f'SkydiveFont_{abs(hash((str(font_info["path"]), font_info["subfontIndex"]))) % 100000}'
    if font_tag not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(
            RLTTFont(font_tag, str(font_info['path']), subfontIndex=font_info['subfontIndex'])
        )

    c = canvas.Canvas(str(target_path), pagesize=(page_w, page_h))
    if doc['title']:
        c.setTitle(doc['title'])
    if doc['author']:
        c.setAuthor(doc['author'])
    c.setCreator('Open Skydive PDF Tool')

    for idx, ops in enumerate(pages_ops):
        if idx > 0:
            c.showPage()
        for item in ops:
            op = item['op']
            if op == 'text':
                gray = item.get('gray', 0.12)
                c.setFillGray(gray)
                c.setFont(font_tag, item['size'])
                c.drawString(item['x'], item['y'], item['text'])
            elif op == 'rule':
                c.setStrokeGray(0.78)
                c.setLineWidth(0.6)
                c.line(item['x1'], item['y'], item['x2'], item['y'])
            elif op == 'rect':
                c.setFillGray(item.get('fill', 0.94))
                c.rect(item['x'], item['y'], item['w'], item['h'], stroke=0, fill=1)
    c.save()
    return {'backend': 'reportlab', 'baseFont': font_info['postScriptName'], 'subsetted': True}


def _make_atomic_temp(output: Path) -> Path:
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix='.skydive-pdf-', suffix='.tmp.pdf', dir=str(output.parent))
    os.close(fd)
    return Path(tmp_name)


def _norm_anchor(text: str) -> str:
    return re.sub(r'\s+', '', text)


# ---------------------------------------------------------------------------
# Operations: inspect, extract, merge, split, export
# ---------------------------------------------------------------------------

def _op_inspect(inputs: list[Path], options: dict[str, Any]) -> dict[str, Any]:
    if not inputs:
        raise DocumentToolError('INVALID_OPTIONS', 'inspect 操作需要至少一个输入 PDF 文件')

    max_pages = _positive_int_option(options, 'maxPages', DEFAULT_MAX_PAGES)
    warnings: list[str] = []
    file_reports: list[dict[str, Any]] = []

    for idx, pdf_path in enumerate(inputs):
        _check_cancelled(options)
        reader, info = _open_pdf(pdf_path, options, input_index=idx)
        total_pages = info['pageCount']
        if info['decryptedWithEmptyPassword']:
            warnings.append(f'{pdf_path.name} 包含所有者权限加密，已以只读方式打开。')

        skip_missing = bool(options.get('skipMissingPages', False))
        selected, missing = parse_page_spec(options.get('pages'), total_pages, skip_missing=skip_missing)
        if missing:
            warnings.append(f'{pdf_path.name} 缺少第 {", ".join(str(p) for p in missing)} 页，已跳过。')
        if len(selected) > max_pages:
            raise DocumentToolError(
                'FILE_TOO_LARGE',
                f'待检查页数过多（{len(selected)} 页，超过限制 {max_pages} 页），请通过 options.pages 指定页段',
                {'file': pdf_path.name, 'pageCount': len(selected), 'maxPages': max_pages},
            )

        pages_summary: list[dict[str, Any]] = []
        rotated_pages: list[dict[str, int]] = []
        scanned_pages: list[int] = []
        font_agg: dict[tuple[str, str, bool], dict[str, Any]] = {}

        for page_num in selected:
            _check_cancelled(options)
            page = reader.pages[page_num - 1]
            rot = _page_rotation(page)
            w, h, eff_w, eff_h = _page_dimensions(page, rot)
            p_fonts = _inspect_page_fonts(page)
            has_images = _page_has_images(page)
            text = _extract_page_text(page, pdf_path, page_num - 1, bool(p_fonts))
            stripped = text.strip()
            if stripped:
                status = 'text'
            elif has_images:
                status = 'unrecognized_scanned'
                scanned_pages.append(page_num)
            else:
                status = 'blank'

            if rot != 0:
                rotated_pages.append({'page': page_num, 'rotation': rot})

            for f in p_fonts:
                fkey = (f['name'], f['subtype'], f['embedded'])
                entry = font_agg.get(fkey)
                if entry is None:
                    entry = {
                        'name': f['name'],
                        'subtype': f['subtype'],
                        'embedded': f['embedded'],
                        'hasToUnicode': f['hasToUnicode'],
                        'pages': [],
                    }
                    font_agg[fkey] = entry
                entry['hasToUnicode'] = entry['hasToUnicode'] or f['hasToUnicode']
                if page_num not in entry['pages']:
                    entry['pages'].append(page_num)

            pages_summary.append({
                'page': page_num,
                'width': w,
                'height': h,
                'effectiveWidth': eff_w,
                'effectiveHeight': eff_h,
                'rotation': rot,
                'charCount': len(stripped),
                'hasText': bool(stripped),
                'hasImages': has_images,
                'status': status,
                'fonts': [f['name'] for f in p_fonts],
            })

        fonts_list = list(font_agg.values())
        if scanned_pages:
            warnings.append(
                f'{pdf_path.name} 检测到 {len(scanned_pages)} 页扫描件或无文本层（第 {", ".join(str(p) for p in scanned_pages)} 页），提取时可启用本地 OCR。'
            )

        file_reports.append({
            'file': pdf_path.name,
            'fileSizeBytes': info['sizeBytes'],
            'pageCount': total_pages,
            'inspectedPages': selected,
            'isEncrypted': info['isEncrypted'],
            'metadata': _read_metadata(reader),
            'rotatedPages': rotated_pages,
            'scannedPages': scanned_pages,
            'unrecognizedPages': list(scanned_pages),
            'fonts': fonts_list,
            'allFontsEmbedded': bool(fonts_list) and all(f['embedded'] for f in fonts_list),
            'pages': pages_summary,
        })

    if len(file_reports) == 1:
        rep = file_reports[0]
        summary = f'已检查 {rep["file"]}：共 {rep["pageCount"]} 页'
        if rep['rotatedPages']:
            summary += f'，含 {len(rep["rotatedPages"])} 页旋转页'
        if rep['scannedPages']:
            summary += f'，含 {len(rep["scannedPages"])} 页扫描/无文本页'
        return make_result(summary, changes=[], warnings=warnings, preview=rep)

    total_p = sum(r['pageCount'] for r in file_reports)
    return make_result(
        f'已检查 {len(file_reports)} 个 PDF 文件，共 {total_p} 页',
        changes=[],
        warnings=warnings,
        preview={'files': file_reports, 'totalPages': total_p},
    )


def _op_extract(inputs: list[Path], options: dict[str, Any]) -> dict[str, Any]:
    if not inputs:
        raise DocumentToolError('INVALID_OPTIONS', 'extract 操作需要至少一个输入 PDF 文件')
    if len(inputs) > 1:
        raise DocumentToolError('INVALID_OPTIONS', 'extract 每次仅处理一个 PDF 文件，多文件请分别调用')

    pdf_path = inputs[0]
    reader, info = _open_pdf(pdf_path, options, input_index=0)
    total_pages = info['pageCount']
    warnings: list[str] = []
    warned_keys: set[str] = set()

    if info['decryptedWithEmptyPassword']:
        warnings.append(f'{pdf_path.name} 包含所有者权限加密，已以只读方式提取。')

    skip_missing = bool(options.get('skipMissingPages', False))
    selected, missing = parse_page_spec(options.get('pages'), total_pages, skip_missing=skip_missing)
    if missing:
        warnings.append(f'文档共 {total_pages} 页，已跳过缺失页码：{", ".join(str(p) for p in missing)}。')

    max_pages = _positive_int_option(options, 'maxPages', DEFAULT_MAX_PAGES)
    if len(selected) > max_pages:
        raise DocumentToolError(
            'FILE_TOO_LARGE',
            f'单次抽取页数过多（{len(selected)} 页，超过限制 {max_pages} 页），请缩小 options.pages 范围',
            {'file': pdf_path.name, 'requestedPages': len(selected), 'maxPages': max_pages},
        )

    max_chars = _positive_int_option(options, 'maxExtractChars', DEFAULT_MAX_EXTRACT_CHARS)
    ocr_opt = options.get('ocr', False)
    if isinstance(ocr_opt, bool):
        ocr_mode = 'auto' if ocr_opt else 'off'
    elif isinstance(ocr_opt, str):
        ocr_mode = ocr_opt.strip().lower()
        if ocr_mode == 'local':
            ocr_mode = 'auto'
        if ocr_mode not in ('off', 'auto', 'force'):
            raise DocumentToolError('INVALID_OPTIONS', f'不支持的 ocr 模式：{ocr_opt}（支持 off/auto/force）')
    else:
        raise DocumentToolError('INVALID_OPTIONS', 'ocr 选项必须为布尔值或 off/auto/force')

    require_ocr = bool(options.get('requireOcr', False))
    min_text_chars = int(options.get('minTextChars', 1))
    password = _resolve_password(options, 0, pdf_path)

    page_items: list[dict[str, Any]] = []
    ocr_pages: list[int] = []
    unrecognized_pages: list[int] = []
    rotated_pages: list[dict[str, int]] = []
    combined_parts: list[str] = []
    total_chars = 0
    truncated = False

    for page_num in selected:
        _check_cancelled(options)
        page = reader.pages[page_num - 1]
        rot = _page_rotation(page)
        if rot != 0:
            rotated_pages.append({'page': page_num, 'rotation': rot})

        p_fonts = _inspect_page_fonts(page)
        has_images = _page_has_images(page)
        raw_text = _extract_page_text(page, pdf_path, page_num - 1, bool(p_fonts))
        stripped = raw_text.strip()

        source = 'text' if len(stripped) >= min_text_chars else 'none'
        status = 'text' if source == 'text' else ('unrecognized_scanned' if has_images else 'blank')
        ocr_applied = False
        ocr_lang_used: str | None = None
        page_text = stripped

        should_ocr = (
            ocr_mode == 'force'
            or (ocr_mode == 'auto' and source == 'none' and (has_images or len(stripped) < min_text_chars))
        )
        if should_ocr and (ocr_mode == 'force' or has_images):
            ocr_text, used_lang, ocr_status = _run_local_ocr(
                pdf_path,
                page,
                page_num - 1,
                rot,
                options,
                password,
                warnings,
                warned_keys,
            )
            if ocr_text:
                page_text = ocr_text
                source = 'ocr'
                status = 'ocr'
                ocr_applied = True
                ocr_lang_used = used_lang
                ocr_pages.append(page_num)
            else:
                if require_ocr and ocr_status == 'unrecognized_ocr_unavailable':
                    raise DocumentToolError(
                        'MISSING_DEPENDENCY',
                        '请求了必需的本地 OCR，但本地 OCR 环境或语言包不可用',
                        {'page': page_num},
                    )
                status = ocr_status
                unrecognized_pages.append(page_num)
        elif status == 'unrecognized_scanned':
            unrecognized_pages.append(page_num)

        if page_text:
            remaining = max_chars - total_chars
            if remaining <= 0:
                truncated = True
                page_text_kept = ''
            elif len(page_text) > remaining:
                truncated = True
                page_text_kept = page_text[:remaining]
            else:
                page_text_kept = page_text
            total_chars += len(page_text_kept)
            if page_text_kept:
                combined_parts.append(page_text_kept)
        else:
            page_text_kept = ''

        page_items.append({
            'page': page_num,
            'rotation': rot,
            'text': page_text_kept,
            'charCount': len(page_text_kept),
            'source': source,
            'status': status,
            'hasImages': has_images,
            'needsOcr': status in ('unrecognized_scanned', 'unrecognized_ocr_unavailable'),
            'ocrApplied': ocr_applied,
            'ocrLanguage': ocr_lang_used,
        })

    if unrecognized_pages and ocr_mode == 'off':
        warnings.append(
            f'第 {", ".join(str(p) for p in unrecognized_pages)} 页为扫描件或无可用文本层，未识别；可设置 options.ocr="auto" 使用本地 OCR。'
        )
    elif unrecognized_pages:
        warnings.append(
            f'以下页面仍未识别文字：第 {", ".join(str(p) for p in unrecognized_pages)} 页。'
        )
    if truncated:
        warnings.append(f'提取文本超过上限 {max_chars} 字符，已截断输出。')

    summary = f'已从 {pdf_path.name} 提取 {len(selected)} 页，共 {total_chars} 字符'
    if ocr_pages:
        summary += f'（本地 OCR 识别 {len(ocr_pages)} 页）'
    if unrecognized_pages:
        summary += f'，{len(unrecognized_pages)} 页未识别'

    return make_result(
        summary,
        changes=[],
        warnings=warnings,
        preview={
            'file': pdf_path.name,
            'totalPages': total_pages,
            'selectedPages': selected,
            'missingPages': missing,
            'charCount': total_chars,
            'truncated': truncated,
            'text': '\n\n'.join(combined_parts),
            'pages': page_items,
            'ocrPages': ocr_pages,
            'unrecognizedPages': unrecognized_pages,
            'rotatedPages': rotated_pages,
        },
    )


def _verify_reopened_pages(
    pdf_path: Path,
    expected_pages: list[dict[str, Any]],
    options: dict[str, Any],
) -> dict[str, Any]:
    reader, info = _open_pdf(pdf_path, {'maxFileSizeBytes': options.get('maxFileSizeBytes', DEFAULT_MAX_FILE_BYTES)})
    if info['pageCount'] != len(expected_pages):
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'重开校验失败：期望 {len(expected_pages)} 页，实际 {info["pageCount"]} 页',
            {'expectedPages': len(expected_pages), 'actualPages': info['pageCount']},
        )
    mismatches: list[dict[str, Any]] = []
    for idx, exp in enumerate(expected_pages):
        _check_cancelled(options)
        page = reader.pages[idx]
        actual_rot = _page_rotation(page)
        if actual_rot != exp['rotation']:
            mismatches.append({'page': idx + 1, 'field': 'rotation', 'expected': exp['rotation'], 'actual': actual_rot})
        w, h, _, _ = _page_dimensions(page, actual_rot)
        if exp.get('width') and abs(w - exp['width']) > 1.0:
            mismatches.append({'page': idx + 1, 'field': 'width', 'expected': exp['width'], 'actual': w})
        if exp.get('height') and abs(h - exp['height']) > 1.0:
            mismatches.append({'page': idx + 1, 'field': 'height', 'expected': exp['height'], 'actual': h})
        if 'hasImages' in exp and _page_has_images(page) != exp['hasImages']:
            mismatches.append({'page': idx + 1, 'field': 'hasImages', 'expected': exp['hasImages']})
        anchor = exp.get('textAnchor', '')
        if anchor:
            actual_text = _norm_anchor(page.extract_text() or '')
            if anchor not in actual_text:
                mismatches.append({'page': idx + 1, 'field': 'textOrder', 'expected': anchor[:30]})
    if mismatches:
        raise DocumentToolError(
            'FILE_CORRUPT',
            f'重开校验发现页面顺序或旋转不一致（{len(mismatches)} 处）',
            {'mismatches': mismatches[:10]},
        )
    return {
        'reopened': True,
        'pageCount': info['pageCount'],
        'orderVerified': True,
        'rotationsVerified': True,
    }


def _op_merge(inputs: list[Path], output: Path, options: dict[str, Any]) -> dict[str, Any]:
    if len(inputs) < 2:
        raise DocumentToolError('INVALID_OPTIONS', 'merge 操作至少需要 2 个输入 PDF 文件')

    pdf_lib, _ = _load_pdf_lib()
    max_file_bytes = _positive_int_option(options, 'maxFileSizeBytes', DEFAULT_MAX_FILE_BYTES)
    max_total_bytes = _positive_int_option(options, 'maxTotalSizeBytes', DEFAULT_MAX_TOTAL_BYTES)
    max_pages = _positive_int_option(options, 'maxPages', DEFAULT_MAX_PAGES)
    skip_missing = bool(options.get('skipMissingPages', False))
    page_ranges = options.get('pageRanges')

    total_size = 0
    for p in inputs:
        if p.is_file():
            total_size += p.stat().st_size
    if total_size > max_total_bytes:
        raise DocumentToolError(
            'FILE_TOO_LARGE',
            f'待合并文件总大小过大（{total_size:,} 字节，超过限制 {max_total_bytes:,} 字节）',
            {'totalSizeBytes': total_size, 'limitBytes': max_total_bytes},
        )

    writer = pdf_lib.PdfWriter()
    warnings: list[str] = []
    page_map: list[dict[str, Any]] = []
    expected_pages: list[dict[str, Any]] = []

    for idx, pdf_path in enumerate(inputs):
        _check_cancelled(options)
        reader, info = _open_pdf(pdf_path, options, input_index=idx, max_file_bytes=max_file_bytes)
        spec = None
        if isinstance(page_ranges, list) and idx < len(page_ranges):
            spec = page_ranges[idx]
        elif isinstance(page_ranges, dict):
            spec = page_ranges.get(pdf_path.name, page_ranges.get(str(idx), page_ranges.get(idx)))

        selected, missing = parse_page_spec(spec, info['pageCount'], skip_missing=skip_missing)
        if missing:
            warnings.append(f'{pdf_path.name} 跳过缺失页码：{", ".join(str(p) for p in missing)}。')
        if len(expected_pages) + len(selected) > max_pages:
            raise DocumentToolError(
                'FILE_TOO_LARGE',
                f'合并后总页数超过限制（{max_pages} 页）',
                {'maxPages': max_pages},
            )

        for src_page_num in selected:
            _check_cancelled(options)
            page = reader.pages[src_page_num - 1]
            rot = _page_rotation(page)
            w, h, _, _ = _page_dimensions(page, rot)
            has_imgs = _page_has_images(page)
            src_text = _norm_anchor(page.extract_text() or '')
            anchor = src_text[:40]
            writer.add_page(page)
            out_page_num = len(expected_pages) + 1
            expected_pages.append({
                'rotation': rot,
                'width': w,
                'height': h,
                'hasImages': has_imgs,
                'textAnchor': anchor,
            })
            page_map.append({
                'outputPage': out_page_num,
                'sourceIndex': idx,
                'sourceFile': pdf_path.name,
                'sourcePage': src_page_num,
                'rotation': rot,
            })

    meta = options.get('metadata')
    if isinstance(meta, dict) and meta:
        pdf_meta = {}
        for k, pdf_k in (('title', '/Title'), ('author', '/Author'), ('subject', '/Subject')):
            if meta.get(k):
                pdf_meta[pdf_k] = str(meta[k])
        if pdf_meta:
            writer.add_metadata(pdf_meta)

    tmp_path = _make_atomic_temp(output)
    try:
        _check_cancelled(options)
        with tmp_path.open('wb') as fh:
            writer.write(fh)
        verification = _verify_reopened_pages(tmp_path, expected_pages, options)
        _check_cancelled(options)
        os.replace(tmp_path, output)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return make_result(
        f'已按输入顺序合并 {len(inputs)} 个 PDF，输出共 {len(expected_pages)} 页',
        changes=[
            {
                'action': 'merge',
                'inputFiles': [p.name for p in inputs],
                'outputFile': output.name,
                'pageCount': len(expected_pages),
            }
        ],
        warnings=warnings,
        preview={
            'outputFile': output.name,
            'inputOrder': [p.name for p in inputs],
            'pageCount': len(expected_pages),
            'pageMap': page_map,
            'verification': verification,
        },
    )


def _op_split(inputs: list[Path], output: Path, options: dict[str, Any]) -> dict[str, Any]:
    if len(inputs) != 1:
        raise DocumentToolError('INVALID_OPTIONS', 'split 操作需要且仅需要 1 个输入 PDF 文件')

    pdf_path = inputs[0]
    reader, info = _open_pdf(pdf_path, options, input_index=0)
    total_pages = info['pageCount']

    spec = options.get('pages')
    if spec is None:
        spec = options.get('range')
    if spec is None and ('startPage' in options or 'endPage' in options):
        start = options.get('startPage', 1)
        end = options.get('endPage', total_pages)
        spec = f'{start}-{end}'
    if spec is None:
        raise DocumentToolError('INVALID_OPTIONS', 'split 操作需要提供 pages 页段（例如 "1-2" 或 [1, 3]）')

    skip_missing = bool(options.get('skipMissingPages', False))
    selected, missing = parse_page_spec(spec, total_pages, skip_missing=skip_missing)
    max_pages = _positive_int_option(options, 'maxPages', DEFAULT_MAX_PAGES)
    if len(selected) > max_pages:
        raise DocumentToolError(
            'FILE_TOO_LARGE',
            f'拆分输出页数超过限制（{len(selected)} 页 > {max_pages} 页）',
            {'maxPages': max_pages},
        )

    warnings: list[str] = []
    if missing:
        warnings.append(f'{pdf_path.name} 跳过缺失页码：{", ".join(str(p) for p in missing)}。')

    pdf_lib, _ = _load_pdf_lib()
    writer = pdf_lib.PdfWriter()
    page_map: list[dict[str, Any]] = []
    expected_pages: list[dict[str, Any]] = []

    for out_idx, src_page_num in enumerate(selected, start=1):
        _check_cancelled(options)
        page = reader.pages[src_page_num - 1]
        rot = _page_rotation(page)
        w, h, _, _ = _page_dimensions(page, rot)
        has_imgs = _page_has_images(page)
        src_text = _norm_anchor(page.extract_text() or '')
        writer.add_page(page)
        expected_pages.append({
            'rotation': rot,
            'width': w,
            'height': h,
            'hasImages': has_imgs,
            'textAnchor': src_text[:40],
        })
        page_map.append({
            'outputPage': out_idx,
            'sourceFile': pdf_path.name,
            'sourcePage': src_page_num,
            'rotation': rot,
        })

    tmp_path = _make_atomic_temp(output)
    try:
        _check_cancelled(options)
        with tmp_path.open('wb') as fh:
            writer.write(fh)
        verification = _verify_reopened_pages(tmp_path, expected_pages, options)
        _check_cancelled(options)
        os.replace(tmp_path, output)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return make_result(
        f'已从 {pdf_path.name}（共 {total_pages} 页）拆分出 {len(selected)} 页',
        changes=[
            {
                'action': 'split',
                'sourceFile': pdf_path.name,
                'sourcePages': selected,
                'outputFile': output.name,
                'pageCount': len(selected),
            }
        ],
        warnings=warnings,
        preview={
            'sourceFile': pdf_path.name,
            'sourceTotalPages': total_pages,
            'selectedPages': selected,
            'missingPages': missing,
            'outputFile': output.name,
            'pageCount': len(selected),
            'pageMap': page_map,
            'verification': verification,
        },
    )


def _op_export(inputs: list[Path], output: Path, options: dict[str, Any]) -> dict[str, Any]:
    _check_cancelled(options)
    doc = _parse_report_blocks(inputs, options)
    include_page_numbers = bool(options.get('includePageNumbers', True))

    page_size_opt = options.get('pageSize', 'A4')
    if isinstance(page_size_opt, str):
        key = page_size_opt.strip().lower()
        if key not in PAGE_SIZES:
            raise DocumentToolError('INVALID_OPTIONS', f'不支持的纸张规格：{page_size_opt}（支持 A4 / letter）')
        page_w, page_h = PAGE_SIZES[key]
    elif isinstance(page_size_opt, (list, tuple)) and len(page_size_opt) == 2:
        page_w, page_h = float(page_size_opt[0]), float(page_size_opt[1])
        if page_w < 144 or page_h < 144:
            raise DocumentToolError('INVALID_OPTIONS', '自定义纸张尺寸过小')
    else:
        raise DocumentToolError('INVALID_OPTIONS', 'pageSize 参数无效')

    font_size = float(options.get('fontSize', 11.0))
    if font_size < 6.0 or font_size > 48.0:
        raise DocumentToolError('INVALID_OPTIONS', 'fontSize 必须在 6 到 48 之间')

    warnings: list[str] = []
    required_text = _collect_report_text(doc, include_page_numbers)
    font_info = resolve_embeddable_font(required_text, options, warnings)

    metrics = _parse_sfnt_metrics(font_info['rawBytes'], font_info['tables'])
    pages_ops = _layout_report_pages(
        doc,
        page_w,
        page_h,
        font_size,
        font_info['cmap'],
        metrics['widths'],
        metrics['scale'],
        include_page_numbers,
    )

    # Collect exact rendered text across all pages (including rendered page numbers).
    rendered_text = ''.join(op['text'] for ops in pages_ops for op in ops if op['op'] == 'text')

    backend_pref = str(options.get('backend', 'auto')).strip().lower()
    if backend_pref not in ('auto', 'reportlab', 'builtin'):
        raise DocumentToolError('INVALID_OPTIONS', f'不支持的导出后端：{backend_pref}')

    use_reportlab = False
    if backend_pref in ('auto', 'reportlab'):
        try:
            import reportlab  # type: ignore  # noqa: F401
            use_reportlab = True
        except ImportError:
            if backend_pref == 'reportlab':
                raise DocumentToolError(
                    'MISSING_DEPENDENCY',
                    '指定的 reportlab 后端未安装',
                    {'module': 'pdf', 'package': 'reportlab'},
                )

    tmp_path = _make_atomic_temp(output)
    try:
        _check_cancelled(options)
        if use_reportlab:
            write_meta = _write_reportlab_pdf(tmp_path, doc, pages_ops, page_w, page_h, font_info)
        else:
            write_meta = _write_builtin_pdf(tmp_path, doc, pages_ops, page_w, page_h, font_info, rendered_text)

        # Reopen output to verify page count, embedded fonts, and Chinese/English extractability.
        _check_cancelled(options)
        reader, reopened_info = _open_pdf(tmp_path, {'maxFileSizeBytes': DEFAULT_MAX_FILE_BYTES})
        if reopened_info['pageCount'] != len(pages_ops):
            raise DocumentToolError(
                'FILE_CORRUPT',
                f'导出重开校验失败：期望 {len(pages_ops)} 页，实际 {reopened_info["pageCount"]} 页',
            )

        extracted_pages: list[str] = []
        embedded_fonts: list[dict[str, Any]] = []
        for idx in range(reopened_info['pageCount']):
            p = reader.pages[idx]
            p_fonts = _inspect_page_fonts(p)
            embedded_fonts.extend(f for f in p_fonts if f['embedded'])
            extracted_pages.append(_extract_page_text(p, tmp_path, idx, bool(p_fonts)))

        if not embedded_fonts:
            raise DocumentToolError('FONT_NOT_EMBEDDABLE', '导出重开校验失败：输出 PDF 未包含嵌入字体')

        joined_norm = _norm_anchor(''.join(extracted_pages))
        missing_set = set(font_info.get('missingChars') or [])

        def clean_anchor(s: str) -> str:
            norm = _norm_anchor(s)
            if missing_set:
                norm = ''.join(ch for ch in norm if ch not in missing_set)
            return norm

        anchors: list[str] = []
        if doc['title']:
            a = clean_anchor(doc['title'])[:24]
            if a:
                anchors.append(a)
        for blk in doc['blocks']:
            if blk['kind'] in ('heading', 'paragraph', 'bullet') and blk['text']:
                a = clean_anchor(blk['text'])[:20]
                if a:
                    anchors.append(a)
                if len(anchors) >= 5:
                    break

        missing_anchors = [a for a in anchors if a and a not in joined_norm]
        if missing_anchors:
            raise DocumentToolError(
                'FILE_CORRUPT',
                '导出重开校验失败：生成的 PDF 无法完整提取中英文文本',
                {'missingAnchors': missing_anchors},
            )

        _check_cancelled(options)
        os.replace(tmp_path, output)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    unique_embedded = sorted({f['name'] for f in embedded_fonts})
    return make_result(
        f'已导出中英混合 PDF 报告（共 {len(pages_ops)} 页，嵌入字体 {font_info["postScriptName"]}）',
        changes=[
            {
                'action': 'export',
                'outputFile': output.name,
                'pageCount': len(pages_ops),
                'font': font_info['postScriptName'],
                'backend': write_meta['backend'],
            }
        ],
        warnings=warnings,
        preview={
            'outputFile': output.name,
            'title': doc['title'],
            'language': doc['language'],
            'pageCount': len(pages_ops),
            'font': {
                'name': font_info['postScriptName'],
                'family': font_info['familyName'],
                'path': str(font_info['path']),
                'subfontIndex': font_info['subfontIndex'],
                'fsType': font_info['fsType'],
                'embeddingPolicy': font_info['embeddingPolicy'],
                'missingGlyphCount': len(font_info.get('missingChars') or []),
                'subsetted': write_meta['subsetted'],
            },
            'backend': write_meta['backend'],
            'verification': {
                'reopened': True,
                'pageCount': reopened_info['pageCount'],
                'embeddedFonts': unique_embedded,
                'textExtracted': True,
                'verifiedAnchors': len(anchors),
            },
        },
    )


def run(operation: str, inputs: Any, output: Any, options: dict[str, Any] | None = None) -> dict[str, Any]:
    """Uniform Open Skydive document tool entrypoint."""
    opts = dict(options or {}) if isinstance(options, dict) else {}
    if options is not None and not isinstance(options, dict):
        raise DocumentToolError('INVALID_OPTIONS', 'options 必须是普通 JSON 对象')

    _check_cancelled(opts)
    op = str(operation or '').strip().lower()
    in_paths = _normalize_inputs(inputs)

    if op == 'inspect':
        _normalize_output(output, required=False)
        return _op_inspect(in_paths, opts)
    if op == 'extract':
        _normalize_output(output, required=False)
        return _op_extract(in_paths, opts)
    if op == 'merge':
        out_path = _normalize_output(output, required=True)
        assert out_path is not None
        return _op_merge(in_paths, out_path, opts)
    if op == 'split':
        out_path = _normalize_output(output, required=True)
        assert out_path is not None
        return _op_split(in_paths, out_path, opts)
    if op == 'export':
        out_path = _normalize_output(output, required=True)
        assert out_path is not None
        return _op_export(in_paths, out_path, opts)

    raise DocumentToolError(
        'INVALID_OPERATION',
        f'不支持的 PDF 操作：{operation}（支持 inspect/extract/merge/split/export）',
        {'operation': operation},
    )


def _cli_main() -> int:
    signal.signal(signal.SIGTERM, _handle_cancel_signal)
    signal.signal(signal.SIGINT, _handle_cancel_signal)

    real_stdout = sys.stdout
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        sys.stdout = sys.stderr
        result = run(
            req.get('operation', ''),
            req.get('inputs', []),
            req.get('output'),
            req.get('options') or {},
        )
        payload = {'ok': True, 'result': result}
        exit_code = 0
    except DocumentToolError as exc:
        payload = {
            'ok': False,
            'error': {'code': exc.code, 'message': exc.message, 'details': exc.details},
        }
        exit_code = 1
    except KeyboardInterrupt:
        payload = {
            'ok': False,
            'error': {'code': 'CANCELLED', 'message': 'PDF 任务已取消', 'details': {}},
        }
        exit_code = 1
    except Exception as exc:
        payload = {
            'ok': False,
            'error': {'code': 'INTERNAL_ERROR', 'message': str(exc), 'details': {}},
        }
        exit_code = 1
    finally:
        sys.stdout = real_stdout

    real_stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
    real_stdout.flush()
    return exit_code


if __name__ == '__main__':
    raise SystemExit(_cli_main())
