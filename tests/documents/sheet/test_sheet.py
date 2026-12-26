"""Executable unit and acceptance tests for desktop/documents/sheet.py."""

from __future__ import annotations

import hashlib
import importlib.util
import tempfile
import unittest
import zipfile
from pathlib import Path

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.formula import ArrayFormula

ROOT = Path(__file__).resolve().parents[3]
SHEET_PY = ROOT / 'desktop' / 'documents' / 'sheet.py'
FIXTURES_DIR = ROOT / 'tests' / 'fixtures' / 'xlsx'


def _load_sheet_module():
  spec = importlib.util.spec_from_file_location('skydive_doc_sheet_test', SHEET_PY)
  assert spec is not None and spec.loader is not None
  mod = importlib.util.module_from_spec(spec)
  spec.loader.exec_module(mod)
  return mod


sheet = _load_sheet_module()
DocumentToolError = sheet.DocumentToolError


def _sha256(path: Path) -> str:
  return hashlib.sha256(path.read_bytes()).hexdigest()


def _create_500_row_workbook(dest: Path) -> dict[str, dict]:
  """Create a realistic 500-row styled workbook with Chinese/Unicode headers, formulas, and a second sheet."""
  wb = openpyxl.Workbook()
  ws = wb.active
  ws.title = '采购明细'

  headers = ['编号', '供应商 · Vendor', '区域', '单价', '数量', '运费', '小计公式', '状态', '备注']
  header_fill = PatternFill('solid', fgColor='FF123D32')
  header_font = Font(name='Arial', size=11, bold=True, color='FFFFFFFF')
  thin = Side(style='thin', color='FFD1D5DB')
  border = Border(left=thin, right=thin, top=thin, bottom=thin)

  for c_idx, h in enumerate(headers, start=1):
    cell = ws.cell(row=1, column=c_idx, value=h)
    cell.fill = header_fill
    cell.font = header_font
    cell.border = border
    cell.alignment = Alignment(horizontal='center')
  ws.row_dimensions[1].height = 24

  widths = {'A': 12, 'B': 22, 'C': 12, 'D': 12, 'E': 10, 'F': 12, 'G': 16, 'H': 14, 'I': 24}
  for col_letter, width in widths.items():
    ws.column_dimensions[col_letter].width = width

  regions = ['华东', '华南', '华北', '西南']
  expected_by_id: dict[str, dict] = {}
  zebra_fill = PatternFill('solid', fgColor='FFF3F4F6')
  base_font_even = Font(name='Calibri', size=10, italic=True, color='FF1F2937')
  base_font_odd = Font(name='Verdana', size=10, bold=False, color='FF111827')

  for i in range(1, 501):
    r = i + 1
    item_id = f'ORD-{i:04d}'
    vendor = f'供应商_{((i * 37) % 89) + 10:02d}_Élite'
    region = regions[i % len(regions)]
    # Non-monotonic unit price with deterministic tie patterns and high outliers
    unit_price = 500 + (i % 10) if i % 37 == 0 else ((i * 73) % 450) + 15
    qty = (i % 9) + 2
    shipping = (i % 7) * 10 + 5
    status = '逾期' if i % 20 == 0 else ('异常' if i % 50 == 13 else '正常')
    note = f'批次-{i:03d} ({region})'

    row_vals = [item_id, vendor, region, unit_price, qty, shipping, f'=D{r}*E{r}+F{r}', status, note]
    row_height = 21.0 if i % 2 == 0 else 18.5
    ws.row_dimensions[r].height = row_height

    for c_idx, val in enumerate(row_vals, start=1):
      cell = ws.cell(row=r, column=c_idx, value=val)
      cell.border = border
      cell.font = base_font_even if i % 2 == 0 else base_font_odd
      if i % 2 == 0:
        cell.fill = zebra_fill
      if c_idx in (4, 6, 7):
        cell.number_format = '#,##0.00'

    expected_by_id[item_id] = {
      'vendor': vendor,
      'region': region,
      'unit_price': unit_price,
      'qty': qty,
      'shipping': shipping,
      'status': status,
      'note': note,
      'font_name': 'Calibri' if i % 2 == 0 else 'Verdana',
      'fill_fg': 'FFF3F4F6' if i % 2 == 0 else None,
      'row_height': row_height,
    }

  # Footer total row at row 502 (outside A1:I501 sort range)
  ws.cell(row=502, column=1, value='合计').font = Font(name='Arial', size=11, bold=True)
  ws.cell(row=502, column=4, value='=AVERAGE(D2:D501)').number_format = '#,##0.00'
  ws.cell(row=502, column=7, value='=SUM(G2:G501)').number_format = '#,##0.00'

  # Untouched second worksheet with styles and formulas
  ws2 = wb.create_sheet('说明与配置')
  ws2['A1'] = '税率'
  ws2['B1'] = 0.13
  ws2['B1'].number_format = '0.00%'
  ws2['A2'] = '系数示例'
  ws2['B2'] = '=B1*100'
  ws2['A1'].fill = PatternFill('solid', fgColor='FFE0F2FE')

  wb.save(dest)
  return expected_by_id


