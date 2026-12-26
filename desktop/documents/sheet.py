"""Excel (.xlsx) and CSV (.csv) spreadsheet tool for Open Skydive.

Implements the shared document tool contract:
    def run(operation, inputs, output, options) -> dict

Supports read-only inspection/summarization and staged-copy write operations
(sort, filter, fill, highlight, write, quotes) with Unicode/Chinese header
support, untouched style/formula preservation, strict non-formula handling for
external text, and hard stops on macro workbooks or unmaintainable formula
references.
"""

from __future__ import annotations

import csv
import importlib
import io
import math
import re
import statistics
import zipfile
from copy import copy
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

# Reuse 17's shared helpers when available in the integrated tree; provide a
# minimal stdlib-compatible fallback so sheet.py also runs standalone.
try:
  from shared import (  # type: ignore[import-not-found]
    DocumentToolError,
    inspect_ooxml_safety,
    make_result,
    require_dependency,
    sanitize_text,
  )
except ImportError:
  _MAX_SUMMARY_CHARS = 2000
  _MAX_WARNING_CHARS = 500
  _MAX_WARNINGS = 64
  _MAX_CHANGES = 500

  def sanitize_text(value: Any, max_len: int = _MAX_SUMMARY_CHARS) -> str:
    text = str(value if value is not None else '')
    cleaned = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+', ' ', text).strip()
    if len(cleaned) > max_len:
      return cleaned[: max(0, max_len - 1)] + '…'
    return cleaned

  class DocumentToolError(Exception):
    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None):
      super().__init__(message)
      self.code = str(code or 'TOOL_ERROR')
      self.message = sanitize_text(message or self.code, _MAX_SUMMARY_CHARS)
      self.details = details if isinstance(details, dict) else {}

    def to_dict(self) -> dict[str, Any]:
      return {'code': self.code, 'message': self.message, 'details': self.details}

  def require_dependency(import_name: str, package_name: str | None = None, module_name: str | None = None):
    pkg = package_name or import_name
    try:
      return importlib.import_module(import_name)
    except Exception as exc:
      raise DocumentToolError(
        'MISSING_DEPENDENCY',
        f'缺少文档扩展依赖 {pkg}，请先安装或导入本地文档运行环境',
        {'importName': import_name, 'package': pkg, 'module': module_name or '', 'cause': sanitize_text(exc, 300)},
      ) from exc

  def make_result(
    summary: str,
    changes: list[Any] | None = None,
    warnings: list[str] | None = None,
    preview: dict[str, Any] | None = None,
  ) -> dict[str, Any]:
    return {
      'summary': sanitize_text(summary or '操作已完成', _MAX_SUMMARY_CHARS),
      'changes': list(changes or [])[:_MAX_CHANGES],
      'warnings': [sanitize_text(w, _MAX_WARNING_CHARS) for w in (warnings or [])[:_MAX_WARNINGS] if str(w).strip()],
      'preview': dict(preview or {}),
    }

  def inspect_ooxml_safety(path: Path) -> dict[str, Any]:
    ext = path.suffix.lower()
    result: dict[str, Any] = {
      'checked': False,
      'hasMacros': ext in {'.xlsm', '.xltm', '.xlam'},
      'hasExternalLinks': False,
      'hasEmbeddedObjects': False,
      'zipPathUnsafe': False,
      'warnings': [],
    }
    if ext not in {'.xlsx', '.xlsm', '.xltm', '.xlam'}:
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
    if result['hasMacros'] and not any('宏' in w for w in result['warnings']):
      result['warnings'].append(f'{path.name} 包含宏组件，禁止静默修改或触发执行')
    if result['hasExternalLinks']:
      result['warnings'].append(f'{path.name} 包含外部链接，不会自动访问或静默改写')
    if result['hasEmbeddedObjects']:
      result['warnings'].append(f'{path.name} 包含嵌入对象，不会自动触发或静默改写')
    return result


SUPPORTED_OPERATIONS = frozenset({'inspect', 'summarize', 'sort', 'filter', 'fill', 'highlight', 'write', 'quotes'})
MACRO_SHEET_EXTENSIONS = frozenset({'.xlsm', '.xltm', '.xlam', '.xlsb'})
XLSX_EXTENSIONS = frozenset({'.xlsx', '.xlsm', '.xltx', '.xltm'})
CSV_EXTENSIONS = frozenset({'.csv', '.tsv'})

# External text starting with any of these characters could be parsed by Excel as a formula.
_FORMULA_TRIGGER_PREFIXES = ('=', '+', '-', '@', '\t', '\r')
_NUMERIC_LITERAL_RE = re.compile(r'^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$')
_CURRENCY_NUM_RE = re.compile(r'^\s*[¥$€£￥]?\s*([+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)\s*(%|USD|CNY|RMB|EUR|元|美元)?\s*$', re.IGNORECASE)
_LEAD_TIME_RE = re.compile(
  r'^\s*(\d+(?:\.\d+)?)\s*(?:business\s+days?|work(?:ing)?\s+days?|days?|d|hours?|hrs?|h|weeks?|wks?|w|工作日|天|日|小时|周)?\s*$',
  re.IGNORECASE,
)

# Formula parsing & safety patterns.
_STRING_LITERAL_RE = re.compile(r'"(?:[^"]|"")*"')
_DYNAMIC_REF_FUNC_RE = re.compile(r'\b(OFFSET|INDIRECT|ADDRESS|ROW|ROWS|COLUMN|COLUMNS)\s*\(', re.IGNORECASE)
_DANGEROUS_FUNC_RE = re.compile(
  r'\b(WEBSERVICE|HYPERLINK|IMPORTXML|IMPORTHTML|IMPORTDATA|IMPORTRANGE|CALL|REGISTER\.ID|EXEC|CMD|SHELL|SQL\.REQUEST|RTD)\s*\(',
  re.IGNORECASE,
)
_ORDER_INVARIANT_FUNCS = frozenset(
  {'SUM', 'AVERAGE', 'AVG', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'COUNTIF', 'COUNTIFS', 'SUMIF', 'SUMIFS', 'MEDIAN', 'PRODUCT', 'SUBTOTAL'}
)
_ALLOWED_FILL_FUNCS = _ORDER_INVARIANT_FUNCS | frozenset({'IF', 'AND', 'OR', 'NOT', 'ROUND', 'ABS', 'IFERROR', 'INT', 'MOD', 'MINIFS', 'MAXIFS'})
_FUNC_CALL_RE = re.compile(r'([A-Za-z_][A-Za-z0-9_.]*)\s*\(')
_CELL_REF_TOKEN_RE = re.compile(
  r"(?:(?:'((?:[^']|'')*)'|([A-Za-z0-9_.\u4e00-\u9fff]+))!)?"
  r'(\$?)([A-Za-z]{1,3})(\$?)(\d+)'
  r'(?::(\$?)([A-Za-z]{1,3})(\$?)(\d+))?'
)
_A1_CELL_RE = re.compile(r'^\$?([A-Za-z]{1,3})\$?(\d+)$')
_A1_RANGE_RE = re.compile(r'^\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$')
_INLINE_RULE_RE = re.compile(r'^\s*(>=|<=|!=|<>|==|=|>|<|contains|not_contains|startswith|endswith)\s*(.+?)\s*$', re.IGNORECASE)

_DEFAULT_HIGHLIGHT_FILL = 'FFFDE2E2'
_DEFAULT_HIGHLIGHT_FONT = 'FF991B1B'
_WINNER_FILL = 'FFDCFCE7'
_WINNER_FONT = 'FF166534'
_HEADER_FILL = 'FFE8F1EB'
_HEADER_FONT = 'FF123D32'

_QUOTE_HEADER_ALIASES = {
  'vendor': ('vendor', 'supplier', 'name', '供应商', '厂商', '商家', '品牌', '名称'),
  'unit_price': ('unit price', 'unit_price', 'unitprice', 'price', '单价', '每套单价', '报价单价'),
  'quantity': ('quantity', 'qty', 'count', '数量', '套数', '采购数量'),
  'shipping': ('shipping', 'freight', 'delivery fee', 'delivery', '运费', '固定运费', '配送费', '物流费'),
  'lead_time': ('lead time', 'lead_time', 'leadtime', 'delivery days', 'days', '时限', '交期', '交货期', '交付天数', '交货天数', '天数'),
}


def _col_to_index(col: str) -> int:
  idx = 0
  for ch in col.upper():
    if not ('A' <= ch <= 'Z'):
      raise DocumentToolError('INVALID_OPTIONS', f'无效的列标识: {col}')
    idx = idx * 26 + (ord(ch) - ord('A') + 1)
  return idx


def _index_to_col(idx: int) -> str:
  if idx < 1:
    raise DocumentToolError('INVALID_OPTIONS', f'无效的列序号: {idx}')
  out = []
  n = idx
  while n > 0:
    n, rem = divmod(n - 1, 26)
    out.append(chr(ord('A') + rem))
  return ''.join(reversed(out))


def _normalize_color(color: str | None, default: str | None = None) -> str | None:
  if not color:
    return default
  raw = str(color).strip().lstrip('#').upper()
  if len(raw) == 6 and re.fullmatch(r'[0-9A-F]{6}', raw):
    return 'FF' + raw
  if len(raw) == 8 and re.fullmatch(r'[0-9A-F]{8}', raw):
    return raw
  raise DocumentToolError('INVALID_OPTIONS', f'无效的颜色值: {color}（请使用 6 位或 8 位十六进制颜色，例如 #FDE2E2）')


def _parse_range(range_str: str) -> tuple[int, int, int, int]:
  text = str(range_str or '').strip()
  if '!' in text:
    text = text.rsplit('!', 1)[1]
  match = _A1_RANGE_RE.match(text)
  if not match:
    raise DocumentToolError('INVALID_OPTIONS', f'无效的单元格区域格式: {range_str}')
  c1 = _col_to_index(match.group(1))
  r1 = int(match.group(2))
  c2 = _col_to_index(match.group(3)) if match.group(3) else c1
  r2 = int(match.group(4)) if match.group(4) else r1
  if r1 < 1 or r2 < 1 or c1 < 1 or c2 < 1:
    raise DocumentToolError('INVALID_OPTIONS', f'区域行列号必须大于 0: {range_str}')
  return min(r1, r2), min(c1, c2), max(r1, r2), max(c1, c2)


def _format_range(min_row: int, min_col: int, max_row: int, max_col: int) -> str:
  return f'{_index_to_col(min_col)}{min_row}:{_index_to_col(max_col)}{max_row}'


def _parse_number(value: Any) -> float | None:
  if value is None or isinstance(value, bool):
    return None
  if isinstance(value, (int, float, Decimal)):
    num = float(value)
    return num if math.isfinite(num) else None
  text = str(value).strip()
  if not text:
    return None
  if text.lower() in {'free', '免费', '包邮', '免运费'}:
    return 0.0
  m = _CURRENCY_NUM_RE.match(text)
  if not m:
    return None
  num = float(m.group(1).replace(',', ''))
  if m.group(2) == '%':
    num = num / 100.0
  return num if math.isfinite(num) else None


def _parse_lead_time_days(value: Any) -> float | None:
  if value is None or isinstance(value, bool):
    return None
  if isinstance(value, (int, float, Decimal)):
    num = float(value)
    return num if math.isfinite(num) else None
  text = str(value).strip()
  if not text:
    return None
  m = _LEAD_TIME_RE.match(text)
  if not m:
    return None
  num = float(m.group(1))
  lower = text.lower()
  if any(unit in lower for unit in ('hour', 'hr', '小时')) or re.search(r'\d\s*h$', lower):
    return num / 24.0
  if any(unit in lower for unit in ('week', 'wk', '周')) or re.search(r'\d\s*w$', lower):
    return num * 7.0
  return num


def _clean_number(num: float) -> int | float:
  if not math.isfinite(num):
    return 0
  rounded = round(num, 10)
  if float(rounded).is_integer():
    return int(rounded)
  return round(num, 6)


def _cell_json_value(value: Any) -> Any:
  if value is None or isinstance(value, (bool, int, float)):
    return value
  if isinstance(value, Decimal):
    return _clean_number(float(value))
  if isinstance(value, (datetime, date)):
    return value.isoformat()
  return str(value)


def _needs_formula_neutralization(text: str) -> bool:
  if not text:
    return False
  stripped_left = text.lstrip(' ')
  if not stripped_left:
    return False
  first = text[0]
  if first in _FORMULA_TRIGGER_PREFIXES or stripped_left[0] == '=':
    # Real negative/positive numbers like "-12.5" are numbers, not formulas.
    if _NUMERIC_LITERAL_RE.match(text.strip()):
      return False
    return True
  return False


def _write_literal_cell(cell, value: Any, warnings: list[str] | None = None, *, context: str = '') -> None:
  """Write an external/plain value so it is NEVER interpreted as an Excel formula."""
  if isinstance(value, str):
    if _needs_formula_neutralization(value):
      cell.value = value
      cell.data_type = 's'
      cell.quotePrefix = True
      if warnings is not None:
        loc = f'（{context}）' if context else ''
        msg = f'外部文本以公式触发字符开头{loc}，已强制按纯文本写入而未作为公式执行'
        if msg not in warnings:
          warnings.append(msg)
      return
    cell.value = value
    cell.data_type = 's'
    return
  cell.value = value


def _csv_safe_cell(value: Any, warnings: list[str] | None = None) -> str:
  if value is None:
    return ''
  if isinstance(value, bool):
    return 'TRUE' if value else 'FALSE'
  if isinstance(value, (int, float, Decimal)):
    return str(_clean_number(float(value)))
  if isinstance(value, (datetime, date)):
    return value.isoformat()
  text = str(value)
  if _needs_formula_neutralization(text):
    if warnings is not None:
      msg = '外部文本以公式触发字符开头，CSV 输出已添加前导单引号以防表格软件将其执行为公式'
      if msg not in warnings:
        warnings.append(msg)
    return "'" + text
  return text


