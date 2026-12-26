"""Shared contract helpers for Open Skydive local document modules.

Zero third-party dependencies: uses Python standard library only so runner.py and
modules (sheet.py, word.py, slides.py, pdf.py) can import this safely even when
optional document libraries are not yet installed.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import re
import zipfile
from pathlib import Path
from typing import Any

CONTRACT_VERSION = 1
ALLOWED_MODULES = ('sheet', 'word', 'slides', 'pdf')
OPERATION_PATTERN = re.compile(r'^[a-zA-Z][a-zA-Z0-9_-]{0,63}$')
OOXML_EXTENSIONS = frozenset({'.xlsx', '.xlsm', '.docx', '.docm', '.pptx', '.pptm'})
MACRO_EXTENSIONS = frozenset({'.xlsm', '.docm', '.pptm'})

MAX_SUMMARY_CHARS = 2000
MAX_WARNING_CHARS = 500
MAX_WARNINGS = 64
MAX_CHANGES = 500
MAX_PREVIEW_BYTES = 256 * 1024


class DocumentToolError(Exception):
  """Structured user-facing error raised by document modules or runner."""

  def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
    super().__init__(message)
    self.code = str(code or 'TOOL_ERROR')
    self.message = sanitize_text(message or self.code, MAX_SUMMARY_CHARS)
    self.details = details if isinstance(details, dict) else {}

  def to_dict(self) -> dict[str, Any]:
    return {
      'code': self.code,
      'message': self.message,
      'details': self.details,
    }


def sanitize_text(value: Any, max_len: int = MAX_SUMMARY_CHARS) -> str:
  text = str(value if value is not None else '')
  cleaned = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+', ' ', text).strip()
  if len(cleaned) > max_len:
    return cleaned[: max(0, max_len - 1)] + '…'
  return cleaned


def require_dependency(
  import_name: str,
  package_name: str | None = None,
  module_name: str | None = None,
):
  """Import an optional Python package or raise a structured MISSING_DEPENDENCY error."""
  pkg = package_name or import_name
  try:
    return importlib.import_module(import_name)
  except Exception as exc:
    raise DocumentToolError(
      'MISSING_DEPENDENCY',
      f'缺少文档扩展依赖 {pkg}，请先安装或导入本地文档运行环境',
      {
        'importName': import_name,
        'package': pkg,
        'module': module_name or '',
        'cause': sanitize_text(str(exc), 300),
      },
    ) from exc


def make_result(
  summary: str,
  changes: list[Any] | None = None,
  warnings: list[str] | None = None,
  preview: dict[str, Any] | None = None,
) -> dict[str, Any]:
  """Construct a contract-compliant module return dictionary."""
  return normalize_result(
    {
      'summary': summary,
      'changes': list(changes or []),
      'warnings': list(warnings or []),
      'preview': dict(preview or {}),
    }
  )


def _json_safe(value: Any, depth: int = 0) -> Any:
  if depth > 8:
    return sanitize_text(value, 200)
  if value is None or isinstance(value, (bool, int, float)):
    return value
  if isinstance(value, str):
    return sanitize_text(value, 4000)
  if isinstance(value, Path):
    return value.name
  if isinstance(value, (list, tuple)):
    return [_json_safe(item, depth + 1) for item in value[:MAX_CHANGES]]
  if isinstance(value, dict):
    out = {}
    for idx, (key, val) in enumerate(value.items()):
      if idx >= 200:
        break
      out[sanitize_text(key, 120)] = _json_safe(val, depth + 1)
    return out
  return sanitize_text(value, 500)


def normalize_result(raw: Any) -> dict[str, Any]:
  """Validate and normalize a module result into the shared contract shape."""
  if not isinstance(raw, dict):
    raise DocumentToolError('INVALID_RESULT', '文档模块必须返回包含 summary/changes/warnings/preview 的字典')

  summary = sanitize_text(raw.get('summary', ''), MAX_SUMMARY_CHARS)
  raw_changes = raw.get('changes', [])
  if not isinstance(raw_changes, list):
    raise DocumentToolError('INVALID_RESULT', '返回结果中的 changes 必须是列表')
  raw_warnings = raw.get('warnings', [])
  if not isinstance(raw_warnings, list):
    raise DocumentToolError('INVALID_RESULT', '返回结果中的 warnings 必须是列表')
  raw_preview = raw.get('preview', {})
  if raw_preview is None:
    raw_preview = {}
  if not isinstance(raw_preview, dict):
    raise DocumentToolError('INVALID_RESULT', '返回结果中的 preview 必须是对象')

  changes = [_json_safe(item) for item in raw_changes[:MAX_CHANGES]]
  warnings = [sanitize_text(item, MAX_WARNING_CHARS) for item in raw_warnings[:MAX_WARNINGS] if str(item).strip()]
  if len(raw_changes) > MAX_CHANGES:
    warnings.append(f'变更条目过多，预览仅展示前 {MAX_CHANGES} 项（共 {len(raw_changes)} 项）')

  preview = _json_safe(raw_preview)
  encoded = json.dumps(preview, ensure_ascii=False).encode('utf-8')
  if len(encoded) > MAX_PREVIEW_BYTES:
    preview = {
      'truncated': True,
      'bytes': len(encoded),
      'keys': list(preview.keys())[:32],
    }
    warnings.append('预览数据过大，已自动摘要截断')

  return {
    'summary': summary or '操作已完成',
    'changes': changes,
    'warnings': warnings,
    'preview': preview,
  }


def sha256_file(path: Path) -> str:
  digest = hashlib.sha256()
  with path.open('rb') as handle:
    while True:
      chunk = handle.read(65536)
      if not chunk:
        break
      digest.update(chunk)
  return digest.hexdigest()


def is_within_dir(target: Path, root: Path) -> bool:
  try:
    target.resolve().relative_to(root.resolve())
    return True
  except ValueError:
    return False


def _has_symlink_component(path: Path, stop_at: Path | None = None) -> bool:
  current = path
  stop = stop_at.resolve() if stop_at is not None else None
  while True:
    if current.is_symlink():
      return True
    if stop is not None:
      try:
        if current.resolve() == stop:
          return False
      except OSError:
        return True
    parent = current.parent
    if parent == current:
      return False
    current = parent


def ensure_read_only_inputs(inputs: list[Path], temp_root: Path | None = None) -> list[Path]:
  """Verify all inputs exist, are regular non-symlink files, and return Path list."""
  verified: list[Path] = []
  for raw in inputs:
    path = Path(raw)
    if path.is_symlink() or not path.exists() or not path.is_file():
      raise DocumentToolError('INVALID_INPUT', f'输入文件不存在或不是普通文件: {path.name}')
    if temp_root is not None:
      if not is_within_dir(path, temp_root) or _has_symlink_component(path, temp_root):
        raise DocumentToolError('OUT_OF_BOUNDS', f'输入文件越界或经过符号链接: {path.name}')
    verified.append(path)
  return verified


def validate_output_target(output: Path | None, temp_root: Path, read_only: bool) -> Path | None:
  """Enforce contract output rules: None for read-only, non-existent file inside temp_root for writes."""
  if read_only:
    if output is not None:
      raise DocumentToolError('INVALID_OUTPUT', '只读操作不得指定输出路径')
    return None
  if output is None:
    raise DocumentToolError('INVALID_OUTPUT', '写入操作必须分配临时输出路径')
  path = Path(output)
  if path.exists() or path.is_symlink():
    raise DocumentToolError('OUTPUT_EXISTS', f'临时输出文件已存在: {path.name}')
  parent = path.parent
  if not parent.exists() or not parent.is_dir():
    raise DocumentToolError('INVALID_OUTPUT', '临时输出目录不存在')
  if not is_within_dir(parent, temp_root) or _has_symlink_component(parent, temp_root):
    raise DocumentToolError('OUT_OF_BOUNDS', f'输出路径越界或包含符号链接: {path.name}')
  if not is_within_dir(path, temp_root):
    raise DocumentToolError('OUT_OF_BOUNDS', f'输出路径越界: {path.name}')
  return path


def inspect_ooxml_safety(path: Path) -> dict[str, Any]:
  """Inspect OOXML package metadata without executing or modifying the file."""
  ext = path.suffix.lower()
  result = {
    'checked': False,
    'hasMacros': ext in MACRO_EXTENSIONS,
    'hasExternalLinks': False,
    'hasEmbeddedObjects': False,
    'zipPathUnsafe': False,
    'warnings': [],
  }
  if ext not in OOXML_EXTENSIONS:
    return result

  result['checked'] = True
  if result['hasMacros']:
    result['warnings'].append(f'{path.name} 为含宏格式 ({ext})，不会执行或静默改写宏')

  if not zipfile.is_zipfile(path):
    return result

  try:
    with zipfile.ZipFile(path, 'r') as archive:
      for info in archive.infolist():
        name = info.filename.replace('\\', '/')
        if name.startswith('/') or '..' in Path(name).parts:
          result['zipPathUnsafe'] = True
          result['warnings'].append(f'{path.name} 包含越界压缩成员路径: {sanitize_text(name, 120)}')
          continue
        lower = name.lower()
        if lower.endswith('vbaproject.bin') or lower.endswith('vbadata.xml') or '/macros/' in lower:
          result['hasMacros'] = True
        if '/embeddings/' in lower or lower.startswith('embeddings/'):
          result['hasEmbeddedObjects'] = True
        if lower.endswith('.rels') and info.file_size <= 2 * 1024 * 1024:
          data = archive.read(info).decode('utf-8', errors='ignore')
          if 'TargetMode="External"' in data or "TargetMode='External'" in data:
            result['hasExternalLinks'] = True
  except zipfile.BadZipFile:
    result['warnings'].append(f'{path.name} 不是有效的 OOXML 压缩包')
  except OSError as exc:
    result['warnings'].append(f'无法检查 {path.name} 的安全结构: {sanitize_text(exc, 120)}')

  if result['hasMacros'] and not any('宏' in w for w in result['warnings']):
    result['warnings'].append(f'{path.name} 包含宏组件，禁止静默修改或触发执行')
  if result['hasExternalLinks']:
    result['warnings'].append(f'{path.name} 包含外部链接，不会自动访问或静默改写')
  if result['hasEmbeddedObjects']:
    result['warnings'].append(f'{path.name} 包含嵌入对象，不会自动触发或静默改写')
  return result


def verify_output_file(path: Path, temp_root: Path) -> dict[str, Any]:
  """Verify a staged output file exists, stays inside temp_root, and passes basic structural check."""
  if path.is_symlink():
    raise DocumentToolError('OUTPUT_VERIFY_FAILED', f'暂存输出为符号链接，已拒绝: {path.name}')
  if not path.exists() or not path.is_file():
    raise DocumentToolError('OUTPUT_VERIFY_FAILED', f'工具未生成暂存输出文件: {path.name}')
  if not is_within_dir(path, temp_root) or _has_symlink_component(path, temp_root):
    raise DocumentToolError('OUT_OF_BOUNDS', f'暂存输出文件越界: {path.name}')

  size = path.stat().st_size
  if size <= 0:
    raise DocumentToolError('OUTPUT_VERIFY_FAILED', f'暂存输出文件为空: {path.name}')

  ext = path.suffix.lower()
  format_check = 'non-empty-file'
  if ext in {'.xlsx', '.docx', '.pptx'}:
    try:
      with zipfile.ZipFile(path, 'r') as archive:
        bad = archive.testzip()
        if bad is not None:
          raise DocumentToolError('OUTPUT_VERIFY_FAILED', f'输出文档压缩成员损坏: {bad}')
        if not archive.namelist():
          raise DocumentToolError('OUTPUT_VERIFY_FAILED', '输出文档压缩包为空')
      format_check = 'ooxml-zip-ok'
    except zipfile.BadZipFile as exc:
      raise DocumentToolError('OUTPUT_VERIFY_FAILED', f'输出文档不是有效的 {ext} 文件') from exc
  elif ext == '.pdf':
    with path.open('rb') as handle:
      header = handle.read(8)
    if not header.startswith(b'%PDF-'):
      raise DocumentToolError('OUTPUT_VERIFY_FAILED', '输出 PDF 缺少标准 %PDF- 文件头')
    format_check = 'pdf-header-ok'
  elif ext in {'.csv', '.txt', '.json', '.md'}:
    with path.open('rb') as handle:
      sample = handle.read(4096)
    try:
      sample.decode('utf-8')
      format_check = 'utf8-ok'
    except UnicodeDecodeError:
      format_check = 'bytes-ok'

  return {
    'path': str(path),
    'name': path.name,
    'size': size,
    'sha256': sha256_file(path),
    'verified': True,
    'formatCheck': format_check,
  }