class SheetToolTests(unittest.TestCase):
  def test_500_rows_sort_highlight_linkage_and_styles(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      src = tmp_dir / 'orders-500.xlsx'
      sorted_out = tmp_dir / 'orders-500-sorted.xlsx'
      highlighted_out = tmp_dir / 'orders-500-highlighted.xlsx'

      expected_by_id = _create_500_row_workbook(src)
      orig_hash = _sha256(src)

      # 1. Inspect before edits
      insp = sheet.run('inspect', [src], None, {'sheet': '采购明细', 'maxRows': 10})
      self.assertEqual(insp['preview']['totalRows'], 501)  # 500 data + 1 footer
      self.assertEqual(insp['preview']['headers'][1], '供应商 · Vendor')
      self.assertGreaterEqual(insp['preview']['formulaCount'], 500)

      # 2. Sort 500 data rows (A1:I501) by 单价 desc, 编号 asc while keeping footer row 502 intact
      sort_res = sheet.run(
        'sort',
        [src],
        sorted_out,
        {
          'sheet': '采购明细',
          'range': 'A1:I501',
          'by': [{'column': '单价', 'order': 'desc'}, {'column': '编号', 'order': 'asc'}],
        },
      )
      self.assertEqual(sort_res['preview']['rowCount'], 500)
      self.assertEqual(_sha256(src), orig_hash, 'Source workbook must remain untouched')

      # Reopen sorted workbook and verify ordering, row linkage, translated formulas, and styles
      wb_sorted = openpyxl.load_workbook(sorted_out, data_only=False)
      try:
        ws = wb_sorted['采购明细']
        self.assertEqual(ws['A1'].fill.fgColor.rgb, 'FF123D32')
        self.assertTrue(ws['A1'].font.bold)
        self.assertEqual(ws.column_dimensions['B'].width, 22)

        prev_key = None
        seen_ids = set()
        for r in range(2, 502):
          item_id = ws.cell(row=r, column=1).value
          seen_ids.add(item_id)
          exp = expected_by_id[item_id]

          # Row linkage verification across every column
          self.assertEqual(ws.cell(row=r, column=2).value, exp['vendor'])
          self.assertEqual(ws.cell(row=r, column=3).value, exp['region'])
          self.assertEqual(ws.cell(row=r, column=4).value, exp['unit_price'])
          self.assertEqual(ws.cell(row=r, column=5).value, exp['qty'])
          self.assertEqual(ws.cell(row=r, column=6).value, exp['shipping'])
          self.assertEqual(ws.cell(row=r, column=7).value, f'=D{r}*E{r}+F{r}')
          self.assertEqual(ws.cell(row=r, column=8).value, exp['status'])
          self.assertEqual(ws.cell(row=r, column=9).value, exp['note'])

          # Style & row-height preservation per moved row
          self.assertEqual(ws.cell(row=r, column=4).number_format, '#,##0.00')
          self.assertEqual(ws.cell(row=r, column=2).font.name, exp['font_name'])
          self.assertAlmostEqual(ws.row_dimensions[r].height, exp['row_height'], places=2)
          if exp['fill_fg']:
            self.assertEqual(ws.cell(row=r, column=1).fill.fgColor.rgb, exp['fill_fg'])

          cur_key = (-exp['unit_price'], item_id)
          if prev_key is not None:
            self.assertLessEqual(prev_key, cur_key)
          prev_key = cur_key

        self.assertEqual(len(seen_ids), 500)

        # Untouched footer row 502 & untouched second sheet
        self.assertEqual(ws['A502'].value, '合计')
        self.assertEqual(ws['D502'].value, '=AVERAGE(D2:D501)')
        self.assertEqual(ws['G502'].value, '=SUM(G2:G501)')
        ws2 = wb_sorted['说明与配置']
        self.assertEqual(ws2['B2'].value, '=B1*100')
        self.assertEqual(ws2['B1'].number_format, '0.00%')
        self.assertEqual(ws2['A1'].fill.fgColor.rgb, 'FFE0F2FE')
      finally:
        wb_sorted.close()

      # 3. Highlight anomalies on sorted 500-row workbook (cell scope for overdue + row scope for price >= 500)
      hl_res = sheet.run(
        'highlight',
        [sorted_out],
        highlighted_out,
        {
          'sheet': '采购明细',
          'range': 'A1:I501',
          'rules': [
            {'column': '单价', 'op': 'gte', 'value': 500, 'color': '#FEF3C7', 'fontColor': '#92400E', 'scope': 'row'},
            {'column': '状态', 'rule': 'overdue', 'color': '#FDE2E2', 'fontColor': '#991B1B', 'scope': 'cell'},
          ],
        },
      )
      self.assertGreater(hl_res['preview']['highlightedRows'], 20)

      # Reopen highlighted workbook and verify coloring, untouched styles, and formulas
      wb_hl = openpyxl.load_workbook(highlighted_out, data_only=False)
      try:
        ws = wb_hl['采购明细']
        overdue_checked = 0
        high_price_checked = 0
        untouched_checked = 0
        for r in range(2, 502):
          item_id = ws.cell(row=r, column=1).value
          exp = expected_by_id[item_id]
          is_overdue = exp['status'] in ('逾期', '异常')
          is_high = exp['unit_price'] >= 500

          # Formula and number format still intact on every row
          self.assertEqual(ws.cell(row=r, column=7).value, f'=D{r}*E{r}+F{r}')
          self.assertEqual(ws.cell(row=r, column=4).number_format, '#,##0.00')
          self.assertEqual(ws.cell(row=r, column=2).font.name, exp['font_name'])

          if is_overdue:
            self.assertEqual(ws.cell(row=r, column=8).fill.fgColor.rgb, 'FFFDE2E2')
            self.assertEqual(ws.cell(row=r, column=8).font.color.rgb, 'FF991B1B')
            overdue_checked += 1
          elif is_high:
            self.assertEqual(ws.cell(row=r, column=1).fill.fgColor.rgb, 'FFFEF3C7')
            self.assertEqual(ws.cell(row=r, column=4).fill.fgColor.rgb, 'FFFEF3C7')
            high_price_checked += 1
          else:
            if exp['fill_fg']:
              self.assertEqual(ws.cell(row=r, column=8).fill.fgColor.rgb, exp['fill_fg'])
            else:
              self.assertNotEqual(ws.cell(row=r, column=8).fill.fgColor.rgb, 'FFFDE2E2')
            untouched_checked += 1

        self.assertGreaterEqual(overdue_checked, 25)
        self.assertGreaterEqual(high_price_checked, 1)
        self.assertGreaterEqual(untouched_checked, 400)
        self.assertEqual(ws['G502'].value, '=SUM(G2:G501)')
      finally:
        wb_hl.close()

      # 4. Read-only summarize with groupBy on 500 data rows
      sum_res = sheet.run(
        'summarize',
        [highlighted_out],
        None,
        {'sheet': '采购明细', 'range': 'A1:I501', 'columns': ['单价', '数量', '运费'], 'groupBy': '区域'},
      )
      self.assertEqual(sum_res['preview']['totalRows'], 500)
      self.assertEqual(len(sum_res['preview']['groups']), 4)
      expected_unit_sum = sum(v['unit_price'] for v in expected_by_id.values())
      self.assertEqual(sum_res['preview']['stats']['单价']['sum'], expected_unit_sum)

  def test_quotes_8_kits_selects_cedar_387(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      out_en = tmp_dir / 'quotes-en-eval.xlsx'
      out_zh = tmp_dir / 'quotes-zh-eval.xlsx'
      out_via_fill = tmp_dir / 'quotes-via-fill.xlsx'

      # 1. English fixture matching tools/fixtures/quotes.html: 8 kits, <= 2 days, budget <= 400 -> Cedar 387
      res = sheet.run(
        'quotes',
        [FIXTURES_DIR / 'quotes-en.csv'],
        out_en,
        {'quantity': 8, 'maxLeadTime': 2, 'budget': 400, 'targetSheet': '报价评估'},
      )
      winner = res['preview']['winner']
      self.assertIsNotNone(winner)
      self.assertEqual(winner['vendor'], 'Cedar')
      self.assertEqual(winner['total'], 387)
      self.assertEqual(res['preview']['qualifiedCount'], 1)
      self.assertEqual(res['preview']['totalQuotes'], 4)

      # Reopen generated workbook and verify worksheet contents, formulas, and highlight fills
      wb = openpyxl.load_workbook(out_en, data_only=False)
      try:
        self.assertIn('报价评估', wb.sheetnames)
        ws = wb['报价评估']
        self.assertEqual(ws['A2'].value, 'Cedar')
        self.assertEqual(ws['B2'].value, 45)
        self.assertEqual(ws['C2'].value, 8)
        self.assertEqual(ws['D2'].value, 27)
        self.assertEqual(ws['E2'].value, '=B2*C2+D2')
        self.assertEqual(ws['F2'].value, 2)
        self.assertEqual(ws['G2'].value, '符合条件')
        self.assertEqual(ws['A2'].fill.fgColor.rgb, 'FFDCFCE7')
        # Disqualified rows (Oak, Pine, Juniper) are highlighted red
        for r in range(3, 6):
          self.assertEqual(ws.cell(row=r, column=1).fill.fgColor.rgb, 'FFFDE2E2')
        self.assertEqual(ws['B7'].value, 'Cedar')
        self.assertEqual(ws['B8'].value, '=E2')
        self.assertIn('387', ws['B9'].value)
        self.assertEqual(ws['B10'].value, '=MIN(E2:E5)')
      finally:
        wb.close()

      # 2. Chinese + Unicode header fixture without explicit budget cap (lead time <= 2 days alone still picks Cedar 387)
      res_zh = sheet.run(
        'quotes',
        [FIXTURES_DIR / 'quotes-zh.csv'],
        out_zh,
        {'quantity': 8, 'maxLeadTime': 2},
      )
      self.assertEqual(res_zh['preview']['winner']['vendor'], 'Cedar')
      self.assertEqual(res_zh['preview']['winner']['total'], 387)
      self.assertEqual(res_zh['preview']['qualifiedCount'], 3)  # Cedar 387, Pine 424, Juniper 434

      # 3. Reachable via 17's manifest operations: fill(rule='quotes') and summarize(quote={...})
      res_fill = sheet.run(
        'fill',
        [FIXTURES_DIR / 'quotes-en.csv'],
        out_via_fill,
        {'rule': 'quotes', 'quantity': 8, 'maxLeadTime': 2, 'budget': 400},
      )
      self.assertEqual(res_fill['preview']['winner']['vendor'], 'Cedar')
      self.assertEqual(res_fill['preview']['winner']['total'], 387)

      res_sum = sheet.run(
        'summarize',
        [FIXTURES_DIR / 'quotes-en.csv'],
        None,
        {'quote': {'quantity': 8, 'maxLeadTime': 2, 'budget': 400}},
      )
      self.assertEqual(res_sum['preview']['quoteEvaluation']['winner']['vendor'], 'Cedar')
      self.assertEqual(res_sum['preview']['quoteEvaluation']['winner']['total'], 387)

  def test_stops_on_unmaintainable_formulas_and_merges(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)

      # Case 1: Cross-row running balance formula inside sorted range
      f_cross = tmp_dir / 'cross-row.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['项目', '金额', '累计'])
      ws.append(['A', 100, '=B2'])
      ws.append(['B', 50, '=C2+B3'])
      wb.save(f_cross)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_cross], tmp_dir / 'out1.xlsx', {'column': '金额'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')
      self.assertFalse((tmp_dir / 'out1.xlsx').exists())

      # Case 2: Cross-sheet single-cell reference into sorted table
      f_ref = tmp_dir / 'cross-sheet.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.title = '数据'
      ws.append(['名称', '价格'])
      ws.append(['甲', 30])
      ws.append(['乙', 10])
      ws2 = wb.create_sheet('引用')
      ws2['A1'] = '=数据!B2*2'
      wb.save(f_ref)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_ref], tmp_dir / 'out2.xlsx', {'sheet': '数据', 'column': '价格'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')

      # Case 3: Dynamic OFFSET / INDIRECT formula
      f_dyn = tmp_dir / 'dynamic.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['名称', '值', '动态'])
      ws.append(['X', 20, '=OFFSET(B2,0,0)'])
      ws.append(['Y', 10, '=INDIRECT("B3")'])
      wb.save(f_dyn)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_dyn], tmp_dir / 'out3.xlsx', {'column': '值'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')

      # Case 4: ArrayFormula
      f_arr = tmp_dir / 'array.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['名称', '值', '数组'])
      ws.append(['X', 20, None])
      ws.append(['Y', 10, None])
      ws['C2'] = ArrayFormula('C2:C3', '=B2:B3*2')
      wb.save(f_arr)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_arr], tmp_dir / 'out4.xlsx', {'column': '值'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')

      # Case 5: Merged cells overlapping sorted rows
      f_merge = tmp_dir / 'merged.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['分组', '价格'])
      ws.append(['G1', 30])
      ws.append(['G1', 10])
      ws.merge_cells('A2:A3')
      wb.save(f_merge)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_merge], tmp_dir / 'out5.xlsx', {'column': '价格'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_LAYOUT')

      # Case 6: Sorting by uncached formula column stops instead of sorting by None/formula text
      f_uncached = tmp_dir / 'uncached.xlsx'
      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['名称', '单价', '总价'])
      ws.append(['A', 30, '=B2*2'])
      ws.append(['B', 10, '=B3*2'])
      wb.save(f_uncached)
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('sort', [f_uncached], tmp_dir / 'out6.xlsx', {'column': '总价'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')

  def test_macro_workbook_blocked_on_write_and_warned_on_inspect(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      base_xlsx = tmp_dir / 'base.xlsx'
      macro_xlsm = tmp_dir / 'macro.xlsm'
      disguised_xlsx = tmp_dir / 'disguised.xlsx'

      wb = openpyxl.Workbook()
      ws = wb.active
      ws.append(['供应商', '单价'])
      ws.append(['Cedar', 45])
      wb.save(base_xlsx)

      # Inject vbaProject.bin into both .xlsm and disguised .xlsx
      for dest in (macro_xlsm, disguised_xlsx):
        with zipfile.ZipFile(base_xlsx, 'r') as zin, zipfile.ZipFile(dest, 'w') as zout:
          for item in zin.infolist():
            zout.writestr(item, zin.read(item.filename))
          zout.writestr('xl/vbaProject.bin', b'fake-vba-macro-payload')

      # Read-only inspect succeeds with explicit macro warning
      insp = sheet.run('inspect', [macro_xlsm], None, {})
      self.assertTrue(insp['preview']['safety']['hasMacros'])
      self.assertTrue(any('宏' in w for w in insp['warnings']))

      # Write operations MUST stop with MACRO_BLOCKED on both .xlsm and disguised .xlsx
      for bad_file in (macro_xlsm, disguised_xlsx):
        out_path = tmp_dir / f'{bad_file.stem}-out.xlsx'
        with self.assertRaises(DocumentToolError) as ctx:
          sheet.run('sort', [bad_file], out_path, {'column': '单价'})
        self.assertEqual(ctx.exception.code, 'MACRO_BLOCKED')
        self.assertFalse(out_path.exists())

  def test_external_text_never_treated_as_formula(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      out_xlsx = tmp_dir / 'safe-write.xlsx'
      out_csv = tmp_dir / 'safe-write.csv'

      payload_rows = [
        ['=SUM(1,2)', '=CMD|\' /C calc\'!A0', '+1+1', '@SUM(A1:A2)', -42.5],
        ['  =HYPERLINK("http://evil")', '-10+20', '普通文本', '中文 · Café', 100],
      ]
      res = sheet.run(
        'write',
        [],
        out_xlsx,
        {'headers': ['列1', '列2', '列3', '列4', '数值'], 'rows': payload_rows},
      )
      self.assertTrue(any('纯文本' in w for w in res['warnings']))

      wb = openpyxl.load_workbook(out_xlsx, data_only=False)
      try:
        ws = wb.active
        for coord, expected_text in (
          ('A2', '=SUM(1,2)'),
          ('B2', "=CMD|' /C calc'!A0"),
          ('C2', '+1+1'),
          ('D2', '@SUM(A1:A2)'),
          ('A3', '  =HYPERLINK("http://evil")'),
          ('B3', '-10+20'),
        ):
          cell = ws[coord]
          self.assertEqual(cell.value, expected_text)
          self.assertEqual(cell.data_type, 's', f'{coord} must be literal string, not formula')
          self.assertTrue(cell.quotePrefix, f'{coord} must set quotePrefix=True')
        # Legitimate negative float stays numeric
        self.assertEqual(ws['E2'].value, -42.5)
        self.assertEqual(ws['E2'].data_type, 'n')
      finally:
        wb.close()

      # CSV output neutralizes formula-like text with leading single quote, keeps -42.5 numeric
      csv_res = sheet.run(
        'write',
        [],
        out_csv,
        {'headers': ['公式文本', '负数'], 'rows': [['=1+1', -42.5]]},
      )
      self.assertTrue(any('单引号' in w for w in csv_res['warnings']))
      csv_text = out_csv.read_text(encoding='utf-8')
      self.assertIn("'=1+1,-42.5", csv_text)

      # Explicit fill rejects dangerous / external formulas
      with self.assertRaises(DocumentToolError) as ctx:
        sheet.run('fill', [out_xlsx], tmp_dir / 'bad-formula.xlsx', {'range': 'F2:F2', 'formula': '=WEBSERVICE("https://x")'})
      self.assertEqual(ctx.exception.code, 'UNMAINTAINABLE_FORMULA')

  def test_filter_fill_totals_and_gb18030_csv(self):
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      gb_csv = tmp_dir / 'gb18030-orders.csv'
      gb_csv.write_bytes('供应商,单价,数量,运费\n松木工坊,45,8,40\nCedar,45,8,27\n北境建材,50,8,30\n'.encode('gb18030'))

      insp = sheet.run('inspect', [gb_csv], None, {})
      self.assertEqual(insp['preview']['encoding'], 'gb18030')
      self.assertEqual(insp['preview']['totalRows'], 3)

      # Fill total formulas + totals row from CSV into .xlsx
      filled_xlsx = tmp_dir / 'filled.xlsx'
      fill_res = sheet.run(
        'fill',
        [gb_csv],
        filled_xlsx,
        {
          'range': 'E2:E4',
          'header': '总价',
          'rule': 'total',
          'totals': {'数量': 'SUM', '总价': 'SUM'},
        },
      )
      self.assertEqual(fill_res['preview']['filledFormulas'], 5)

      wb = openpyxl.load_workbook(filled_xlsx, data_only=False)
      try:
        ws = wb.active
        self.assertEqual(ws['E1'].value, '总价')
        self.assertEqual(ws['E2'].value, '=B2*C2+D2')
        self.assertEqual(ws['E4'].value, '=B4*C4+D4')
        self.assertEqual(ws['C5'].value, '=SUM(C2:C4)')
        self.assertEqual(ws['E5'].value, '=SUM(E2:E4)')
      finally:
        wb.close()

      # Filter to a new sheet (non-destructive: keeps Sheet1 formulas untouched)
      filtered_xlsx = tmp_dir / 'filtered.xlsx'
      flt_res = sheet.run(
        'filter',
        [filled_xlsx],
        filtered_xlsx,
        {
          'range': 'A1:E4',
          'filters': [{'column': '单价', 'op': 'lte', 'value': 45}, {'column': '运费', 'op': 'lt', 'value': 35}],
          'targetSheet': '筛选结果',
        },
      )
      self.assertEqual(flt_res['preview']['matchedRows'], 1)
      wb2 = openpyxl.load_workbook(filtered_xlsx, data_only=False)
      try:
        self.assertIn('筛选结果', wb2.sheetnames)
        self.assertEqual(wb2['筛选结果']['A2'].value, 'Cedar')
        self.assertEqual(wb2['筛选结果']['E2'].value, '=B2*C2+D2')
        self.assertEqual(wb2['Sheet1']['E5'].value, '=SUM(E2:E4)')
      finally:
        wb2.close()


if __name__ == '__main__':
  unittest.main()