def _validate_explicit_formula(formula: str) -> str:
  text = str(formula or '').strip()
  if not text.startswith('='):
    raise DocumentToolError('INVALID_OPTIONS', f'公式必须以 "=" 开头: {sanitize_text(text, 80)}')
  stripped = _STRING_LITERAL_RE.sub('""', text)
  if '[' in stripped or ']' in stripped:
    raise DocumentToolError('UNMAINTAINABLE_FORMULA', f'禁止写入包含外部工作簿引用的公式: {sanitize_text(text, 100)}')
  if '!' in stripped and any(tok in stripped.lower() for tok in ('http:', 'https:', 'file:', '|')):
    raise DocumentToolError('UNMAINTAINABLE_FORMULA', f'禁止写入包含外部链接或 DDE 指令的公式: {sanitize_text(text, 100)}')
  if _DANGEROUS_FUNC_RE.search(stripped):
    raise DocumentToolError('UNMAINTAINABLE_FORMULA', f'公式包含受限外部/执行函数，已拒绝: {sanitize_text(text, 100)}')
  for match in _FUNC_CALL_RE.finditer(stripped):
    fn = match.group(1).upper()
    if fn not in _ALLOWED_FILL_FUNCS:
      raise DocumentToolError('UNMAINTAINABLE_FORMULA', f'公式包含未允许的函数 {fn}，已拒绝: {sanitize_text(text, 100)}')
  return text


def _check_input_safety(path: Path, *, allow_macros: bool) -> dict[str, Any]:
  ext = path.suffix.lower()
  safety = inspect_ooxml_safety(path)
  if ext in MACRO_SHEET_EXTENSIONS:
    safety['hasMacros'] = True
    if not any('宏' in w for w in safety['warnings']):
      safety['warnings'].append(f'{path.name} 为含宏表格格式 ({ext})，不会执行或静默改写宏')
  if safety.get('zipPathUnsafe'):
    raise DocumentToolError('OUT_OF_BOUNDS', f'检测到不安全的压缩包路径: {path.name}')
  if safety.get('hasMacros') and not allow_macros:
    raise DocumentToolError(
      'MACRO_BLOCKED',
      f'{path.name} 包含宏（VBA / {ext}），已停止写入以避免静默破坏或触发宏；请仅执行只读检查',
      {'file': path.name, 'ext': ext},
    )
  return safety


def _read_csv_file(path: Path) -> tuple[list[list[str]], str, str, list[str]]:
  raw = path.read_bytes()
  warnings: list[str] = []
  encoding = 'utf-8-sig'
  text: str | None = None
  for enc in ('utf-8-sig', 'gb18030'):
    try:
      text = raw.decode(enc)
      encoding = enc
      break
    except UnicodeDecodeError:
      continue
  if text is None:
    text = raw.decode('utf-8', errors='replace')
    encoding = 'utf-8-replace'
    warnings.append(f'{path.name} 编码无法无损识别，已回退为 UTF-8 替换解码')
  elif encoding == 'gb18030':
    warnings.append(f'{path.name} 检测为 GB18030 编码，已按中文兼容编码读取')

  delimiter = '\t' if path.suffix.lower() == '.tsv' else ','
  sample = text[:4096]
  if path.suffix.lower() != '.tsv' and sample.strip():
    try:
      sniffed = csv.Sniffer().sniff(sample, delimiters=',;\t|')
      delimiter = sniffed.delimiter
    except csv.Error:
      delimiter = ','

  rows = list(csv.reader(io.StringIO(text), delimiter=delimiter))
  return rows, encoding, delimiter, warnings


def _write_csv_file(path: Path, rows: list[list[Any]], delimiter: str = ',', warnings: list[str] | None = None) -> None:
  with path.open('w', encoding='utf-8', newline='') as handle:
    writer = csv.writer(handle, delimiter=delimiter)
    for row in rows:
      writer.writerow([_csv_safe_cell(cell, warnings) for cell in row])


def _load_openpyxl():
  return require_dependency('openpyxl', 'openpyxl', 'sheet')


def _open_workbook(path: Path, *, read_only: bool = False, data_only: bool = False):
  openpyxl = _load_openpyxl()
  try:
    return openpyxl.load_workbook(path, read_only=read_only, data_only=data_only)
  except zipfile.BadZipFile as exc:
    raise DocumentToolError('FILE_CORRUPT', f'无法解析工作簿 {path.name}：不是有效的 .xlsx 文件') from exc
  except Exception as exc:
    msg = str(exc)
    if 'encrypted' in msg.lower() or 'password' in msg.lower():
      raise DocumentToolError('ENCRYPTED_FILE', f'工作簿 {path.name} 已加密，暂不支持自动解密') from exc
    raise DocumentToolError('FILE_CORRUPT', f'无法打开工作簿 {path.name}: {sanitize_text(exc, 240)}') from exc


def _select_sheet(wb, sheet_opt: Any):
  if sheet_opt is None or sheet_opt == '':
    return wb.active
  if isinstance(sheet_opt, int):
    if 0 <= sheet_opt < len(wb.sheetnames):
      return wb[wb.sheetnames[sheet_opt]]
    raise DocumentToolError('INVALID_OPTIONS', f'工作表索引超出范围: {sheet_opt}')
  name = str(sheet_opt).strip()
  if name in wb.sheetnames:
    return wb[name]
  # Case-insensitive fallback
  lower_map = {s.lower(): s for s in wb.sheetnames}
  if name.lower() in lower_map:
    return wb[lower_map[name.lower()]]
  raise DocumentToolError('INVALID_OPTIONS', f'未找到工作表 "{name}"，可用工作表: {", ".join(wb.sheetnames)}')


def _resolve_column_index(column_spec: Any, headers: list[str], min_col: int = 1, max_col: int | None = None) -> int:
  """Resolve a column header name (Unicode/Chinese supported), A1 letter, or 1-based index to absolute 1-based col."""
  if column_spec is None or column_spec == '':
    raise DocumentToolError('INVALID_OPTIONS', '缺少列标识 column')
  if isinstance(column_spec, int):
    col_idx = column_spec
    if col_idx < 1:
      raise DocumentToolError('INVALID_OPTIONS', f'列序号必须 >= 1: {column_spec}')
    return col_idx

  raw = str(column_spec).strip()
  # 1. Exact header match
  for offset, header in enumerate(headers):
    if header == raw:
      return min_col + offset
  # 2. Normalized (trimmed / case-insensitive) header match
  raw_norm = re.sub(r'\s+', ' ', raw).lower()
  for offset, header in enumerate(headers):
    if re.sub(r'\s+', ' ', header).lower() == raw_norm:
      return min_col + offset
  # 3. Column letter (e.g. "B", "AA")
  if re.fullmatch(r'[A-Za-z]{1,3}', raw):
    idx = _col_to_index(raw)
    if max_col is None or idx <= max(max_col, 16384):
      return idx
  # 4. Numeric string (1-based index)
  if raw.isdigit() and int(raw) >= 1:
    return int(raw)
  raise DocumentToolError('INVALID_OPTIONS', f'未找到列 "{raw}"，当前表头: {", ".join(headers[:20])}')


def _is_formula_value(value: Any) -> bool:
  if isinstance(value, str) and value.startswith('='):
    return True
  cls_name = value.__class__.__name__
  return cls_name in {'ArrayFormula', 'DataTableFormula'}


def _strip_sheet_quotes(name: str) -> str:
  return name.replace("''", "'")


def _extract_formula_refs(formula: str, default_sheet: str) -> tuple[list[dict[str, Any]], bool]:
  """Parse cell/range references inside a formula; returns (refs, has_external_or_dynamic)."""
  stripped = _STRING_LITERAL_RE.sub('""', formula)
  if '[' in stripped or ']' in stripped:
    return [], True
  if _DYNAMIC_REF_FUNC_RE.search(stripped):
    return [], True
  # Detect whole-column / whole-row range like A:B or 2:5 which cannot be safely shifted
  if re.search(r'(?<![A-Za-z0-9_])\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}(?![A-Za-z0-9_])', stripped):
    return [], True
  if re.search(r'(?<![A-Za-z0-9_])\$?\d+:\$?\d+(?![A-Za-z0-9_])', stripped):
    return [], True

  refs: list[dict[str, Any]] = []
  for m in _CELL_REF_TOKEN_RE.finditer(stripped):
    quoted_sheet, plain_sheet, c1_abs, c1, r1_abs, r1, c2_abs, c2, r2_abs, r2 = m.groups()
    target_sheet = _strip_sheet_quotes(quoted_sheet) if quoted_sheet is not None else (plain_sheet or default_sheet)
    row1 = int(r1)
    col1 = _col_to_index(c1)
    is_range = c2 is not None and r2 is not None
    row2 = int(r2) if is_range else row1
    col2 = _col_to_index(c2) if is_range else col1
    refs.append(
      {
        'sheet': target_sheet,
        'isRange': is_range,
        'row1': min(row1, row2),
        'row2': max(row1, row2),
        'col1': min(col1, col2),
        'col2': max(col1, col2),
        'r1Abs': bool(r1_abs),
        'r2Abs': bool(r2_abs) if is_range else bool(r1_abs),
        'raw': m.group(0),
      }
    )
  return refs, False


def _outer_functions(formula: str) -> set[str]:
  stripped = _STRING_LITERAL_RE.sub('""', formula)
  return {m.group(1).upper() for m in _FUNC_CALL_RE.finditer(stripped)}


def _check_row_mutation_formula_safety(
  wb,
  target_ws,
  start_row: int,
  end_row: int,
  min_col: int,
  max_col: int,
  *,
  mode: str,
) -> None:
  """Stop with UNMAINTAINABLE_FORMULA / UNMAINTAINABLE_LAYOUT if reordering/filtering rows would corrupt references."""
  # 1. Merged cells intersecting modified rows cannot be reliably reordered/filtered.
  for merged in target_ws.merged_cells.ranges:
    if merged.min_row <= end_row and merged.max_row >= start_row and merged.min_col <= max_col and merged.max_col >= min_col:
      raise DocumentToolError(
        'UNMAINTAINABLE_LAYOUT',
        f'工作表 "{target_ws.title}" 的合并单元格 {merged.coord} 与待处理行区域重叠，已停止以避免破坏表格结构',
        {'sheet': target_ws.title, 'mergedRange': merged.coord},
      )

  target_title_lower = target_ws.title.lower()

  # 2. Inspect every formula in the entire workbook.
  for ws in wb.worksheets:
    is_target_sheet = ws.title == target_ws.title
    for row in ws.iter_rows():
      for cell in row:
        val = cell.value
        if val is None:
          continue
        cls_name = val.__class__.__name__
        if cls_name in {'ArrayFormula', 'DataTableFormula'}:
          raise DocumentToolError(
            'UNMAINTAINABLE_FORMULA',
            f'检测到数组/数据表公式 ({ws.title}!{cell.coordinate})，无法在行重排或筛选后可靠维护引用，已停止操作',
            {'sheet': ws.title, 'cell': cell.coordinate, 'type': cls_name},
          )
        if not (isinstance(val, str) and val.startswith('=')):
          continue

        refs, unsafe_dynamic = _extract_formula_refs(val, ws.title)
        in_target_block = is_target_sheet and (start_row <= cell.row <= end_row) and (min_col <= cell.column <= max_col)

        if unsafe_dynamic:
          if in_target_block or target_title_lower in val.lower() or is_target_sheet:
            raise DocumentToolError(
              'UNMAINTAINABLE_FORMULA',
              f'单元格 {ws.title}!{cell.coordinate} 包含动态/整列或外部工作簿公式 ({sanitize_text(val, 80)})，无法可靠维护引用，已停止操作',
              {'sheet': ws.title, 'cell': cell.coordinate, 'formula': sanitize_text(val, 160)},
            )
          continue

        target_refs = [ref for ref in refs if ref['sheet'].lower() == target_title_lower]
        if not target_refs:
          continue

        if in_target_block:
          # Inside a moved/filtered row: only pure same-row relative refs (plus fixed absolute refs outside block) are safe.
          for ref in target_refs:
            overlaps_block = ref['row1'] <= end_row and ref['row2'] >= start_row
            if not overlaps_block:
              if not (ref['r1Abs'] and ref['r2Abs']):
                raise DocumentToolError(
                  'UNMAINTAINABLE_FORMULA',
                  f'单元格 {ws.title}!{cell.coordinate} 的公式 {sanitize_text(val, 80)} 引用了排序区域外的相对行 {ref["raw"]}，行移动后引用会漂移，已停止操作',
                  {'sheet': ws.title, 'cell': cell.coordinate, 'formula': sanitize_text(val, 160), 'ref': ref['raw']},
                )
              continue
            # Overlaps the sorted/filtered block: must stay strictly on the SAME row and NOT be row-anchored ($r).
            if ref['row1'] != cell.row or ref['row2'] != cell.row or ref['r1Abs'] or ref['r2Abs']:
              raise DocumentToolError(
                'UNMAINTAINABLE_FORMULA',
                f'单元格 {ws.title}!{cell.coordinate} 的公式 {sanitize_text(val, 80)} 包含跨行或绝对行引用 {ref["raw"]}，重排/筛选后无法可靠维护，已停止操作',
                {'sheet': ws.title, 'cell': cell.coordinate, 'formula': sanitize_text(val, 160), 'ref': ref['raw']},
              )
        else:
          # Outside the target block (another row on the same sheet, or another sheet entirely).
          funcs = _outer_functions(val)
          only_invariant_funcs = bool(funcs) and funcs.issubset(_ORDER_INVARIANT_FUNCS)
          for ref in target_refs:
            overlaps_block = ref['row1'] <= end_row and ref['row2'] >= start_row and ref['col1'] <= max_col and ref['col2'] >= min_col
            if not overlaps_block:
              continue
            # For sort, an order-invariant aggregate spanning the ENTIRE sorted block (e.g. SUM(E2:E501)) stays valid.
            covers_full_span = ref['isRange'] and ref['row1'] <= start_row and ref['row2'] >= end_row
            if mode == 'sort' and covers_full_span and only_invariant_funcs:
              continue
            raise DocumentToolError(
              'UNMAINTAINABLE_FORMULA',
              f'外部单元格 {ws.title}!{cell.coordinate} 的公式 {sanitize_text(val, 80)} 引用了受影响区域中的 {ref["raw"]}，重排或筛选后会破坏计算语义，已停止操作',
              {'sheet': ws.title, 'cell': cell.coordinate, 'formula': sanitize_text(val, 160), 'ref': ref['raw']},
            )


