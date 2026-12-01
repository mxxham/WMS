/**
 * "summary near expired" (lib/near-expired.ts, lib/summary-workbook.ts): the
 * Shell workbook's DATEDIF aging text, the pivot's grouping (item + description
 * + batch + expiry + GR date), and the workbook written the way the file is —
 * eight columns, real date cells, a Grand Total.
 */
import { strict as assert } from 'node:assert';
import ExcelJS from 'exceljs';
import {
  SUMMARY_HEADERS, agingDay, agingExpired, buildSummaryRows, datedif, summaryTotal, type SummaryLine,
} from '../lib/near-expired';
import { SUMMARY_SHEET, buildSummaryWorkbook } from '../lib/summary-workbook';

let passed = 0, failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const line = (o: Partial<SummaryLine> = {}): SummaryLine => ({
  sku: '550058593', description: 'Advance AX5 15W-40', batch: '14H26JJ', expiry: '2030-08-14', received: '2026-11-20', qty: 10, ...o,
});

(async () => {
  await test('DATEDIF: complete years, months and days as the workbook formula counts them', () => {
    assert.deepEqual(datedif('2026-11-24', '2030-05-21'), { y: 3, m: 5, d: 27 });
    assert.deepEqual(datedif('2026-11-24', '2028-08-17'), { y: 1, m: 8, d: 24 });
    assert.deepEqual(datedif('2026-11-20', '2026-11-24'), { y: 0, m: 0, d: 4 });
    assert.deepEqual(datedif('2026-11-24', '2027-11-24'), { y: 1, m: 0, d: 0 });
    // 31 Jan + "one month" is the end of February: no negative days at a month end
    assert.deepEqual(datedif('2026-01-31', '2026-03-01'), { y: 0, m: 1, d: 1 });
  });

  await test('Aging Expired: "Y Year, M Month, D Days", expired stock says so, a blank expiry stays blank', () => {
    assert.equal(agingExpired('2026-11-24', '2030-05-21'), '3 Year, 5 Month, 27 Days');
    assert.equal(agingExpired('2026-11-24', '2028-08-17'), '1 Year, 8 Month, 24 Days');
    assert.equal(agingExpired('2026-11-24', '2026-12-01'), '0 Year, 0 Month, 7 Days');
    assert.equal(agingExpired('2026-11-24', '2026-11-20'), '0 Year, 0 Month, 4 Days lewat');
    assert.equal(agingExpired('2026-11-24', null), '');
  });

  await test("Aging day: months + days since GR, the formula's two spaces after the comma", () => {
    assert.equal(agingDay('2026-11-20', '2026-11-24'), '0 Month,  4 Days');
    assert.equal(agingDay('2026-08-14', '2026-11-24'), '3 Month,  10 Days');
    assert.equal(agingDay(null, '2026-11-24'), '');
  });

  await test('rows group by item + description + batch + expiry + GR date, sorted, empty quantities dropped', () => {
    const rows = buildSummaryRows([
      line({ batch: 'B2', expiry: '2031-01-02', received: '2026-11-22', qty: 5 }),
      line({ qty: 10 }), line({ qty: 7 }), line(), // one batch received once, three bins
      line({ qty: 0 }),
      line({ sku: '550044709', batch: 'A1', expiry: '2030-12-31', received: null, qty: 3 }),
      line({ sku: '550044709', batch: 'A1', expiry: '2030-12-31', received: null, qty: 4 }),
    ], '2026-11-24');
    assert.deepEqual(rows.map((r) => [r.item, r.Batch, r["Expired Date"], r["GR date"], r.Total]), [
      ['550044709', 'A1', '2030-12-31', '', 7],
      ['550058593', '14H26JJ', '2030-08-14', '2026-11-20', 27],
      ['550058593', 'B2', '2031-01-02', '2026-11-22', 5],
    ]);
    assert.equal(rows[1]["Aging Expired"], '3 Year, 8 Month, 21 Days');
    assert.equal(rows[1]["Aging day"], '0 Month,  4 Days');
    assert.equal(rows[0]["Aging day"], '');
    assert.equal(summaryTotal(rows), 39);
  });

  await test('the workbook: the file\'s sheet name, eight headers, real date cells, Grand Total', async () => {
    const rows = buildSummaryRows([
      line(),
      line({ sku: '550044709', description: 'Advance AX5 Sc 10W-30', batch: 'A1', expiry: '2030-12-31', received: null, qty: 3 }),
    ], '2026-11-24');
    const buf = await buildSummaryWorkbook(rows, [{ name: 'Ringkasan', rows: [{ Material: '550058593', 'Stock WMS': 10 }] }]).xlsx.writeBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as ArrayBuffer);

    assert.equal(SUMMARY_SHEET, 'summary near expired');
    assert.deepEqual(wb.worksheets.map((w) => w.name), [SUMMARY_SHEET, 'Ringkasan']);
    const ws = wb.getWorksheet(SUMMARY_SHEET)!;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((c) => ws.getCell(1, c).value), [...SUMMARY_HEADERS]);
    assert.deepEqual([2, 3, 4].map((r) => ws.getCell(r, 1).value), [550044709, 550058593, 'Grand Total']);

    const exp = ws.getCell(3, 4).value as Date;
    assert.ok(exp instanceof Date);
    assert.equal(exp.toISOString().slice(0, 10), '2030-08-14');
    assert.equal(ws.getCell(3, 4).numFmt, 'mm-dd-yy');
    assert.equal(exp.getUTCDate(), 14);
    assert.equal(ws.getCell(3, 5).numFmt, 'mm-dd-yy');
    assert.equal(ws.getCell(3, 6).value, '3 Year, 8 Month, 21 Days');
    assert.equal(ws.getCell(3, 7).value, '0 Month,  4 Days');
    assert.equal(ws.getCell(3, 8).value, 10);
    assert.equal(ws.getCell(4, 8).value, 13);
    assert.equal(ws.views[0]?.state, 'frozen');

    const extra = wb.getWorksheet('Ringkasan')!;
    assert.deepEqual([1, 2].map((c) => extra.getCell(1, c).value), ['Material', 'Stock WMS']);
    assert.equal(extra.getCell(2, 2).value, 10);
  });

  await test('an empty summary still writes the headers and no Grand Total', async () => {
    const buf = await buildSummaryWorkbook([]).xlsx.writeBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as ArrayBuffer);
    const ws = wb.getWorksheet(SUMMARY_SHEET)!;
    assert.equal(ws.getCell(1, 1).value, 'item');
    assert.equal(ws.getCell(2, 1).value, null);
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
