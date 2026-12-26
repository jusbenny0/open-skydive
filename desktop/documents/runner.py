#!/usr/bin/env python3
"""Structured subprocess runner for Open Skydive local document modules.

Dispatches allowlisted operations to desktop/documents/{sheet,word,slides,pdf}.py
using the shared contract:
    def run(operation, inputs, output, options) -> dict

Never executes arbitrary code from callers or models. Communicates via a single
JSON object on stdin and a single JSON object on stdout.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.metadata
import importlib.util
import json
import os
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
  sys.path.insert(0, str(HERE))

from shared import (  # noqa: E402
  ALLOWED_MODULES,
  CONTRACT_VERSION,
  OPERATION_PATTERN,
  DocumentToolError,
  ensure_read_only_inputs,
  inspect_ooxml_safety,
  is_within_dir,
  normalize_result,
  sanitize_text,
  sha256_file,
  validate_output_target,
  verify_output_file,
)


def _load_manifest(manifest_path: Path | None) -> dict[str, Any]:
  if manifest_path is None:
    default_manifest = HERE.parent.parent / 'tools' / 'document-runtime' / 'manifest.json'
    manifest_path = default_manifest if default_manifest.is_file() else None
  if manifest_path is None or not manifest_path.is_file():
    return {}
  try:
    return json.loads(manifest_path.read_text(encoding='utf-8'))
  except Exception:
    return {}


def _probe_package(package_name: str, import_name: str, pinned_version: str | None = None) -> dict[str, Any]:
  info: dict[str, Any] = {
    'package': package_name,
    'importName': import_name,
    'pinnedVersion': pinned_version,
    'installed': False,
    'version': None,
    'matchesPin': False,
  }
  try:
    importlib.import_module(import_name)
    info['installed'] = True
    try:
      ver = importlib.metadata.version(package_name)
    except importlib.metadata.PackageNotFoundError:
      mod = sys.modules.get(import_name)
      ver = getattr(mod, '__version__', None)
    info['version'] = ver
    info['matchesPin'] = bool(pinned_version and ver == pinned_version)
  except Exception:
    info['installed'] = False
  return info


def probe_environment(modules_dir: Path, manifest_path: Path | None = None) -> dict[str, Any]:
  manifest = _load_manifest(manifest_path)
  manifest_packages = manifest.get('packages', {}) if isinstance(manifest, dict) else {}
  manifest_modules = manifest.get('modules', {}) if isinstance(manifest, dict) else {}

  package_status: dict[str, dict[str, Any]] = {}
  for pkg_name, pkg_meta in manifest_packages.items():
    if not isinstance(pkg_meta, dict):
      continue
    package_status[pkg_name] = _probe_package(
      pkg_name,
      str(pkg_meta.get('importName') or pkg_name),
      pkg_meta.get('version'),
    )

  modules_info: dict[str, dict[str, Any]] = {}
  for mod_name in ALLOWED_MODULES:
    mod_file = modules_dir / f'{mod_name}.py'
    mod_meta = manifest_modules.get(mod_name, {}) if isinstance(manifest_modules, dict) else {}
    req_pkgs = mod_meta.get('packages', []) if isinstance(mod_meta, dict) else []
    missing = [p for p in req_pkgs if not package_status.get(p, {}).get('installed', False)]
    modules_info[mod_name] = {
      'available': mod_file.is_file() and not mod_file.is_symlink(),
      'entry': str(mod_file),
      'operations': list(mod_meta.get('operations', [])) if isinstance(mod_meta, dict) else [],
      'packages': req_pkgs,
      'missingPackages': missing,
      'ready': (mod_file.is_file() and not mod_file.is_symlink()) and not missing,
    }

  in_venv = bool(sys.prefix != getattr(sys, 'base_prefix', sys.prefix) or os.environ.get('VIRTUAL_ENV'))
  return {
    'ok': True,
    'contractVersion': CONTRACT_VERSION,
    'python': {
      'version': f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}',
      'executable': sys.executable,
      'prefix': sys.prefix,
      'inVenv': in_venv,
    },
    'modulesDir': str(modules_dir),
    'packages': package_status,
    'modules': modules_info,
  }


def _load_document_module(module_name: str, modules_dir: Path):
  if module_name not in ALLOWED_MODULES:
    raise DocumentToolError('INVALID_MODULE', f'不支持的文档模块: {sanitize_text(module_name, 64)}')
  mod_path = modules_dir / f'{module_name}.py'
  if mod_path.is_symlink():
    raise DocumentToolError('OUT_OF_BOUNDS', f'文档模块不得为符号链接: {module_name}')
  if not mod_path.is_file():
    raise DocumentToolError(
      'MODULE_NOT_AVAILABLE',
      f'文档模块 {module_name} 尚未安装或不可用',
      {'module': module_name, 'expectedFile': mod_path.name},
    )
  if not is_within_dir(mod_path, modules_dir):
    raise DocumentToolError('OUT_OF_BOUNDS', f'文档模块路径越界: {module_name}')

  spec = importlib.util.spec_from_file_location(f'skydive_doc_{module_name}', mod_path)
  if spec is None or spec.loader is None:
    raise DocumentToolError('MODULE_LOAD_FAILED', f'无法加载文档模块: {module_name}')
  mod = importlib.util.module_from_spec(spec)
  spec.loader.exec_module(mod)
  run_fn = getattr(mod, 'run', None)
  if not callable(run_fn):
    raise DocumentToolError('INVALID_MODULE', f'文档模块 {module_name} 缺少可调用的 run(operation, inputs, output, options) 入口')
  return mod, run_fn


def _reopen_verify(run_fn, output_path: Path, temp_root: Path, operation: str, reopen_inspect: bool) -> dict[str, Any]:
  verified = verify_output_file(output_path, temp_root)
  if not reopen_inspect or operation == 'inspect':
    return verified
  try:
    with contextlib.redirect_stdout(sys.stderr):
      inspected = run_fn('inspect', [output_path], None, {})
    normalized = normalize_result(inspected)
    verified['reopened'] = {
      'checked': True,
      'summary': normalized['summary'],
      'warnings': normalized['warnings'],
      'preview': normalized['preview'],
    }
  except DocumentToolError as exc:
    if exc.code in {'INVALID_OPERATION', 'UNSUPPORTED_OPERATION'}:
      verified['reopened'] = {'checked': False, 'reason': exc.code}
    else:
      raise DocumentToolError(
        'OUTPUT_VERIFY_FAILED',
        f'暂存结果重开核对失败: {exc.message}',
        {'output': output_path.name, 'cause': exc.to_dict()},
      ) from exc
  except NotImplementedError:
    verified['reopened'] = {'checked': False, 'reason': 'NOT_IMPLEMENTED'}
  except ValueError as exc:
    # Some modules raise ValueError for unsupported 'inspect' operation names.
    msg = str(exc).lower()
    if 'unsupported' in msg or 'unknown operation' in msg:
      verified['reopened'] = {'checked': False, 'reason': 'UNSUPPORTED_OPERATION'}
    else:
      raise DocumentToolError(
        'OUTPUT_VERIFY_FAILED',
        f'暂存结果重开核对失败: {sanitize_text(exc, 300)}',
        {'output': output_path.name},
      ) from exc
  except Exception as exc:
    raise DocumentToolError(
      'OUTPUT_VERIFY_FAILED',
      f'暂存结果重开核对失败: {sanitize_text(exc, 300)}',
      {'output': output_path.name},
    ) from exc
  return verified


def execute_request(payload: dict[str, Any], modules_dir: Path) -> dict[str, Any]:
  if not isinstance(payload, dict):
    raise DocumentToolError('INVALID_REQUEST', '请求必须是 JSON 对象')

  module_name = payload.get('module')
  operation = payload.get('operation')
  if not isinstance(module_name, str) or module_name not in ALLOWED_MODULES:
    raise DocumentToolError('INVALID_MODULE', f'不支持的文档模块: {sanitize_text(module_name, 64)}')
  if not isinstance(operation, str) or not OPERATION_PATTERN.match(operation):
    raise DocumentToolError('INVALID_OPERATION', f'无效的操作名称: {sanitize_text(operation, 64)}')

  raw_temp_dir = payload.get('tempDir')
  if not isinstance(raw_temp_dir, str) or not raw_temp_dir.strip():
    raise DocumentToolError('INVALID_REQUEST', '缺少临时工作目录 tempDir')
  temp_root = Path(raw_temp_dir)
  if temp_root.is_symlink() or not temp_root.exists() or not temp_root.is_dir():
    raise DocumentToolError('OUT_OF_BOUNDS', '临时工作目录不存在或为符号链接')

  raw_inputs = payload.get('inputs', [])
  if not isinstance(raw_inputs, list):
    raise DocumentToolError('INVALID_INPUT', 'inputs 必须是路径列表')
  inputs_under_temp = payload.get('inputsUnderTemp', True) is not False
  input_paths = ensure_read_only_inputs(
    [Path(str(item)) for item in raw_inputs],
    temp_root=temp_root if inputs_under_temp else None,
  )

  options = payload.get('options', {})
  if options is None:
    options = {}
  if not isinstance(options, dict):
    raise DocumentToolError('INVALID_OPTIONS', 'options 必须是 JSON 对象')

  read_only = bool(payload.get('readOnly', False))
  reopen_inspect = bool(payload.get('reopenInspect', True))
  raw_outputs = payload.get('outputs')

  # Collect OOXML safety metadata before running any module.
  safety_warnings: list[str] = []
  for path in input_paths:
    safety = inspect_ooxml_safety(path)
    if safety['zipPathUnsafe']:
      raise DocumentToolError('OUT_OF_BOUNDS', f'检测到不安全的压缩包路径: {path.name}')
    if safety['hasMacros'] and not read_only:
      raise DocumentToolError(
        'MACRO_BLOCKED',
        f'{path.name} 包含宏，已阻止写入以防止静默改动或触发宏；请仅执行只读检查',
        {'file': path.name},
      )
    safety_warnings.extend(safety['warnings'])

  # Fingerprint staged inputs before calling the module to guarantee read-only invariants.
  before_hashes = [(p, sha256_file(p)) for p in input_paths]

  _, run_fn = _load_document_module(module_name, modules_dir)

  # Multi-output dispatch (e.g. pdf split) runs one isolated call per target output.
  if isinstance(raw_outputs, list) and len(raw_outputs) > 0:
    if read_only:
      raise DocumentToolError('INVALID_OUTPUT', '只读操作不得指定多个输出')
    all_changes: list[Any] = []
    all_warnings: list[str] = list(safety_warnings)
    part_previews: list[dict[str, Any]] = []
    verified_outputs: list[dict[str, Any]] = []
    summaries: list[str] = []

    for index, item in enumerate(raw_outputs):
      if not isinstance(item, dict) or not isinstance(item.get('output'), str):
        raise DocumentToolError('INVALID_OUTPUT', f'第 {index + 1} 个拆分输出配置无效')
      part_output = validate_output_target(Path(item['output']), temp_root, read_only=False)
      part_options = dict(options)
      if isinstance(item.get('options'), dict):
        part_options.update(item['options'])
      with contextlib.redirect_stdout(sys.stderr):
        part_raw = run_fn(operation, list(input_paths), part_output, part_options)
      part_norm = normalize_result(part_raw)
      verified = _reopen_verify(run_fn, part_output, temp_root, operation, reopen_inspect)
      summaries.append(part_norm['summary'])
      all_changes.extend(part_norm['changes'])
      all_warnings.extend(part_norm['warnings'])
      part_previews.append(
        {
          'index': index,
          'outputName': verified['name'],
          'summary': part_norm['summary'],
          'preview': part_norm['preview'],
        }
      )
      verified_outputs.append(verified)

    for path, expected_hash in before_hashes:
      if not path.is_file() or sha256_file(path) != expected_hash:
        raise DocumentToolError('INPUT_MUTATED', f'工具违规修改了输入副本: {path.name}')

    combined = normalize_result(
      {
        'summary': f'已生成 {len(verified_outputs)} 个拆分副本：' + '；'.join(summaries[:4]),
        'changes': all_changes,
        'warnings': list(dict.fromkeys(all_warnings)),
        'preview': {'parts': part_previews},
      }
    )
    return {
      'ok': True,
      'contractVersion': CONTRACT_VERSION,
      'module': module_name,
      'operation': operation,
      'readOnly': False,
      'result': combined,
      'outputs': verified_outputs,
    }

  raw_output = payload.get('output')
  output_path = validate_output_target(
    Path(raw_output) if isinstance(raw_output, str) and raw_output.strip() else None,
    temp_root,
    read_only=read_only,
  )

  with contextlib.redirect_stdout(sys.stderr):
    raw_result = run_fn(operation, list(input_paths), output_path, dict(options))

  for path, expected_hash in before_hashes:
    if not path.is_file() or sha256_file(path) != expected_hash:
      raise DocumentToolError('INPUT_MUTATED', f'工具违规修改了输入副本: {path.name}')

  normalized = normalize_result(raw_result)
  if safety_warnings:
    merged = list(dict.fromkeys([*safety_warnings, *normalized['warnings']]))
    normalized['warnings'] = merged[:64]

  verified_outputs = []
  if output_path is not None:
    verified_outputs.append(_reopen_verify(run_fn, output_path, temp_root, operation, reopen_inspect))

  return {
    'ok': True,
    'contractVersion': CONTRACT_VERSION,
    'module': module_name,
    'operation': operation,
    'readOnly': read_only,
    'result': normalized,
    'outputs': verified_outputs,
  }


def main(argv: list[str] | None = None) -> int:
  parser = argparse.ArgumentParser(description='Open Skydive structured document runner')
  parser.add_argument('--probe', action='store_true', help='Probe Python runtime and module availability')
  parser.add_argument('--modules-dir', default=str(HERE), help='Directory containing sheet.py/word.py/slides.py/pdf.py')
  parser.add_argument('--manifest', default=None, help='Path to tools/document-runtime/manifest.json')
  args = parser.parse_args(argv)

  modules_dir = Path(args.modules_dir).resolve()
  manifest_path = Path(args.manifest).resolve() if args.manifest else None

  try:
    if args.probe:
      out = probe_environment(modules_dir, manifest_path)
      sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')
      return 0

    raw_stdin = sys.stdin.read()
    if not raw_stdin.strip():
      raise DocumentToolError('INVALID_REQUEST', '未收到结构化命令负载')
    try:
      payload = json.loads(raw_stdin)
    except json.JSONDecodeError as exc:
      raise DocumentToolError('INVALID_REQUEST', f'命令负载不是合法 JSON: {exc.msg}') from exc

    out = execute_request(payload, modules_dir)
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')
    return 0
  except DocumentToolError as exc:
    sys.stdout.write(json.dumps({'ok': False, 'error': exc.to_dict()}, ensure_ascii=False) + '\n')
    return 1
  except ImportError as exc:
    missing = getattr(exc, 'name', None) or sanitize_text(exc, 120)
    err = DocumentToolError(
      'MISSING_DEPENDENCY',
      f'缺少文档扩展依赖 {missing}，请先安装或导入本地文档运行环境',
      {'importName': missing, 'cause': sanitize_text(exc, 300)},
    )
    sys.stdout.write(json.dumps({'ok': False, 'error': err.to_dict()}, ensure_ascii=False) + '\n')
    return 1
  except Exception as exc:
    err = DocumentToolError(
      'TOOL_ERROR',
      sanitize_text(str(exc) or exc.__class__.__name__, 500),
      {'exceptionType': exc.__class__.__name__},
    )
    sys.stdout.write(json.dumps({'ok': False, 'error': err.to_dict()}, ensure_ascii=False) + '\n')
    return 1


if __name__ == '__main__':
  raise SystemExit(main())