def _translate_same_row_formula(formula: str, old_row: int, new_row: int, target_sheet: str) -> str:
  """Translate relative same-row cell references from old_row to new_row while preserving quoted literals."""
  if old_row == new_row:
    return formula
  target_lower = target_sheet.lower()
  parts: list[str] = []
  last = 0
  # Split around quoted string literals so strings are untouched.
  for str_match in _STRING_LITERAL_RE.finditer(formula):
    segment = formula[last : str_match.start()]
    parts.append(_translate_formula_segment(segment, old_row, new_row, target_lower))
    parts.append(str_match.group(0))
    last = str_match.end()
  parts.append(_translate_formula_segment(formula[last:], old_row, new_row, target_lower))
  return ''.join(parts)


def _translate_formula_segment(segment: str, old_row: int, new_row: int, target_lower: str) -> str:
  def repl(m: re.Match[str]) -> str:
    quoted_sheet, plain_sheet, c1_abs, c1, r1_abs, r1, c2_abs, c2, r2_abs, r2 = m.groups()
    sheet = _strip_sheet_quotes(quoted_sheet) if quoted_sheet is not None else plain_sheet
    if sheet is not None and sheet.lower() != target_lower:
      return m.group(0)
    prefix = ''
    if quoted_sheet is not None:
      prefix = f"'{quoted_sheet}'!"
    elif plain_sheet is not None:
      prefix = f'{plain_sheet}!'
    nr1 = str(new_row) if (not r1_abs and int(r1) == old_row) else r1
    first = f'{prefix}{c1_abs}{c1}{r1_abs}{nr1}'
    if c2 is not None and r2 is not None:
      nr2 = str(new_row) if (not r2_abs and int(r2) == old_row) else r2
      return f'{first}:{c2_abs}{c2}{r2_abs}{nr2}'
    return first

  return _CELL_REF_TOKEN_RE.sub(repl, segment)


def _snapshot_cell(cell) -> dict[str, Any]:
  return {
    'value': cell.value,
    'data_type': cell.data_type,
    'quotePrefix': bool(cell.quotePrefix),
    'number_format': cell.number_format,
    'font': copy(cell.font) if cell.has_style else None,
    'fill': copy(cell.fill) if cell.has_style else None,
    'border': copy(cell.border) if cell.has_style else None,
    'alignment': copy(cell.alignment) if cell.has_style else None,
    'protection': copy(cell.protection) if cell.has_style else None,
    'comment': copy(cell.comment) if cell.comment is not None else None,
    'hyperlink': copy(cell.hyperlink) if cell.hyperlink is not None else None,
  }


def _restore_cell(cell, snap: dict[str, Any], *, old_row: int | None = None, new_row: int | None = None, sheet_name: str = '') -> None:
  val = snap['value']
  if (
    old_row is not None
    and new_row is not None
    and snap['data_type'] == 'f'
    and isinstance(val, str)
    and val.startswith('=')
  ):
    val = _translate_same_row_formula(val, old_row, new_row, sheet_name)
    cell.value = val
  elif snap['data_type'] == 's' and isinstance(val, str):
    cell.value = val
    cell.data_type = 's'
  else:
    cell.value = val

  if snap['font'] is not None:
    cell.font = copy(snap['font'])
  if snap['fill'] is not None:
    cell.fill = copy(snap['fill'])
  if snap['border'] is not None:
    cell.border = copy(snap['border'])
  if snap['alignment'] is not None:
    cell.alignment = copy(snap['alignment'])
  if snap['protection'] is not None:
    cell.protection = copy(snap['protection'])
  if snap['number_format'] is not None:
    cell.number_format = snap['number_format']
  cell.quotePrefix = bool(snap['quotePrefix'])
  cell.comment = copy(snap['comment']) if snap['comment'] is not None else None
  cell.hyperlink = copy(snap['hyperlink']) if snap['hyperlink'] is not None else None


def _detect_table_bounds_xlsx(ws, options: dict[str, Any]) -> tuple[int, int, int, int, int]:
  """Returns (header_row, data_start_row, max_row, min_col, max_col)."""
  range_opt = options.get('range')
  has_header = options.get('hasHeader', True) is not False
  header_opt = options.get('headerRow')

  if range_opt:
    r1, c1, r2, c2 = _parse_range(range_opt)
    header_row = int(header_opt) if header_opt is not None else (r1 if has_header else 0)
    data_start = max(r1, header_row + 1) if has_header and header_row >= r1 else r1
    return header_row, data_start, r2, c1, c2

  max_row = ws.max_row or 0
  max_col = ws.max_column or 0
  if max_row == 0 or max_col == 0:
    return 0, 1, 0, 1, 0

  header_row = int(header_opt) if header_opt is not None else (1 if has_header else 0)
  data_start = (header_row + 1) if (has_header and header_row >= 1) else 1
  return header_row, data_start, max_row, 1, max_col


def _read_headers_xlsx(ws, header_row: int, min_col: int, max_col: int) -> list[str]:
  if header_row < 1 or max_col < min_col:
    return [_index_to_col(c) for c in range(min_col, max_col + 1)]
  headers: list[str] = []
  for c in range(min_col, max_col + 1):
    val = ws.cell(row=header_row, column=c).value
    headers.append(str(val).strip() if val is not None and str(val).strip() else _index_to_col(c))
  return headers


def _sort_key(value: Any, *, descending: bool = False, nulls_last: bool = True) -> tuple[int, int, Any]:
  is_empty = value is None or (isinstance(value, str) and value.strip() == '')
  if is_empty:
    return (1 if nulls_last else -1, 0, '')

  if isinstance(value, (datetime, date)):
    ts = value.timestamp() if isinstance(value, datetime) else datetime(value.year, value.month, value.day).timestamp()
    return (0, 0, -ts if descending else ts)

  num = _parse_number(value)
  if num is not None:
    return (0, 1, -num if descending else num)

  text = str(value).strip()
  # For descending strings, invert code points via tuple of negated ordinals for exact Unicode desc ordering.
  if descending:
    return (0, 2, tuple(-ord(ch) for ch in text.casefold()) + (1,))
  return (0, 2, text.casefold())


def _normalize_filter_specs(options: dict[str, Any]) -> tuple[list[dict[str, Any]], str]:
  raw = options.get('filters') or options.get('where') or options.get('conditions')
  logic = str(options.get('logic', 'and')).strip().lower()
  if logic not in {'and', 'or'}:
    raise DocumentToolError('INVALID_OPTIONS', f'不支持的筛选逻辑 logic: {logic}（仅支持 and / or）')

  specs: list[dict[str, Any]] = []
  if isinstance(raw, list):
    for item in raw:
      if isinstance(item, dict):
        specs.append(dict(item))
  elif isinstance(raw, dict):
    specs.append(dict(raw))
  elif options.get('column') is not None and options.get('rule') is not None:
    specs.append({'column': options['column'], 'rule': options['rule'], 'value': options.get('value')})
  return specs, logic


def _parse_rule_spec(spec: dict[str, Any]) -> dict[str, Any]:
  out = dict(spec)
  if 'op' in out and out['op']:
    out['op'] = str(out['op']).strip().lower()
    return out
  rule = out.get('rule')
  if isinstance(rule, dict):
    merged = {**out, **rule}
    merged['op'] = str(merged.get('op', 'eq')).strip().lower()
    return merged
  if isinstance(rule, str):
    text = rule.strip()
    lower = text.lower()
    if lower in {'overdue', '逾期'}:
      out['op'] = 'overdue'
      return out
    if lower in {'negative', '负数'}:
      out['op'] = 'lt'
      out['value'] = 0
      return out
    if lower in {'zero', '零'}:
      out['op'] = 'eq'
      out['value'] = 0
      return out
    if lower in {'empty', 'missing', 'blank', '空值'}:
      out['op'] = 'empty'
      return out
    if lower in {'not_empty', 'nonempty', '非空'}:
      out['op'] = 'not_empty'
      return out
    if lower in {'duplicate', 'duplicates', '重复'}:
      out['op'] = 'duplicate'
      return out
    if lower in {'outlier', 'anomaly', '异常'}:
      out['op'] = 'outlier'
      return out
    m = _INLINE_RULE_RE.match(text)
    if m:
      op_map = {
        '=': 'eq',
        '==': 'eq',
        '!=': 'ne',
        '<>': 'ne',
        '>': 'gt',
        '>=': 'gte',
        '<': 'lt',
        '<=': 'lte',
        'contains': 'contains',
        'not_contains': 'not_contains',
        'startswith': 'startswith',
        'endswith': 'endswith',
      }
      out['op'] = op_map[m.group(1).lower()]
      raw_val = m.group(2).strip().strip('"\'')
      parsed_num = _parse_number(raw_val)
      out['value'] = parsed_num if parsed_num is not None and out['op'] in {'gt', 'gte', 'lt', 'lte'} else raw_val
      return out
    out['op'] = 'contains'
    out['value'] = text
    return out
  if 'value' in out:
    out['op'] = 'eq'
    return out
  raise DocumentToolError('INVALID_OPTIONS', f'无效的筛选/标色规则: {sanitize_text(spec, 120)}')


def _compute_column_stats_context(column_values: list[Any]) -> dict[str, Any]:
  counts: dict[str, int] = {}
  nums: list[float] = []
  for val in column_values:
    if val is None or (isinstance(val, str) and not val.strip()):
      continue
    key = str(val).strip().casefold()
    counts[key] = counts.get(key, 0) + 1
    num = _parse_number(val)
    if num is not None:
      nums.append(num)
  low_fence = high_fence = None
  if len(nums) >= 4:
    sorted_nums = sorted(nums)
    q1 = statistics.quantiles(sorted_nums, n=4)[0]
    q3 = statistics.quantiles(sorted_nums, n=4)[2]
    iqr = q3 - q1
    if iqr > 0:
      low_fence = q1 - 1.5 * iqr
      high_fence = q3 + 1.5 * iqr
    else:
      mean = statistics.fmean(sorted_nums)
      stdev = statistics.pstdev(sorted_nums)
      if stdev > 0:
        low_fence = mean - 2.5 * stdev
        high_fence = mean + 2.5 * stdev
  return {'counts': counts, 'low_fence': low_fence, 'high_fence': high_fence}


def _match_condition(value: Any, spec: dict[str, Any], col_ctx: dict[str, Any] | None = None) -> bool:
  op = spec['op']
  target = spec.get('value')
  is_empty = value is None or (isinstance(value, str) and value.strip() == '')

  if op == 'empty':
    return is_empty
  if op == 'not_empty':
    return not is_empty
  if op == 'overdue':
    if is_empty:
      return False
    text = str(value).strip().casefold()
    if any(tok in text for tok in ('overdue', 'late', 'expired', 'delay', '异常', '逾期', '超时', '超期', '告警')):
      return True
    if isinstance(value, (datetime, date)):
      d = value.date() if isinstance(value, datetime) else value
      return d < date.today()
    return False
  if op == 'duplicate':
    if is_empty or not col_ctx:
      return False
    return col_ctx['counts'].get(str(value).strip().casefold(), 0) > 1
  if op == 'outlier':
    num = _parse_number(value)
    if num is None or not col_ctx:
      return False
    low, high = col_ctx.get('low_fence'), col_ctx.get('high_fence')
    if low is None or high is None:
      return False
    return num < low or num > high

  if is_empty:
    return False

  if op in {'gt', 'gte', 'lt', 'lte', 'between'}:
    lhs = _parse_number(value)
    if lhs is None:
      return False
    if op == 'between':
      if not isinstance(target, (list, tuple)) or len(target) != 2:
        raise DocumentToolError('INVALID_OPTIONS', 'between 规则需要 [min, max] 两个数值')
      lo, hi = _parse_number(target[0]), _parse_number(target[1])
      if lo is None or hi is None:
        raise DocumentToolError('INVALID_OPTIONS', 'between 规则边界必须是有效数字')
      return lo <= lhs <= hi
    rhs = _parse_number(target)
    if rhs is None:
      raise DocumentToolError('INVALID_OPTIONS', f'比较规则 {op} 需要数值参数，实际收到: {target}')
    if op == 'gt':
      return lhs > rhs
    if op == 'gte':
      return lhs >= rhs
    if op == 'lt':
      return lhs < rhs
    return lhs <= rhs

  lhs_text = str(value).strip()
  lhs_cf = lhs_text.casefold()
  if op in {'eq', 'ne'}:
    lhs_num = _parse_number(value)
    rhs_num = _parse_number(target)
    if lhs_num is not None and rhs_num is not None:
      eq = math.isclose(lhs_num, rhs_num, rel_tol=1e-9, abs_tol=1e-9)
    else:
      eq = lhs_cf == str(target if target is not None else '').strip().casefold()
    return eq if op == 'eq' else not eq
  if op == 'contains':
    return str(target or '').strip().casefold() in lhs_cf
  if op == 'not_contains':
    return str(target or '').strip().casefold() not in lhs_cf
  if op == 'startswith':
    return lhs_cf.startswith(str(target or '').strip().casefold())
  if op == 'endswith':
    return lhs_cf.endswith(str(target or '').strip().casefold())
  if op in {'in', 'not_in'}:
    if not isinstance(target, (list, tuple, set)):
      raise DocumentToolError('INVALID_OPTIONS', f'{op} 规则需要列表值')
    items = {str(x).strip().casefold() for x in target}
    present = lhs_cf in items
    return present if op == 'in' else not present
  if op == 'regex':
    try:
      return bool(re.search(str(target or ''), lhs_text))
    except re.error as exc:
      raise DocumentToolError('INVALID_OPTIONS', f'无效的正则表达式: {exc}') from exc
  raise DocumentToolError('INVALID_OPTIONS', f'不支持的条件运算符: {op}')


def _evaluate_row_filters(
  row_values: list[Any],
  parsed_filters: list[tuple[int, dict[str, Any], dict[str, Any]]],
  logic: str,
) -> bool:
  if not parsed_filters:
    return True
  results = [_match_condition(row_values[idx], spec, ctx) for idx, spec, ctx in parsed_filters]
  return all(results) if logic == 'and' else any(results)


def _prepare_filters_for_matrix(
  headers: list[str],
  rows: list[list[Any]],
  options: dict[str, Any],
  min_col: int = 1,
) -> tuple[list[tuple[int, dict[str, Any], dict[str, Any]]], str]:
  raw_specs, logic = _normalize_filter_specs(options)
  prepared: list[tuple[int, dict[str, Any], dict[str, Any]]] = []
  for raw_spec in raw_specs:
    spec = _parse_rule_spec(raw_spec)
    col_abs = _resolve_column_index(spec.get('column'), headers, min_col=min_col, max_col=min_col + len(headers) - 1)
    rel_idx = col_abs - min_col
    if rel_idx < 0 or rel_idx >= len(headers):
      raise DocumentToolError('INVALID_OPTIONS', f'列 {spec.get("column")} 超出数据范围')
    col_vals = [r[rel_idx] if rel_idx < len(r) else None for r in rows]
    ctx = _compute_column_stats_context(col_vals) if spec['op'] in {'duplicate', 'outlier'} else {}
    prepared.append((rel_idx, spec, ctx))
  return prepared, logic


def _build_column_summary(headers: list[str], rows: list[list[Any]], target_indices: list[int] | None = None) -> dict[str, dict[str, Any]]:
  indices = target_indices if target_indices is not None else list(range(len(headers)))
  stats: dict[str, dict[str, Any]] = {}
  for idx in indices:
    if idx < 0 or idx >= len(headers):
      continue
    name = headers[idx]
    non_empty = 0
    nums: list[float] = []
    for row in rows:
      val = row[idx] if idx < len(row) else None
      if val is not None and not (isinstance(val, str) and not val.strip()):
        non_empty += 1
      num = _parse_number(val)
      if num is not None:
        nums.append(num)
    entry: dict[str, Any] = {
      'count': len(rows),
      'nonEmpty': non_empty,
      'numericCount': len(nums),
    }
    if nums:
      total = sum(nums)
      entry.update(
        {
          'sum': _clean_number(total),
          'avg': _clean_number(total / len(nums)),
          'min': _clean_number(min(nums)),
          'max': _clean_number(max(nums)),
        }
      )
    stats[name] = entry
  return stats


def _detect_quote_columns(headers: list[str], col_overrides: dict[str, Any] | None = None) -> dict[str, int | None]:
  overrides = col_overrides if isinstance(col_overrides, dict) else {}
  norm_headers = [re.sub(r'\s+', ' ', h).strip().lower() for h in headers]
  resolved: dict[str, int | None] = {}
  for key, aliases in _QUOTE_HEADER_ALIASES.items():
    override = overrides.get(key) or overrides.get(re.sub(r'_([a-z])', lambda m: m.group(1).upper(), key))
    if override is not None:
      resolved[key] = _resolve_column_index(override, headers, min_col=1, max_col=len(headers)) - 1
      continue
    found = None
    for idx, nh in enumerate(norm_headers):
      if nh in aliases or any(alias in nh for alias in aliases):
        found = idx
        break
    resolved[key] = found
  return resolved


def _evaluate_quotes_records(
  headers: list[str],
  rows: list[list[Any]],
  options: dict[str, Any],
) -> dict[str, Any]:
  col_map = _detect_quote_columns(headers, options.get('columns'))
  if col_map['vendor'] is None or col_map['unit_price'] is None:
    raise DocumentToolError(
      'INVALID_OPTIONS',
      f'无法识别报价表的供应商或单价列，请在 options.columns 中指定（当前表头: {", ".join(headers)}）',
    )

  default_qty = _parse_number(options.get('quantity'))
  max_lead_time = _parse_lead_time_days(options.get('maxLeadTime', options.get('maxDays')))
  budget = _parse_number(options.get('budget', options.get('maxBudget', options.get('maxTotal'))))
  use_row_qty = bool(options.get('useRowQuantity', default_qty is None))

  evaluated: list[dict[str, Any]] = []
  for row_idx, row in enumerate(rows):
    vendor_raw = row[col_map['vendor']] if col_map['vendor'] < len(row) else None
    if vendor_raw is None or not str(vendor_raw).strip():
      continue
    vendor = str(vendor_raw).strip()
    unit_price = _parse_number(row[col_map['unit_price']] if col_map['unit_price'] < len(row) else None)
    if unit_price is None:
      raise DocumentToolError('INVALID_INPUT', f'第 {row_idx + 2} 行供应商 "{vendor}" 的单价无法解析为数值')

    row_qty = (
      _parse_number(row[col_map['quantity']] if col_map['quantity'] < len(row) else None)
      if col_map['quantity'] is not None
      else None
    )
    qty = row_qty if (use_row_qty and row_qty is not None) else (default_qty if default_qty is not None else (row_qty if row_qty is not None else 1.0))

    shipping = 0.0
    if col_map['shipping'] is not None and col_map['shipping'] < len(row):
      parsed_ship = _parse_number(row[col_map['shipping']])
      if parsed_ship is not None:
        shipping = parsed_ship

    lead_days = None
    if col_map['lead_time'] is not None and col_map['lead_time'] < len(row):
      lead_days = _parse_lead_time_days(row[col_map['lead_time']])

    total = unit_price * qty + shipping
    reasons: list[str] = []
    if max_lead_time is not None:
      if lead_days is None:
        reasons.append('缺少交货时限')
      elif lead_days > max_lead_time + 1e-9:
        reasons.append(f'超时限({ _clean_number(lead_days) }天>{ _clean_number(max_lead_time) }天)')
    if budget is not None and total > budget + 1e-9:
      reasons.append(f'超预算({ _clean_number(total) }>{ _clean_number(budget) })')

    qualified = len(reasons) == 0
    evaluated.append(
      {
        'vendor': vendor,
        'unitPrice': _clean_number(unit_price),
        'quantity': _clean_number(qty),
        'shipping': _clean_number(shipping),
        'leadTimeDays': _clean_number(lead_days) if lead_days is not None else None,
        'total': _clean_number(total),
        'qualified': qualified,
        'status': '符合条件' if qualified else '；'.join(reasons),
        'reasons': reasons,
      }
    )

  qualified_rows = sorted(
    [r for r in evaluated if r['qualified']],
    key=lambda r: (r['total'], r['leadTimeDays'] if r['leadTimeDays'] is not None else float('inf'), r['vendor'].casefold()),
  )
  disqualified_rows = sorted(
    [r for r in evaluated if not r['qualified']],
    key=lambda r: (r['total'], r['vendor'].casefold()),
  )
  ranked = qualified_rows + disqualified_rows
  winner = qualified_rows[0] if qualified_rows else None
  if winner is not None:
    rationale = f"{winner['quantity']} x {winner['unitPrice']} + {winner['shipping']} = {winner['total']}"
    if winner['leadTimeDays'] is not None:
      rationale += f" ({winner['leadTimeDays']} days)"
    winner = {**winner, 'rationale': rationale}

  return {
    'winner': winner,
    'qualifiedCount': len(qualified_rows),
    'totalQuotes': len(evaluated),
    'constraints': {
      'quantity': _clean_number(default_qty) if default_qty is not None else None,
      'maxLeadTime': _clean_number(max_lead_time) if max_lead_time is not None else None,
      'budget': _clean_number(budget) if budget is not None else None,
    },
    'ranked': ranked,
    'disqualified': disqualified_rows,
  }


def _op_inspect(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is not None:
    raise DocumentToolError('INVALID_OUTPUT', 'inspect 为只读操作，不得指定输出路径')
  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'inspect 需要至少一个输入文件')
  src = inputs[0]
  ext = src.suffix.lower()
  max_rows = max(1, min(int(options.get('maxRows', options.get('limit', 50))), 200))
  offset = max(0, int(options.get('offset', 0)))

  if ext in CSV_EXTENSIONS:
    rows, encoding, delimiter, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    header_row = int(options.get('headerRow', 1)) if has_header else 0
    if has_header and header_row >= 1 and len(rows) >= header_row:
      headers = [h.strip() or _index_to_col(i + 1) for i, h in enumerate(rows[header_row - 1])]
      body = rows[header_row:]
    else:
      max_c = max((len(r) for r in rows), default=0)
      headers = [_index_to_col(i + 1) for i in range(max_c)]
      body = rows

    prepared_filters, logic = _prepare_filters_for_matrix(headers, body, options, min_col=1)
    matched = [r for r in body if _evaluate_row_filters(r, prepared_filters, logic)] if prepared_filters else body
    sliced = matched[offset : offset + max_rows]
    max_c = max(len(headers), max((len(r) for r in rows), default=0))
    return make_result(
      f'CSV 文件 {src.name}：共 {len(body)} 行数据、{len(headers)} 列（表头：{", ".join(headers[:8])}）',
      changes=[],
      warnings=warnings,
      preview={
        'format': 'csv',
        'file': src.name,
        'encoding': encoding,
        'delimiter': delimiter,
        'sheets': [{'name': 'Sheet1', 'rows': len(rows), 'cols': max_c}],
        'sheet': 'Sheet1',
        'range': _format_range(1, 1, max(1, len(rows)), max(1, max_c)),
        'headers': headers,
        'totalRows': len(body),
        'matchedRows': len(matched),
        'rows': sliced,
        'formulaCount': 0,
        'mergedRanges': [],
        'safety': {'hasMacros': False, 'hasExternalLinks': False, 'hasEmbeddedObjects': False},
      },
    )

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=True)
    warnings = list(safety.get('warnings', []))
    if ext == '.xlsb':
      raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持二进制工作簿格式 {ext}，请另存为 .xlsx 后再检查')

    wb = _open_workbook(src, read_only=False, data_only=False)
    try:
      sheets_meta = [{'name': ws.title, 'rows': ws.max_row or 0, 'cols': ws.max_column or 0} for ws in wb.worksheets]
      ws = _select_sheet(wb, options.get('sheet'))
      header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws, options)
      headers = _read_headers_xlsx(ws, header_row, min_col, max_col) if max_col >= min_col else []

      all_body: list[list[Any]] = []
      formula_count = 0
      for r in range(data_start, max_row + 1):
        row_vals = []
        for c in range(min_col, max_col + 1):
          cell = ws.cell(row=r, column=c)
          if cell.data_type == 'f' or _is_formula_value(cell.value):
            formula_count += 1
          row_vals.append(_cell_json_value(cell.value))
        all_body.append(row_vals)

      prepared_filters, logic = _prepare_filters_for_matrix(headers, all_body, options, min_col=min_col)
      matched = [r for r in all_body if _evaluate_row_filters(r, prepared_filters, logic)] if prepared_filters else all_body
      sliced = matched[offset : offset + max_rows]
      merged_ranges = [str(rng.coord) for rng in ws.merged_cells.ranges]
      if merged_ranges:
        warnings.append(f'工作表 "{ws.title}" 包含 {len(merged_ranges)} 处合并单元格')

      return make_result(
        f'工作簿 {src.name} 共 {len(sheets_meta)} 个工作表；当前表 "{ws.title}" {len(all_body)} 行数据、{len(headers)} 列',
        changes=[],
        warnings=warnings,
        preview={
          'format': 'xlsx',
          'file': src.name,
          'sheets': sheets_meta,
          'sheet': ws.title,
          'range': _format_range(header_row or data_start, min_col, max(data_start, max_row), max(min_col, max_col)) if max_row else '',
          'headers': headers,
          'totalRows': len(all_body),
          'matchedRows': len(matched),
          'rows': sliced,
          'formulaCount': formula_count,
          'mergedRanges': merged_ranges[:32],
          'safety': {
            'hasMacros': bool(safety.get('hasMacros')),
            'hasExternalLinks': bool(safety.get('hasExternalLinks')),
            'hasEmbeddedObjects': bool(safety.get('hasEmbeddedObjects')),
          },
        },
      )
    finally:
      wb.close()

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _load_table_for_readonly(src: Path, options: dict[str, Any]) -> tuple[str, str, list[str], list[list[Any]], list[str]]:
  """Load (sheet_name, range_str, headers, body_rows, warnings) from CSV or XLSX for read-only stats/quotes."""
  ext = src.suffix.lower()
  if ext in CSV_EXTENSIONS:
    rows, _, _, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    header_row = int(options.get('headerRow', 1)) if has_header else 0
    if has_header and header_row >= 1 and len(rows) >= header_row:
      headers = [h.strip() or _index_to_col(i + 1) for i, h in enumerate(rows[header_row - 1])]
      body = rows[header_row:]
    else:
      max_c = max((len(r) for r in rows), default=0)
      headers = [_index_to_col(i + 1) for i in range(max_c)]
      body = rows
    rng = _format_range(1, 1, max(1, len(rows)), max(1, len(headers)))
    return 'Sheet1', rng, headers, body, warnings

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=True)
    warnings = list(safety.get('warnings', []))
    if ext == '.xlsb':
      raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持二进制工作簿格式 {ext}')
    wb_val = _open_workbook(src, read_only=True, data_only=True)
    wb_raw = _open_workbook(src, read_only=True, data_only=False)
    try:
      ws_val = _select_sheet(wb_val, options.get('sheet'))
      ws_raw = wb_raw[ws_val.title]
      header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws_raw, options)
      raw_rows = list(ws_raw.iter_rows(min_row=1, max_row=max_row, min_col=min_col, max_col=max_col, values_only=True))
      val_rows = list(ws_val.iter_rows(min_row=1, max_row=max_row, min_col=min_col, max_col=max_col, values_only=True))
      if header_row >= 1 and header_row <= len(raw_rows):
        headers = [
          str(v).strip() if v is not None and str(v).strip() else _index_to_col(min_col + i)
          for i, v in enumerate(raw_rows[header_row - 1])
        ]
      else:
        headers = [_index_to_col(c) for c in range(min_col, max_col + 1)]

      uncached_formulas = 0
      body: list[list[Any]] = []
      for r_idx in range(data_start - 1, len(raw_rows)):
        r_raw = raw_rows[r_idx]
        r_val = val_rows[r_idx] if r_idx < len(val_rows) else r_raw
        row_out = []
        for rv, vv in zip(r_raw, r_val):
          if isinstance(rv, str) and rv.startswith('='):
            if vv is not None:
              row_out.append(vv)
            else:
              uncached_formulas += 1
              row_out.append(rv)
          else:
            row_out.append(rv)
        body.append(row_out)
      if uncached_formulas:
        warnings.append(f'检测到 {uncached_formulas} 个未缓存求值结果的公式单元格，统计基于已有数值/缓存值计算')
      rng = _format_range(header_row or data_start, min_col, max(data_start, max_row), max(min_col, max_col))
      return ws_val.title, rng, headers, body, warnings
    finally:
      wb_val.close()
      wb_raw.close()

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _op_summarize(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is not None:
    raise DocumentToolError('INVALID_OUTPUT', 'summarize 为只读统计操作，不得指定输出路径（如需生成工作表请使用 fill/quotes）')
  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'summarize 需要至少一个输入文件')
  sheet_name, rng, headers, body, warnings = _load_table_for_readonly(inputs[0], options)
  prepared_filters, logic = _prepare_filters_for_matrix(headers, body, options, min_col=1)
  matched = [r for r in body if _evaluate_row_filters(r, prepared_filters, logic)] if prepared_filters else body

  col_indices: list[int] | None = None
  if options.get('columns'):
    raw_cols = options['columns'] if isinstance(options['columns'], list) else [options['columns']]
    col_indices = [_resolve_column_index(c, headers, min_col=1, max_col=len(headers)) - 1 for c in raw_cols]

  stats = _build_column_summary(headers, matched, col_indices)

  groups: dict[str, Any] = {}
  group_col = options.get('groupBy')
  if group_col is not None:
    g_idx = _resolve_column_index(group_col, headers, min_col=1, max_col=len(headers)) - 1
    buckets: dict[str, list[list[Any]]] = {}
    for row in matched:
      key = str(row[g_idx]).strip() if g_idx < len(row) and row[g_idx] is not None else '(空)'
      buckets.setdefault(key, []).append(row)
    for key, g_rows in buckets.items():
      groups[key] = {'count': len(g_rows), 'stats': _build_column_summary(headers, g_rows, col_indices)}

  quote_eval = None
  quote_opts = options.get('quote') or options.get('quotes')
  if isinstance(quote_opts, dict):
    quote_eval = _evaluate_quotes_records(headers, matched, quote_opts)

  numeric_parts = [f'{col} 合计 {info["sum"]}' for col, info in stats.items() if 'sum' in info][:4]
  summary = f'工作表 "{sheet_name}" 统计完成：共 {len(body)} 行，匹配 {len(matched)} 行'
  if numeric_parts:
    summary += '；' + '，'.join(numeric_parts)
  if quote_eval and quote_eval.get('winner'):
    w = quote_eval['winner']
    summary += f'；最优报价 {w["vendor"]}（总价 {w["total"]}）'

  preview: dict[str, Any] = {
    'sheet': sheet_name,
    'range': rng,
    'headers': headers,
    'totalRows': len(body),
    'matchedRows': len(matched),
    'stats': stats,
  }
  if groups:
    preview['groups'] = groups
  if quote_eval is not None:
    preview['quoteEvaluation'] = quote_eval

  return make_result(summary, changes=[], warnings=warnings, preview=preview)


def _normalize_sort_keys(options: dict[str, Any], headers: list[str], min_col: int, max_col: int) -> list[tuple[int, bool, str]]:
  raw_by = options.get('by') or options.get('columns')
  default_order = str(options.get('order', options.get('direction', 'asc'))).strip().lower()
  keys: list[tuple[int, bool, str]] = []
  if isinstance(raw_by, list) and raw_by:
    for item in raw_by:
      if isinstance(item, dict):
        col_spec = item.get('column')
        order = str(item.get('order', item.get('direction', default_order))).strip().lower()
      else:
        col_spec = item
        order = default_order
      if order not in {'asc', 'desc'}:
        raise DocumentToolError('INVALID_OPTIONS', f'不支持的排序方向: {order}（仅支持 asc / desc）')
      col_abs = _resolve_column_index(col_spec, headers, min_col=min_col, max_col=max_col)
      keys.append((col_abs, order == 'desc', headers[col_abs - min_col] if min_col <= col_abs <= max_col else _index_to_col(col_abs)))
    return keys

  col_spec = options.get('column')
  if col_spec is None:
    raise DocumentToolError('INVALID_OPTIONS', 'sort 操作需要指定排序列 column（或 by 列表）')
  if default_order not in {'asc', 'desc'}:
    raise DocumentToolError('INVALID_OPTIONS', f'不支持的排序方向: {default_order}（仅支持 asc / desc）')
  col_abs = _resolve_column_index(col_spec, headers, min_col=min_col, max_col=max_col)
  label = headers[col_abs - min_col] if min_col <= col_abs <= max_col else _index_to_col(col_abs)
  return [(col_abs, default_order == 'desc', label)]


def _op_sort(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is None:
    raise DocumentToolError('INVALID_OUTPUT', 'sort 操作需要临时输出路径')
  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'sort 需要至少一个输入文件')
  src = inputs[0]
  ext = src.suffix.lower()
  nulls_last = str(options.get('nulls', 'last')).strip().lower() != 'first'

  if ext in CSV_EXTENSIONS:
    rows, _, delimiter, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    header_row = int(options.get('headerRow', 1)) if has_header else 0
    prefix = rows[:header_row] if (has_header and header_row >= 1) else []
    body = rows[header_row:] if (has_header and header_row >= 1) else rows
    headers = [h.strip() or _index_to_col(i + 1) for i, h in enumerate(prefix[-1])] if prefix else [
      _index_to_col(i + 1) for i in range(max((len(r) for r in body), default=0))
    ]
    sort_keys = _normalize_sort_keys(options, headers, min_col=1, max_col=max(1, len(headers)))

    indexed = list(enumerate(body))
    indexed.sort(
      key=lambda pair: tuple(
        _sort_key(pair[1][col_abs - 1] if col_abs - 1 < len(pair[1]) else None, descending=desc, nulls_last=nulls_last)
        for col_abs, desc, _ in sort_keys
      )
      + (pair[0],)
    )
    sorted_body = [pair[1] for pair in indexed]
    out_rows = prefix + sorted_body
    if output.suffix.lower() == '.xlsx':
      _write_rows_to_new_xlsx(output, 'Sheet1', headers if has_header else None, sorted_body, warnings=warnings)
    else:
      _write_csv_file(output, out_rows, delimiter=delimiter, warnings=warnings)

    key_desc = ', '.join(f'{lbl}({"降序" if desc else "升序"})' for _, desc, lbl in sort_keys)
    return make_result(
      f'已按 {key_desc} 排序 {len(sorted_body)} 行数据（保持整行关联）',
      changes=[{'sheet': 'Sheet1', 'action': 'sort', 'rows': len(sorted_body), 'keys': [k[2] for k in sort_keys]}],
      warnings=warnings,
      preview={'sheet': 'Sheet1', 'headers': headers, 'rowCount': len(sorted_body), 'firstRows': sorted_body[:5], 'lastRows': sorted_body[-3:]},
    )

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=False)
    warnings = list(safety.get('warnings', []))
    wb = _open_workbook(src, read_only=False, data_only=False)
    try:
      ws = _select_sheet(wb, options.get('sheet'))
      header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws, options)
      if max_row < data_start or max_col < min_col:
        wb.save(output)
        return make_result(f'工作表 "{ws.title}" 无可排序数据行', changes=[], warnings=warnings, preview={'sheet': ws.title, 'rowCount': 0})

      headers = _read_headers_xlsx(ws, header_row, min_col, max_col)
      sort_keys = _normalize_sort_keys(options, headers, min_col=min_col, max_col=max_col)

      # Safety check BEFORE modifying a single cell.
      _check_row_mutation_formula_safety(wb, ws, data_start, max_row, min_col, max_col, mode='sort')

      # Read cached values if sorting by a formula column (when cached results exist).
      cached_vals: dict[tuple[int, int], Any] = {}
      if any(ws.cell(row=r, column=col_abs).data_type == 'f' for r in range(data_start, max_row + 1) for col_abs, _, _ in sort_keys):
        wb_cache = _open_workbook(src, read_only=True, data_only=True)
        try:
          ws_cache = wb_cache[ws.title]
          for r_idx, row_vals in enumerate(ws_cache.iter_rows(min_row=data_start, max_row=max_row, min_col=min_col, max_col=max_col, values_only=True), start=data_start):
            for col_abs, _, _ in sort_keys:
              rel = col_abs - min_col
              if 0 <= rel < len(row_vals):
                cached_vals[(r_idx, col_abs)] = row_vals[rel]
        finally:
          wb_cache.close()

      # Snapshot every full row (value, style, formula, comment, hyperlink, row height).
      full_max_col = max(max_col, ws.max_column or max_col) if not options.get('range') else max_col
      row_records = []
      for r in range(data_start, max_row + 1):
        snaps = [_snapshot_cell(ws.cell(row=r, column=c)) for c in range(min_col, full_max_col + 1)]
        row_height = ws.row_dimensions[r].height
        key_tuple = []
        for col_abs, desc, lbl in sort_keys:
          raw_cell = ws.cell(row=r, column=col_abs)
          if raw_cell.data_type == 'f' or _is_formula_value(raw_cell.value):
            cached = cached_vals.get((r, col_abs))
            if cached is None:
              raise DocumentToolError(
                'UNMAINTAINABLE_FORMULA',
                f'排序列 "{lbl}"（{ws.title}!{raw_cell.coordinate}）包含未缓存计算结果的公式 {sanitize_text(raw_cell.value, 80)}，无法可靠按计算值排序，已停止操作',
                {'sheet': ws.title, 'cell': raw_cell.coordinate, 'column': lbl},
              )
            val = cached
          else:
            val = raw_cell.value
          key_tuple.append(_sort_key(val, descending=desc, nulls_last=nulls_last))
        row_records.append((tuple(key_tuple), r, snaps, row_height))

      row_records.sort(key=lambda item: item[0] + (item[1],))

      for offset_idx, (_, orig_row, snaps, row_height) in enumerate(row_records):
        new_row = data_start + offset_idx
        for col_offset, snap in enumerate(snaps):
          c = min_col + col_offset
          _restore_cell(ws.cell(row=new_row, column=c), snap, old_row=orig_row, new_row=new_row, sheet_name=ws.title)
        ws.row_dimensions[new_row].height = row_height

      wb.save(output)
      first_rows = [[_cell_json_value(ws.cell(row=r, column=c).value) for c in range(min_col, max_col + 1)] for r in range(data_start, min(max_row + 1, data_start + 5))]
      last_rows = [[_cell_json_value(ws.cell(row=r, column=c).value) for c in range(min_col, max_col + 1)] for r in range(max(data_start, max_row - 2), max_row + 1)]
      key_desc = ', '.join(f'{lbl}({"降序" if desc else "升序"})' for _, desc, lbl in sort_keys)
      return make_result(
        f'工作表 "{ws.title}" 已按 {key_desc} 排序 {len(row_records)} 行（保留样式、公式与行关联）',
        changes=[
          {
            'sheet': ws.title,
            'action': 'sort',
            'range': _format_range(data_start, min_col, max_row, full_max_col),
            'rows': len(row_records),
            'keys': [{'column': lbl, 'order': 'desc' if desc else 'asc'} for _, desc, lbl in sort_keys],
          }
        ],
        warnings=warnings,
        preview={
          'sheet': ws.title,
          'headers': headers,
          'rowCount': len(row_records),
          'firstRows': first_rows,
          'lastRows': last_rows,
        },
      )
    finally:
      wb.close()

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _op_filter(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'filter 需要至少一个输入文件')
  src = inputs[0]
  ext = src.suffix.lower()
  raw_specs, logic = _normalize_filter_specs(options)
  if not raw_specs:
    raise DocumentToolError('INVALID_OPTIONS', 'filter 操作需要至少一条筛选条件（filters / where）')

  if output is None:
    # Read-only filtered preview.
    sheet_name, rng, headers, body, warnings = _load_table_for_readonly(src, options)
    prepared, logic = _prepare_filters_for_matrix(headers, body, options, min_col=1)
    matched = [r for r in body if _evaluate_row_filters(r, prepared, logic)]
    return make_result(
      f'筛选 "{sheet_name}"：共 {len(body)} 行，命中 {len(matched)} 行',
      changes=[],
      warnings=warnings,
      preview={'sheet': sheet_name, 'range': rng, 'headers': headers, 'totalRows': len(body), 'matchedRows': len(matched), 'rows': matched[:50]},
    )

  if ext in CSV_EXTENSIONS:
    rows, _, delimiter, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    header_row = int(options.get('headerRow', 1)) if has_header else 0
    prefix = rows[:header_row] if (has_header and header_row >= 1) else []
    body = rows[header_row:] if (has_header and header_row >= 1) else rows
    headers = [h.strip() or _index_to_col(i + 1) for i, h in enumerate(prefix[-1])] if prefix else [
      _index_to_col(i + 1) for i in range(max((len(r) for r in body), default=0))
    ]
    prepared, logic = _prepare_filters_for_matrix(headers, body, options, min_col=1)
    matched = [r for r in body if _evaluate_row_filters(r, prepared, logic)]
    if output.suffix.lower() == '.xlsx':
      _write_rows_to_new_xlsx(output, options.get('targetSheet') or 'Sheet1', headers if has_header else None, matched, warnings=warnings)
    else:
      _write_csv_file(output, prefix + matched, delimiter=delimiter, warnings=warnings)
    return make_result(
      f'CSV 筛选完成：共 {len(body)} 行，保留 {len(matched)} 行',
      changes=[{'sheet': 'Sheet1', 'action': 'filter', 'totalRows': len(body), 'matchedRows': len(matched)}],
      warnings=warnings,
      preview={'sheet': 'Sheet1', 'headers': headers, 'totalRows': len(body), 'matchedRows': len(matched), 'rows': matched[:20]},
    )

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=False)
    warnings = list(safety.get('warnings', []))
    wb = _open_workbook(src, read_only=False, data_only=False)
    try:
      ws = _select_sheet(wb, options.get('sheet'))
      header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws, options)
      headers = _read_headers_xlsx(ws, header_row, min_col, max_col)
      target_sheet_name = options.get('targetSheet') or options.get('outputSheet')

      body_matrix = [
        [ws.cell(row=r, column=c).value for c in range(min_col, max_col + 1)]
        for r in range(data_start, max_row + 1)
      ]
      prepared, logic = _prepare_filters_for_matrix(headers, body_matrix, options, min_col=min_col)
      matched_rows = [data_start + i for i, row_vals in enumerate(body_matrix) if _evaluate_row_filters(row_vals, prepared, logic)]

      if target_sheet_name:
        # Non-destructive: keep source sheet untouched, write filtered copy to new sheet.
        dest_name = str(target_sheet_name).strip()
        if dest_name in wb.sheetnames:
          raise DocumentToolError('INVALID_OPTIONS', f'目标工作表 "{dest_name}" 已存在，请换一个工作表名以避免覆盖')
        dst = wb.create_sheet(title=dest_name)
        write_r = 1
        if header_row >= 1:
          for offset_c, c in enumerate(range(min_col, max_col + 1), start=1):
            _restore_cell(dst.cell(row=write_r, column=offset_c), _snapshot_cell(ws.cell(row=header_row, column=c)))
          write_r += 1
        for orig_r in matched_rows:
          for offset_c, c in enumerate(range(min_col, max_col + 1), start=1):
            snap = _snapshot_cell(ws.cell(row=orig_r, column=c))
            _restore_cell(dst.cell(row=write_r, column=offset_c), snap, old_row=orig_r, new_row=write_r, sheet_name=ws.title)
          dst.row_dimensions[write_r].height = ws.row_dimensions[orig_r].height
          write_r += 1
        for offset_c, c in enumerate(range(min_col, max_col + 1), start=1):
          col_letter_src = _index_to_col(c)
          col_letter_dst = _index_to_col(offset_c)
          if col_letter_src in ws.column_dimensions and ws.column_dimensions[col_letter_src].width:
            dst.column_dimensions[col_letter_dst].width = ws.column_dimensions[col_letter_src].width
        wb.save(output)
        preview_rows = [[_cell_json_value(dst.cell(row=r, column=c).value) for c in range(1, max_col - min_col + 2)] for r in range(2 if header_row >= 1 else 1, min(write_r, 22))]
        return make_result(
          f'已将 "{ws.title}" 中命中的 {len(matched_rows)}/{len(body_matrix)} 行写入新工作表 "{dest_name}"（原表保持不变）',
          changes=[{'sheet': dest_name, 'sourceSheet': ws.title, 'action': 'filter', 'matchedRows': len(matched_rows), 'totalRows': len(body_matrix)}],
          warnings=warnings,
          preview={'sheet': dest_name, 'headers': headers, 'totalRows': len(body_matrix), 'matchedRows': len(matched_rows), 'rows': preview_rows},
        )

      # In-place filter on target sheet copy: enforce strict formula & merge safety first.
      _check_row_mutation_formula_safety(wb, ws, data_start, max_row, min_col, max_col, mode='filter')
      kept_snaps = [
        (r, [_snapshot_cell(ws.cell(row=r, column=c)) for c in range(min_col, max_col + 1)], ws.row_dimensions[r].height)
        for r in matched_rows
      ]
      for idx_row, (orig_r, snaps, height) in enumerate(kept_snaps):
        new_r = data_start + idx_row
        for c_off, snap in enumerate(snaps):
          _restore_cell(ws.cell(row=new_r, column=min_col + c_off), snap, old_row=orig_r, new_row=new_r, sheet_name=ws.title)
        ws.row_dimensions[new_r].height = height
      # Clear leftover tail rows cleanly.
      first_clear = data_start + len(kept_snaps)
      for r in range(first_clear, max_row + 1):
        for c in range(min_col, max_col + 1):
          cell = ws.cell(row=r, column=c)
          cell.value = None
      wb.save(output)
      preview_rows = [[_cell_json_value(ws.cell(row=r, column=c).value) for c in range(min_col, max_col + 1)] for r in range(data_start, min(first_clear, data_start + 20))]
      return make_result(
        f'工作表 "{ws.title}" 筛选完成：保留 {len(matched_rows)}/{len(body_matrix)} 行',
        changes=[{'sheet': ws.title, 'action': 'filter', 'matchedRows': len(matched_rows), 'totalRows': len(body_matrix)}],
        warnings=warnings,
        preview={'sheet': ws.title, 'headers': headers, 'totalRows': len(body_matrix), 'matchedRows': len(matched_rows), 'rows': preview_rows},
      )
    finally:
      wb.close()

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _op_highlight(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is None:
    raise DocumentToolError('INVALID_OUTPUT', 'highlight 操作需要临时输出路径')
  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'highlight 需要至少一个输入文件')
  src = inputs[0]
  ext = src.suffix.lower()

  raw_rules = options.get('rules')
  if isinstance(raw_rules, list) and raw_rules:
    rule_items = [dict(r) for r in raw_rules if isinstance(r, dict)]
  elif options.get('column') is not None:
    rule_items = [
      {
        'column': options.get('column'),
        'rule': options.get('rule'),
        'op': options.get('op'),
        'value': options.get('value'),
        'color': options.get('color') or options.get('fillColor'),
        'fontColor': options.get('fontColor'),
        'scope': options.get('scope', 'cell'),
        'label': options.get('label'),
      }
    ]
  else:
    raise DocumentToolError('INVALID_OPTIONS', 'highlight 操作需要指定 column 与 rule（或 rules 列表）')

  if ext in CSV_EXTENSIONS:
    rows, _, delimiter, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    header_row = int(options.get('headerRow', 1)) if has_header else 0
    headers = [h.strip() or _index_to_col(i + 1) for i, h in enumerate(rows[header_row - 1])] if (has_header and header_row >= 1 and rows) else [
      _index_to_col(i + 1) for i in range(max((len(r) for r in rows), default=0))
    ]
    body = rows[header_row:] if (has_header and header_row >= 1) else rows
    if output.suffix.lower() == '.xlsx':
      # Upgrade CSV to XLSX so real cell fill highlighting is written cleanly.
      tmp_wb_path = output
      _write_rows_to_new_xlsx(tmp_wb_path, 'Sheet1', headers if has_header else None, body, warnings=warnings)
      # Re-open and apply highlight on the newly created XLSX.
      res = _apply_highlight_xlsx(tmp_wb_path, tmp_wb_path, rule_items, {**options, 'sheet': 'Sheet1'}, extra_warnings=warnings)
      return res

    # Output is CSV: CSV cannot store fill colors, so append an anomaly flag column and warn.
    warnings.append('CSV 格式不支持单元格底色样式，已新增“异常标记”列记录命中规则；如需真实标色请输出 .xlsx')
    flag_col = options.get('flagColumn', '异常标记')
    out_headers = [*headers, flag_col]
    parsed_rules = []
    for item in rule_items:
      spec = _parse_rule_spec(item)
      c_idx = _resolve_column_index(spec['column'], headers, min_col=1, max_col=len(headers)) - 1
      ctx = _compute_column_stats_context([r[c_idx] if c_idx < len(r) else None for r in body]) if spec['op'] in {'duplicate', 'outlier'} else {}
      parsed_rules.append((c_idx, spec, ctx, item.get('label') or str(item.get('rule') or spec['op'])))
    out_body = []
    matched_count = 0
    for r in body:
      tags = [lbl for c_idx, spec, ctx, lbl in parsed_rules if _match_condition(r[c_idx] if c_idx < len(r) else None, spec, ctx)]
      if tags:
        matched_count += 1
      padded = list(r) + [''] * max(0, len(headers) - len(r))
      out_body.append([*padded, '; '.join(tags)])
    _write_csv_file(output, [out_headers, *out_body], delimiter=delimiter, warnings=warnings)
    return make_result(
      f'CSV 异常标记完成：命中 {matched_count}/{len(body)} 行（已追加列 "{flag_col}"）',
      changes=[{'sheet': 'Sheet1', 'action': 'highlight-flag', 'matchedRows': matched_count}],
      warnings=warnings,
      preview={'sheet': 'Sheet1', 'matchedRows': matched_count, 'totalRows': len(body)},
    )

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=False)
    return _apply_highlight_xlsx(src, output, rule_items, options, extra_warnings=list(safety.get('warnings', [])))

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _apply_highlight_xlsx(
  src: Path,
  output: Path,
  rule_items: list[dict[str, Any]],
  options: dict[str, Any],
  *,
  extra_warnings: list[str] | None = None,
) -> dict[str, Any]:
  openpyxl = _load_openpyxl()
  PatternFill = openpyxl.styles.PatternFill
  Font = openpyxl.styles.Font

  warnings = list(extra_warnings or [])
  wb = _open_workbook(src, read_only=False, data_only=False)
  try:
    ws = _select_sheet(wb, options.get('sheet'))
    header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws, options)
    headers = _read_headers_xlsx(ws, header_row, min_col, max_col)
    if max_row < data_start:
      wb.save(output)
      return make_result(f'工作表 "{ws.title}" 无可标色数据行', changes=[], warnings=warnings, preview={'sheet': ws.title, 'highlightedCells': 0})

    # Also read cached values if any target column contains formulas.
    cached_by_col: dict[int, list[Any]] = {}
    prepared = []
    for item in rule_items:
      spec = _parse_rule_spec(item)
      col_abs = _resolve_column_index(spec.get('column'), headers, min_col=min_col, max_col=max_col)
      fill_hex = _normalize_color(item.get('color') or item.get('fillColor'), _DEFAULT_HIGHLIGHT_FILL)
      font_hex = _normalize_color(item.get('fontColor'), _DEFAULT_HIGHLIGHT_FONT if item.get('fontColor') is not False else None)
      scope = str(item.get('scope', options.get('scope', 'cell'))).strip().lower()
      if scope not in {'cell', 'row'}:
        raise DocumentToolError('INVALID_OPTIONS', f'不支持的标色范围 scope: {scope}（仅支持 cell / row）')
      col_vals = [ws.cell(row=r, column=col_abs).value for r in range(data_start, max_row + 1)]
      if any(isinstance(v, str) and v.startswith('=') for v in col_vals) and col_abs not in cached_by_col:
        wb_cache = _open_workbook(src, read_only=True, data_only=True)
        try:
          ws_c = wb_cache[ws.title]
          cached_by_col[col_abs] = [
            row[0] for row in ws_c.iter_rows(min_row=data_start, max_row=max_row, min_col=col_abs, max_col=col_abs, values_only=True)
          ]
        finally:
          wb_cache.close()
      eval_vals = [
        cached_by_col[col_abs][i] if (col_abs in cached_by_col and i < len(cached_by_col[col_abs]) and cached_by_col[col_abs][i] is not None) else col_vals[i]
        for i in range(len(col_vals))
      ]
      ctx = _compute_column_stats_context(eval_vals) if spec['op'] in {'duplicate', 'outlier'} else {}
      prepared.append((col_abs, spec, ctx, fill_hex, font_hex, scope, eval_vals))

    highlighted_cells = 0
    highlighted_rows: set[int] = set()
    sample_matches: list[dict[str, Any]] = []

    for col_abs, spec, ctx, fill_hex, font_hex, scope, eval_vals in prepared:
      fill = PatternFill(fill_type='solid', fgColor=fill_hex, start_color=fill_hex, end_color=fill_hex)
      for idx, val in enumerate(eval_vals):
        if not _match_condition(val, spec, ctx):
          continue
        r = data_start + idx
        highlighted_rows.add(r)
        cols_to_paint = range(min_col, max_col + 1) if scope == 'row' else [col_abs]
        for c in cols_to_paint:
          cell = ws.cell(row=r, column=c)
          cell.fill = copy(fill)
          if font_hex:
            base = cell.font
            cell.font = Font(
              name=base.name,
              size=base.size,
              bold=base.bold,
              italic=base.italic,
              vertAlign=base.vertAlign,
              underline=base.underline,
              strike=base.strike,
              color=font_hex,
            )
          highlighted_cells += 1
        if len(sample_matches) < 20:
          sample_matches.append({'row': r, 'cell': f'{_index_to_col(col_abs)}{r}', 'value': _cell_json_value(val), 'color': fill_hex})

    wb.save(output)
    return make_result(
      f'工作表 "{ws.title}" 异常标色完成：命中 {len(highlighted_rows)} 行（{highlighted_cells} 个单元格），其余单元格样式与公式保持不变',
      changes=[
        {
          'sheet': ws.title,
          'action': 'highlight',
          'highlightedRows': len(highlighted_rows),
          'highlightedCells': highlighted_cells,
        }
      ],
      warnings=warnings,
      preview={
        'sheet': ws.title,
        'highlightedRows': len(highlighted_rows),
        'highlightedCells': highlighted_cells,
        'samples': sample_matches,
      },
    )
  finally:
    wb.close()


def _infer_total_formula_for_row(headers: list[str], min_col: int, target_col: int, row: int, options: dict[str, Any]) -> str:
  col_map = _detect_quote_columns(headers, options.get('columns'))
  up = col_map.get('unit_price')
  qty = col_map.get('quantity')
  ship = col_map.get('shipping')
  if up is not None and qty is not None:
    up_col = _index_to_col(min_col + up)
    qty_col = _index_to_col(min_col + qty)
    if ship is not None and (min_col + ship) != target_col:
      ship_col = _index_to_col(min_col + ship)
      return f'={up_col}{row}*{qty_col}{row}+{ship_col}{row}'
    return f'={up_col}{row}*{qty_col}{row}'
  # Fallback: SUM across columns immediately to the left (starting after column 1 label if possible).
  start_c = min_col + 1 if (target_col - min_col) >= 2 else min_col
  end_c = max(start_c, target_col - 1)
  return f'=SUM({_index_to_col(start_c)}{row}:{_index_to_col(end_c)}{row})'


def _apply_batch_updates_xlsx(ws, updates: list[Any], headers: list[str], min_col: int, warnings: list[str], overwrite_formulas: bool) -> int:
  written = 0
  for item in updates:
    if not isinstance(item, dict):
      raise DocumentToolError('INVALID_OPTIONS', '批量写入项必须是对象（包含 cell 或 row+column 与 value）')
    if item.get('cell'):
      m = _A1_CELL_RE.match(str(item['cell']).strip())
      if not m:
        raise DocumentToolError('INVALID_OPTIONS', f'无效的单元格坐标: {item["cell"]}')
      col_idx = _col_to_index(m.group(1))
      row_idx = int(m.group(2))
    elif item.get('row') is not None and item.get('column') is not None:
      row_idx = int(item['row'])
      col_idx = _resolve_column_index(item['column'], headers, min_col=min_col)
    else:
      raise DocumentToolError('INVALID_OPTIONS', '写入项必须提供 cell 坐标或 row + column')

    cell = ws.cell(row=row_idx, column=col_idx)
    if (cell.data_type == 'f' or _is_formula_value(cell.value)) and not overwrite_formulas:
      raise DocumentToolError(
        'UNMAINTAINABLE_FORMULA',
        f'目标单元格 {ws.title}!{cell.coordinate} 原先包含公式，已拒绝静默覆盖（如需替换请显式设置 overwriteFormulas: true）',
        {'sheet': ws.title, 'cell': cell.coordinate},
      )

    if 'formula' in item and item['formula'] is not None:
      formula = _validate_explicit_formula(str(item['formula']))
      cell.value = formula
      cell.quotePrefix = False
    else:
      _write_literal_cell(cell, item.get('value'), warnings, context=f'{ws.title}!{cell.coordinate}')
    written += 1
  return written


def _op_fill(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is None:
    raise DocumentToolError('INVALID_OUTPUT', 'fill 操作需要临时输出路径')
  rule = str(options.get('rule', '')).strip().lower()
  if rule == 'quotes':
    return _op_quotes(inputs, output, options)

  if not inputs:
    raise DocumentToolError('INVALID_INPUT', 'fill 需要至少一个输入文件')
  src = inputs[0]
  ext = src.suffix.lower()

  if ext in CSV_EXTENSIONS:
    if output.suffix.lower() != '.xlsx':
      raise DocumentToolError('UNSUPPORTED_FEATURE', '公式填充需要 .xlsx 输出格式，请将输出扩展名设为 .xlsx')
    rows, _, _, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    headers = rows[0] if (has_header and rows) else []
    body = rows[1:] if (has_header and rows) else rows
    _write_rows_to_new_xlsx(output, options.get('sheet') or 'Sheet1', headers if has_header else None, body, warnings=warnings)
    return _apply_fill_xlsx(output, output, options, extra_warnings=warnings)

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=False)
    return _apply_fill_xlsx(src, output, options, extra_warnings=list(safety.get('warnings', [])))

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _apply_fill_xlsx(src: Path, output: Path, options: dict[str, Any], *, extra_warnings: list[str] | None = None) -> dict[str, Any]:
  warnings = list(extra_warnings or [])
  overwrite_formulas = bool(options.get('overwriteFormulas', False))
  wb = _open_workbook(src, read_only=False, data_only=False)
  try:
    ws = _select_sheet(wb, options.get('sheet'))
    # In fill, options['range'] is the target fill area, not a cropped table header slice.
    table_opts = {k: v for k, v in options.items() if k != 'range'}
    header_row, data_start, max_row, min_col, max_col = _detect_table_bounds_xlsx(ws, table_opts)
    headers = _read_headers_xlsx(ws, header_row, min_col, max_col)

    changes: list[dict[str, Any]] = []
    filled_formulas = 0
    written_cells = 0

    # 1. Range / Column formula fill
    formula_template = options.get('formula')
    rule = str(options.get('rule', '')).strip().lower()
    range_opt = options.get('range')
    col_opt = options.get('column')

    if formula_template or rule in {'total', 'sum', 'average', 'avg', 'min', 'max', 'count'}:
      if range_opt:
        r1, c1, r2, c2 = _parse_range(range_opt)
      elif col_opt is not None:
        c1 = c2 = _resolve_column_index(col_opt, headers, min_col=min_col)
        r1 = data_start
        r2 = max(data_start, max_row)
      else:
        raise DocumentToolError('INVALID_OPTIONS', '公式填充需要指定 range 或 column')

      if options.get('header') and header_row >= 1:
        _write_literal_cell(ws.cell(row=header_row, column=c1), str(options['header']), warnings)
        max_col = max(max_col, c1)
        headers = _read_headers_xlsx(ws, header_row, min_col, max_col)

      for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
          cell = ws.cell(row=r, column=c)
          if (cell.data_type == 'f' or _is_formula_value(cell.value)) and not overwrite_formulas:
            raise DocumentToolError(
              'UNMAINTAINABLE_FORMULA',
              f'单元格 {ws.title}!{cell.coordinate} 已有公式，已拒绝静默覆盖（如需替换请显式设置 overwriteFormulas: true）',
              {'sheet': ws.title, 'cell': cell.coordinate},
            )
          if formula_template:
            rendered = str(formula_template).format(
              row=r,
              col=_index_to_col(c),
              start_row=data_start,
              last_row=max_row,
            )
          elif r1 == r2 and r > max_row:
            # Single summary cell below data rows: e.g. =SUM(E2:E501)
            fn = {'total': 'SUM', 'sum': 'SUM', 'average': 'AVERAGE', 'avg': 'AVERAGE', 'min': 'MIN', 'max': 'MAX', 'count': 'COUNT'}[rule]
            rendered = f'={fn}({_index_to_col(c)}{data_start}:{_index_to_col(c)}{max_row})'
          elif rule in {'total', 'sum'}:
            rendered = _infer_total_formula_for_row(headers, min_col, c, r, options)
          else:
            fn = {'average': 'AVERAGE', 'avg': 'AVERAGE', 'min': 'MIN', 'max': 'MAX', 'count': 'COUNT'}[rule]
            start_c = min_col + 1 if (c - min_col) >= 2 else min_col
            end_c = max(start_c, c - 1)
            rendered = f'={fn}({_index_to_col(start_c)}{r}:{_index_to_col(end_c)}{r})'

          validated = _validate_explicit_formula(rendered)
          cell.value = validated
          cell.quotePrefix = False
          filled_formulas += 1

      changes.append({'sheet': ws.title, 'action': 'fill-formula', 'range': _format_range(r1, c1, r2, c2), 'count': filled_formulas})

    # 2. Optional totals/summary row at the bottom
    totals_spec = options.get('totals') or options.get('summaryRow')
    if isinstance(totals_spec, dict) and totals_spec:
      total_row = max(max_row, data_start) + 1
      label_col = min_col
      _write_literal_cell(ws.cell(row=total_row, column=label_col), str(options.get('totalsLabel', '合计')), warnings)
      for col_key, fn_name in totals_spec.items():
        c_idx = _resolve_column_index(col_key, headers, min_col=min_col)
        fn = str(fn_name or 'SUM').strip().upper()
        if fn == 'AVG':
          fn = 'AVERAGE'
        col_let = _index_to_col(c_idx)
        formula = _validate_explicit_formula(f'={fn}({col_let}{data_start}:{col_let}{max_row})')
        ws.cell(row=total_row, column=c_idx).value = formula
        filled_formulas += 1
      changes.append({'sheet': ws.title, 'action': 'totals-row', 'row': total_row, 'columns': list(totals_spec.keys())})

    # 3. Optional batch cell updates (strictly literal unless explicit {"formula": ...})
    raw_updates = options.get('cells') or options.get('updates')
    if isinstance(raw_updates, dict):
      raw_updates = [{'cell': k, 'value': v} for k, v in raw_updates.items()]
    if isinstance(raw_updates, list) and raw_updates:
      written_cells += _apply_batch_updates_xlsx(ws, raw_updates, headers, min_col, warnings, overwrite_formulas)
      changes.append({'sheet': ws.title, 'action': 'batch-write', 'count': written_cells})

    # 4. Optional appendRows
    append_rows = options.get('appendRows')
    if isinstance(append_rows, list) and append_rows:
      next_r = (ws.max_row or 0) + 1
      for row_data in append_rows:
        if isinstance(row_data, dict):
          for col_key, val in row_data.items():
            c_idx = _resolve_column_index(col_key, headers, min_col=min_col)
            _write_literal_cell(ws.cell(row=next_r, column=c_idx), val, warnings, context=f'{ws.title}!{_index_to_col(c_idx)}{next_r}')
            written_cells += 1
        elif isinstance(row_data, list):
          for idx_c, val in enumerate(row_data):
            _write_literal_cell(ws.cell(row=next_r, column=min_col + idx_c), val, warnings, context=f'{ws.title}!{_index_to_col(min_col + idx_c)}{next_r}')
            written_cells += 1
        next_r += 1
      changes.append({'sheet': ws.title, 'action': 'append-rows', 'count': len(append_rows)})

    if not changes:
      raise DocumentToolError('INVALID_OPTIONS', 'fill 操作未指定有效的 formula、rule、totals、cells 或 appendRows')

    wb.save(output)
    return make_result(
      f'工作表 "{ws.title}" 填充完成：写入 {filled_formulas} 个公式、{written_cells} 个数据单元格（未编辑单元格样式与公式已保留）',
      changes=changes,
      warnings=warnings,
      preview={'sheet': ws.title, 'filledFormulas': filled_formulas, 'writtenCells': written_cells, 'changes': changes},
    )
  finally:
    wb.close()


def _write_rows_to_new_xlsx(
  output: Path,
  sheet_name: str,
  headers: list[str] | None,
  rows: list[list[Any]],
  *,
  warnings: list[str] | None = None,
) -> None:
  openpyxl = _load_openpyxl()
  Font = openpyxl.styles.Font
  PatternFill = openpyxl.styles.PatternFill

  wb = openpyxl.Workbook()
  ws = wb.active
  ws.title = str(sheet_name or 'Sheet1')[:31]
  r_cur = 1
  if headers:
    header_fill = PatternFill('solid', fgColor=_HEADER_FILL, start_color=_HEADER_FILL, end_color=_HEADER_FILL)
    header_font = Font(bold=True, color=_HEADER_FONT)
    for c_idx, h in enumerate(headers, start=1):
      cell = ws.cell(row=r_cur, column=c_idx)
      _write_literal_cell(cell, h, warnings, context=f'{ws.title}!{_index_to_col(c_idx)}{r_cur}')
      cell.fill = copy(header_fill)
      cell.font = copy(header_font)
    r_cur += 1

  for row in rows:
    for c_idx, val in enumerate(row, start=1):
      cell = ws.cell(row=r_cur, column=c_idx)
      _write_literal_cell(cell, val, warnings, context=f'{ws.title}!{_index_to_col(c_idx)}{r_cur}')
    r_cur += 1
  wb.save(output)


def _op_write(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  if output is None:
    raise DocumentToolError('INVALID_OUTPUT', 'write 操作需要临时输出路径')
  warnings: list[str] = []

  # Case A: Creating a new spreadsheet from scratch (no input file)
  if not inputs:
    headers = options.get('headers')
    rows = options.get('rows', [])
    if not isinstance(rows, list):
      raise DocumentToolError('INVALID_OPTIONS', 'write 操作的 rows 必须是列表')
    if headers is None and rows and isinstance(rows[0], dict):
      headers = list(rows[0].keys())
    matrix: list[list[Any]] = []
    for item in rows:
      if isinstance(item, dict):
        cols = headers or list(item.keys())
        matrix.append([item.get(k) for k in cols])
      elif isinstance(item, list):
        matrix.append(item)
      else:
        raise DocumentToolError('INVALID_OPTIONS', 'rows 中每一行必须是列表或对象')

    if output.suffix.lower() in CSV_EXTENSIONS:
      out_rows = ([list(headers)] if headers else []) + matrix
      _write_csv_file(output, out_rows, warnings=warnings)
    else:
      _write_rows_to_new_xlsx(output, options.get('sheet') or 'Sheet1', list(headers) if headers else None, matrix, warnings=warnings)
    return make_result(
      f'已生成新表格 {output.name}：写入 {len(matrix)} 行数据（外部文本均按纯文本安全写入）',
      changes=[{'sheet': options.get('sheet') or 'Sheet1', 'action': 'create', 'rows': len(matrix)}],
      warnings=warnings,
      preview={'sheet': options.get('sheet') or 'Sheet1', 'headers': list(headers) if headers else [], 'rowCount': len(matrix), 'rows': matrix[:10]},
    )

  # Case B: Batch write / append / add sheet on an existing file
  src = inputs[0]
  ext = src.suffix.lower()
  if ext in CSV_EXTENSIONS:
    rows, _, delimiter, warnings = _read_csv_file(src)
    has_header = options.get('hasHeader', True) is not False
    headers = rows[0] if (has_header and rows) else []
    body = rows[1:] if (has_header and rows) else rows
    append_rows = options.get('appendRows') or []
    for item in append_rows:
      if isinstance(item, dict):
        body.append([item.get(h, '') for h in headers])
      elif isinstance(item, list):
        body.append(item)
    raw_updates = options.get('cells') or options.get('updates') or []
    if isinstance(raw_updates, dict):
      raw_updates = [{'cell': k, 'value': v} for k, v in raw_updates.items()]
    all_rows = ([headers] if has_header and headers else []) + body
    for upd in raw_updates:
      if upd.get('cell'):
        m = _A1_CELL_RE.match(str(upd['cell']).strip())
        if not m:
          raise DocumentToolError('INVALID_OPTIONS', f'无效的单元格坐标: {upd["cell"]}')
        r_idx, c_idx = int(m.group(2)) - 1, _col_to_index(m.group(1)) - 1
      else:
        r_idx = int(upd['row']) - 1
        c_idx = _resolve_column_index(upd['column'], headers, min_col=1) - 1
      while len(all_rows) <= r_idx:
        all_rows.append([''] * len(headers))
      while len(all_rows[r_idx]) <= c_idx:
        all_rows[r_idx].append('')
      all_rows[r_idx][c_idx] = upd.get('value', '')

    if output.suffix.lower() == '.xlsx':
      _write_rows_to_new_xlsx(output, options.get('sheet') or 'Sheet1', all_rows[0] if has_header and all_rows else None, all_rows[1:] if has_header else all_rows, warnings=warnings)
    else:
      _write_csv_file(output, all_rows, delimiter=delimiter, warnings=warnings)
    return make_result(
      f'CSV 批量写入完成：当前共 {max(0, len(all_rows) - (1 if has_header else 0))} 行数据',
      changes=[{'sheet': 'Sheet1', 'action': 'write', 'appended': len(append_rows), 'updated': len(raw_updates)}],
      warnings=warnings,
      preview={'sheet': 'Sheet1', 'headers': headers, 'rowCount': max(0, len(all_rows) - (1 if has_header else 0))},
    )

  if ext in XLSX_EXTENSIONS or ext in MACRO_SHEET_EXTENSIONS:
    safety = _check_input_safety(src, allow_macros=False)
    warnings = list(safety.get('warnings', []))
    if options.get('newSheet') or options.get('targetSheet'):
      wb = _open_workbook(src, read_only=False, data_only=False)
      try:
        sheet_title = str(options.get('newSheet') or options.get('targetSheet')).strip()[:31]
        if sheet_title in wb.sheetnames:
          raise DocumentToolError('INVALID_OPTIONS', f'工作表 "{sheet_title}" 已存在')
        ws = wb.create_sheet(title=sheet_title)
        headers = options.get('headers') or []
        rows = options.get('rows') or []
        r_cur = 1
        if headers:
          for c_idx, h in enumerate(headers, start=1):
            _write_literal_cell(ws.cell(row=r_cur, column=c_idx), h, warnings)
          r_cur += 1
        for row in rows:
          vals = [row.get(h) for h in headers] if isinstance(row, dict) else list(row)
          for c_idx, v in enumerate(vals, start=1):
            _write_literal_cell(ws.cell(row=r_cur, column=c_idx), v, warnings)
          r_cur += 1
        wb.save(output)
        return make_result(
          f'已新增工作表 "{sheet_title}" 并写入 {len(rows)} 行（原有工作表与样式保持不变）',
          changes=[{'sheet': sheet_title, 'action': 'create-sheet', 'rows': len(rows)}],
          warnings=warnings,
          preview={'sheet': sheet_title, 'headers': headers, 'rowCount': len(rows)},
        )
      finally:
        wb.close()
    return _apply_fill_xlsx(src, output, options, extra_warnings=warnings)

  raise DocumentToolError('UNSUPPORTED_FEATURE', f'不支持的表格文件格式: {ext}')


def _op_quotes(inputs: list[Path], output: Path | None, options: dict[str, Any]) -> dict[str, Any]:
  warnings: list[str] = []
  src = inputs[0] if inputs else None
  if src is not None:
    if output is not None:
      safety = _check_input_safety(src, allow_macros=False)
      warnings.extend(safety.get('warnings', []))
    _, _, headers, body, load_warnings = _load_table_for_readonly(src, options)
    for w in load_warnings:
      if w not in warnings:
        warnings.append(w)
  else:
    raw_quotes = options.get('quotes') or options.get('rows')
    if not isinstance(raw_quotes, list) or not raw_quotes:
      raise DocumentToolError('INVALID_INPUT', 'quotes 操作需要输入表格文件或在 options.quotes 中提供报价数据')
    if isinstance(raw_quotes[0], dict):
      headers = list(options.get('headers') or raw_quotes[0].keys())
      body = [[row.get(h) for h in headers] for row in raw_quotes]
    else:
      headers = list(options.get('headers') or ['Vendor', 'Unit price', 'Shipping', 'Lead time'])
      body = [list(r) for r in raw_quotes]

  evaluation = _evaluate_quotes_records(headers, body, options)
  winner = evaluation['winner']
  if winner is not None:
    summary = (
      f'从 {evaluation["totalQuotes"]} 家报价中筛选出 {evaluation["qualifiedCount"]} 家符合条件，'
      f'最便宜报价为 {winner["vendor"]}（总价 {winner["total"]}，{winner["rationale"]}）'
    )
  else:
    summary = f'已评估 {evaluation["totalQuotes"]} 家报价，无报价同时满足当前时限与预算约束'

  if output is None:
    return make_result(summary, changes=[], warnings=warnings, preview=evaluation)

  if output.suffix.lower() in CSV_EXTENSIONS:
    out_headers = ['供应商', '单价', '数量', '运费', '总价', '交货时限(天)', '状态']
    out_rows = [
      [r['vendor'], r['unitPrice'], r['quantity'], r['shipping'], r['total'], r['leadTimeDays'], r['status']]
      for r in evaluation['ranked']
    ]
    _write_csv_file(output, [out_headers, *out_rows], warnings=warnings)
    return make_result(
      summary + f'，已导出评估表 {output.name}',
      changes=[{'sheet': '报价评估', 'action': 'quotes', 'winner': winner['vendor'] if winner else None}],
      warnings=warnings,
      preview=evaluation,
    )

  openpyxl = _load_openpyxl()
  Font = openpyxl.styles.Font
  PatternFill = openpyxl.styles.PatternFill
  Alignment = openpyxl.styles.Alignment

  if src is not None and src.suffix.lower() in XLSX_EXTENSIONS:
    wb = _open_workbook(src, read_only=False, data_only=False)
  else:
    wb = openpyxl.Workbook()
    # Keep raw source sheet when building from CSV or structured quotes.
    raw_ws = wb.active
    raw_ws.title = str(options.get('sourceSheet', '原始报价'))[:31]
    for c_idx, h in enumerate(headers, start=1):
      _write_literal_cell(raw_ws.cell(row=1, column=c_idx), h, warnings)
    for r_idx, row in enumerate(body, start=2):
      for c_idx, val in enumerate(row, start=1):
        _write_literal_cell(raw_ws.cell(row=r_idx, column=c_idx), val, warnings)

  try:
    base_name = str(options.get('targetSheet', '报价评估')).strip()[:31] or '报价评估'
    sheet_name = base_name
    suffix_idx = 2
    while sheet_name in wb.sheetnames:
      sheet_name = f'{base_name[:27]}_{suffix_idx}'
      suffix_idx += 1

    ws = wb.create_sheet(title=sheet_name)
    eval_headers = ['供应商', '单价', '数量', '运费', '总价', '交货时限(天)', '筛选结果']
    header_fill = PatternFill('solid', fgColor=_HEADER_FILL, start_color=_HEADER_FILL, end_color=_HEADER_FILL)
    header_font = Font(bold=True, color=_HEADER_FONT)
    winner_fill = PatternFill('solid', fgColor=_WINNER_FILL, start_color=_WINNER_FILL, end_color=_WINNER_FILL)
    winner_font = Font(bold=True, color=_WINNER_FONT)
    fail_fill = PatternFill('solid', fgColor=_DEFAULT_HIGHLIGHT_FILL, start_color=_DEFAULT_HIGHLIGHT_FILL, end_color=_DEFAULT_HIGHLIGHT_FILL)
    fail_font = Font(color=_DEFAULT_HIGHLIGHT_FONT)

    for c_idx, h in enumerate(eval_headers, start=1):
      cell = ws.cell(row=1, column=c_idx)
      _write_literal_cell(cell, h, warnings)
      cell.fill = copy(header_fill)
      cell.font = copy(header_font)
      cell.alignment = Alignment(horizontal='center')

    ranked = evaluation['ranked']
    for offset, rec in enumerate(ranked):
      r = 2 + offset
      _write_literal_cell(ws.cell(row=r, column=1), rec['vendor'], warnings, context=f'{sheet_name}!A{r}')
      ws.cell(row=r, column=2).value = rec['unitPrice']
      ws.cell(row=r, column=3).value = rec['quantity']
      ws.cell(row=r, column=4).value = rec['shipping']
      ws.cell(row=r, column=5).value = _validate_explicit_formula(f'=B{r}*C{r}+D{r}')
      ws.cell(row=r, column=6).value = rec['leadTimeDays']
      _write_literal_cell(ws.cell(row=r, column=7), rec['status'], warnings, context=f'{sheet_name}!G{r}')

      if winner is not None and offset == 0 and rec['qualified']:
        for c in range(1, 8):
          ws.cell(row=r, column=c).fill = copy(winner_fill)
          ws.cell(row=r, column=c).font = copy(winner_font)
      elif not rec['qualified']:
        for c in range(1, 8):
          ws.cell(row=r, column=c).fill = copy(fail_fill)
          ws.cell(row=r, column=c).font = copy(fail_font)

    # Recommendation summary block below the table
    last_data_row = 1 + len(ranked)
    summary_start = last_data_row + 2
    _write_literal_cell(ws.cell(row=summary_start, column=1), '推荐供应商', warnings)
    _write_literal_cell(ws.cell(row=summary_start, column=2), winner['vendor'] if winner else '无符合条件报价', warnings)
    _write_literal_cell(ws.cell(row=summary_start + 1, column=1), '最优含运费总价', warnings)
    if winner:
      ws.cell(row=summary_start + 1, column=2).value = _validate_explicit_formula('=E2')
    else:
      _write_literal_cell(ws.cell(row=summary_start + 1, column=2), 'N/A', warnings)
    _write_literal_cell(ws.cell(row=summary_start + 2, column=1), '决策依据', warnings)
    _write_literal_cell(ws.cell(row=summary_start + 2, column=2), winner['rationale'] if winner else '无报价满足约束', warnings)
    _write_literal_cell(ws.cell(row=summary_start + 3, column=1), '最低报价(含未达标)', warnings)
    if ranked:
      ws.cell(row=summary_start + 3, column=2).value = _validate_explicit_formula(f'=MIN(E2:E{last_data_row})')

    for col_letter, width in (('A', 18), ('B', 14), ('C', 10), ('D', 12), ('E', 14), ('F', 14), ('G', 28)):
      ws.column_dimensions[col_letter].width = width

    wb.save(output)
    return make_result(
      summary + f'，已生成工作表 "{sheet_name}"',
      changes=[
        {
          'sheet': sheet_name,
          'action': 'quotes',
          'totalQuotes': evaluation['totalQuotes'],
          'qualifiedCount': evaluation['qualifiedCount'],
          'winner': winner['vendor'] if winner else None,
          'winnerTotal': winner['total'] if winner else None,
        }
      ],
      warnings=warnings,
      preview={**evaluation, 'sheet': sheet_name},
    )
  finally:
    wb.close()


def run(operation: str, inputs: list[Path], output: Path | None, options: dict[str, Any] | None) -> dict[str, Any]:
  """Shared contract entrypoint for desktop/documents/sheet.py."""
  if not isinstance(operation, str) or operation not in SUPPORTED_OPERATIONS:
    raise DocumentToolError(
      'INVALID_OPERATION',
      f'不支持的表格操作: {sanitize_text(operation, 64)}（支持: {", ".join(sorted(SUPPORTED_OPERATIONS))}）',
    )
  if options is None:
    options = {}
  if not isinstance(options, dict):
    raise DocumentToolError('INVALID_OPTIONS', 'options 必须是 JSON 对象')

  input_paths = [Path(p) for p in (inputs or [])]
  for path in input_paths:
    if path.is_symlink() or not path.exists() or not path.is_file():
      raise DocumentToolError('INVALID_INPUT', f'输入文件不存在或不是普通文件: {path.name}')

  out_path = Path(output) if output is not None else None
  if out_path is not None:
    if out_path.exists() or out_path.is_symlink():
      raise DocumentToolError('OUTPUT_EXISTS', f'输出文件已存在，拒绝覆盖: {out_path.name}')
    if not out_path.parent.exists() or not out_path.parent.is_dir():
      raise DocumentToolError('INVALID_OUTPUT', '输出文件所在目录不存在')

  if operation == 'inspect':
    return _op_inspect(input_paths, out_path, options)
  if operation == 'summarize':
    return _op_summarize(input_paths, out_path, options)
  if operation == 'sort':
    return _op_sort(input_paths, out_path, options)
  if operation == 'filter':
    return _op_filter(input_paths, out_path, options)
  if operation == 'highlight':
    return _op_highlight(input_paths, out_path, options)
  if operation == 'fill':
    return _op_fill(input_paths, out_path, options)
  if operation == 'write':
    return _op_write(input_paths, out_path, options)
  if operation == 'quotes':
    return _op_quotes(input_paths, out_path, options)

  raise DocumentToolError('INVALID_OPERATION', f'不支持的表格操作: {operation}')
