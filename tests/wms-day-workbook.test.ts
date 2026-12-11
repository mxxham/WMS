/**
 * Laporan WMS harian workbook: both data sheets are real Excel tables (filter
 * buttons, Total row), dates are real dates, the SAP sheet's Selisih is a
 * formula, and the WMS sheet lists every bin — an empty one carrying what was
 * last in it. Written to a buffer and read back, as a user opening it would.
 */
import { strict as assert } from 'node:assert';
import ExcelJS from 'exceljs';
import { buildWmsDayWorkbook, rowStatus, type WmsDayRow, type WmsLastOut } from '../lib/wms-day-workbook';

let passed = 0, failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const row = (o: Partial<WmsDayRow>): WmsDayRow => ({
  bin_code: 'CE11A02', sku: '550061081', description: 'HELIX', uom: 'CAR', upp: 44, batch_lot: 'B1',
  expiry_date: '2030-08-05', received_date: '2026-10-05',
  on_hand: 0, pick: 0, b_out: 0, b_in: 0, putaway: 0, adjust: 0, remain: 0, ...o,
});

const lastOut = (o: Partial<WmsLastOut>): WmsLastOut => ({
  bin_code: 'CE11A03', is_rack: true, is_shell: true, state: 'ACTIVE',
  last_sku: '550061081', last_description: 'HELIX', last_uom: 'CAR', last_batch: 'B1',
  last_expiry: '2030-08-05', last_qty: 44, last_out_at: '2026-10-04T03:00:00+00:00',
  last_out_reason: 'PICK', same_ts: 1, ...o,
});

const rows = [
  row({ bin_code: 'CE11E01', on_hand: 44, remain: 44 }),
  row({ bin_code: 'CE11A02', on_hand: 54, pick: 13, b_out: 41, b_in: 41, adjust: 34, remain: 41 }),
  row({ bin_code: 'CA01C01', sku: '550058592', on_hand: 0, adjust: -44, remain: 0 }),
];

async function roundTrip(rs: WmsDayRow[], out: WmsLastOut[] = []) {
  const buf = await buildWmsDayWorkbook(rs, '2026-10-05', new Date(Date.UTC(2026, 9, 5, 10)), out).xlsx.writeBuffer();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  return wb;
}

/** Data rows of a sheet, without header/total. */
function dataRows(ws: ExcelJS.Worksheet, width: number) {
  const out: ExcelJS.CellValue[][] = [];
  for (let r = 5; r <= (ws.rowCount || 0); r++) {
    if (ws.getCell(r, 1).value === 'Total') break;
    out.push(Array.from({ length: width }, (_, i) => ws.getCell(r, i + 1).value));
  }
  return out;
}

const colSum = (ws: ExcelJS.Worksheet, col: number) =>
  dataRows(ws, col).reduce((s, r) => s + Number(r[col - 1] ?? 0), 0);

(async () => {
  await test('status separates stock, emptied today, and import zeroing', () => {
    assert.equal(rowStatus(rows[0]), 'Ada stok');
    assert.equal(rowStatus(rows[2]), 'Nol oleh impor/adjust');
    assert.equal(rowStatus(row({ on_hand: 10, pick: 10 })), 'Habis hari ini');
  });

  await test('WMS and SAP sheets are Excel tables with filters and a Total row', async () => {
    const wb = await roundTrip(rows);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['WMS', 'SAP', 'Nol impor', 'Catatan']);
    for (const name of ['WMS', 'SAP', 'Nol impor']) {
      const ws = wb.getWorksheet(name)!;
      const t = Object.values((ws as unknown as { tables: Record<string, { table: { tableRef: string; autoFilterRef?: string; totalsRow: boolean; columns: { filterButton?: boolean }[] } }> }).tables)[0];
      assert.ok(t, `${name} has a table`);
      assert.ok(t.table.tableRef.startsWith('A4:'), `${name} table starts under the title`);
      assert.ok(t.table.autoFilterRef, `${name} has filter buttons`);
      assert.equal(t.table.totalsRow, true);
      assert.ok(t.table.columns.every((c) => c.filterButton !== false));
      assert.equal(ws.views[0]?.state, 'frozen');
    }
  });

  await test('WMS rows sorted by bin, numbers and dates typed, header on row 4', async () => {
    const ws = (await roundTrip(rows)).getWorksheet('WMS')!;
    assert.equal(ws.getCell('A4').value, 'Lokasi');
    assert.deepEqual([5, 6].map((r) => ws.getCell(r, 1).value), ['CE11A02', 'CE11E01']);
    assert.equal(ws.getCell(5, 15).value, 41);
    const exp = ws.getCell(5, 7).value as Date;
    assert.ok(exp instanceof Date);
    assert.equal(exp.toISOString().slice(0, 10), '2030-08-05');
    assert.equal(ws.getCell(7, 1).value, 'Total');
  });

  await test('header is coloured on the cells, not left to the table style', async () => {
    const ws = (await roundTrip(rows)).getWorksheet('WMS')!;
    const h = ws.getCell('A4');
    assert.equal((h.fill as ExcelJS.FillPattern).fgColor?.argb, 'FF1F3864');
    assert.equal(h.font.color?.argb, 'FFFFFFFF');
    assert.equal(ws.getCell('J3').value, 'Gerak hari ini');
  });

  await test('import-zeroed rows go to Nol impor, out of SAP — and now also to WMS as Kosong', async () => {
    const wb = await roundTrip(rows, [lastOut({ bin_code: 'CA01C01', last_sku: '550058592', last_qty: 44, last_out_reason: 'Impor nol' })]);
    const nol = wb.getWorksheet('Nol impor')!;
    assert.equal(nol.getCell(5, 1).value, 'CA01C01');
    assert.equal(nol.getCell(5, 14).value, -44);
    const sap = wb.getWorksheet('SAP')!;
    assert.deepEqual([5, 6].map((r) => sap.getCell(r, 1).value), ['550061081', 'Total']);
    const wms = wb.getWorksheet('WMS')!;
    const zeroRow = dataRows(wms, 23).find((r) => r[0] === 'CA01C01')!;
    assert.equal(zeroRow[15], 'Kosong');
    assert.equal(zeroRow[16], '550058592');
    assert.equal(zeroRow[22], 'Impor nol');
    assert.equal((await roundTrip(rows.slice(0, 2))).getWorksheet('Nol impor'), undefined);
  });

  await test('an empty bin gets one Kosong row with its last item, B..H blank, day movements zero', async () => {
    const ws = (await roundTrip(rows, [lastOut({})])).getWorksheet('WMS')!;
    assert.equal(ws.getCell(3, 17).value, 'Isi terakhir (bin kosong)');
    const r = dataRows(ws, 23).find((x) => x[0] === 'CE11A03')!;
    assert.ok(r, 'the empty bin is listed');
    assert.equal(r[15], 'Kosong');
    assert.deepEqual(r.slice(1, 8), [null, null, null, null, null, null, null]);
    assert.deepEqual(r.slice(8, 15), [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(r[16], '550061081');
    assert.equal(r[17], 'HELIX');
    assert.equal(r[18], 'B1');
    assert.equal((r[19] as Date).toISOString().slice(0, 10), '2030-08-05');
    assert.equal(r[20], 44);
    assert.equal((r[21] as Date).toISOString().slice(0, 10), '2026-10-04');
    assert.equal(r[22], 'PICK');
    assert.equal((ws.getCell(5 + dataRows(ws, 23).findIndex((x) => x[0] === 'CE11A03'), 16).fill as ExcelJS.FillPattern).fgColor?.argb, 'FFEDEDED');
  });

  await test('a bin that never held stock says belum pernah terisi, other last columns blank', async () => {
    const ws = (await roundTrip(rows, [lastOut({ last_sku: null, last_qty: null, last_out_at: null, last_out_reason: null, same_ts: 0 })])).getWorksheet('WMS')!;
    const r = dataRows(ws, 23).find((x) => x[0] === 'CE11A03')!;
    assert.equal(r[16], 'belum pernah terisi');
    assert.deepEqual(r.slice(17, 23), [null, null, null, null, null, null]);
  });

  await test('a blocked empty bin is Diblokir, a CKB / not-present / floor bin is not added', async () => {
    const out = [
      lastOut({ bin_code: 'CE11A03', state: 'BLOCKED' }),
      lastOut({ bin_code: 'CE11A04', last_sku: null }),
      lastOut({ bin_code: 'CG11A01', is_rack: true, is_shell: false }),      // CKB
      lastOut({ bin_code: 'CE33A01', state: 'NOT_PRESENT' }),                 // pillar
      lastOut({ bin_code: 'CE34A01', state: 'PLANNED' }),                     // not built
      lastOut({ bin_code: 'STAGING', is_rack: false }),                       // floor, no stock
    ];
    const ws = (await roundTrip(rows, out)).getWorksheet('WMS')!;
    const byBin = new Map(dataRows(ws, 23).map((r) => [r[0], r]));
    assert.equal(byBin.get('CE11A03')![15], 'Diblokir');
    assert.ok(byBin.has('CE11A04'));
    for (const b of ['CG11A01', 'CE33A01', 'CE34A01', 'STAGING']) assert.ok(!byBin.has(b), `${b} must not be added`);
  });

  await test('a bin with stock is never also a Kosong row', async () => {
    const ws = (await roundTrip(rows, [lastOut({ bin_code: 'CE11E01', last_sku: '550061081' })])).getWorksheet('WMS')!;
    const at = dataRows(ws, 23).filter((r) => r[0] === 'CE11E01');
    assert.equal(at.length, 1);
    assert.equal(at[0][15], 'Ada stok');
  });

  await test('several rows out at the same instant: first item + "+N lain"', async () => {
    const ws = (await roundTrip(rows, [lastOut({ same_ts: 3 })])).getWorksheet('WMS')!;
    const r = dataRows(ws, 23).find((x) => x[0] === 'CE11A03')!;
    assert.equal(r[16], '550061081 (+2 lain)');
  });

  await test('empty rows add zero: WMS totals and the SAP sheet are unchanged', async () => {
    const plain = (await roundTrip(rows)).getWorksheet('WMS')!;
    const withEmpty = (await roundTrip(rows, [lastOut({}), lastOut({ bin_code: 'CE11A04', last_sku: null })])).getWorksheet('WMS')!;
    for (const c of [9, 10, 11, 12, 13, 14, 15]) {
      assert.equal(colSum(withEmpty, c), colSum(plain, c), `column ${c} total unchanged`);
    }
    const sapPlain = (await roundTrip(rows)).getWorksheet('SAP')!;
    const sapEmpty = (await roundTrip(rows, [lastOut({})])).getWorksheet('SAP')!;
    assert.deepEqual(dataRows(sapEmpty, 11), dataRows(sapPlain, 11));
  });

  await test('Keluar pada is the Jakarta day of the movement, not the UTC one', async () => {
    // 23:30 UTC on 4 Oct is 06:30 on 5 Oct in Jakarta.
    const ws = (await roundTrip(rows, [lastOut({ last_out_at: '2026-10-04T23:30:00+00:00' })])).getWorksheet('WMS')!;
    const r = dataRows(ws, 23).find((x) => x[0] === 'CE11A03')!;
    assert.equal((r[21] as Date).toISOString().slice(0, 10), '2026-10-05');
  });

  await test('the row-2 summary splits stock rows, empty bins and total bins', async () => {
    const ws = (await roundTrip(rows, [lastOut({}), lastOut({ bin_code: 'CE11A04', state: 'BLOCKED' })])).getWorksheet('WMS')!;
    const sub = String(ws.getCell(2, 1).value);
    assert.match(sub, /2 baris stok/);
    assert.match(sub, /1 bin kosong/);
    assert.match(sub, /1 bin diblokir/);
    assert.match(sub, /4 bin total/);
  });

  await test('WMS table ends at column W, Nol impor still at P', async () => {
    const wb = await roundTrip(rows, [lastOut({ bin_code: 'CA01C01', last_sku: '550058592' })]);
    const wms = Object.values((wb.getWorksheet('WMS') as unknown as { tables: Record<string, { table: { tableRef: string } }> }).tables)[0];
    assert.match(wms.table.tableRef, /:W\d+$/);
    const nol = Object.values((wb.getWorksheet('Nol impor') as unknown as { tables: Record<string, { table: { tableRef: string } }> }).tables)[0];
    assert.match(nol.table.tableRef, /:P\d+$/);
  });

  await test('SAP sums per SKU and Selisih is a formula on the typed SAP stock', async () => {
    const ws = (await roundTrip(rows)).getWorksheet('SAP')!;
    assert.equal(ws.getCell(5, 1).value, '550061081');
    assert.equal(ws.getCell(5, 4).value, 2);
    assert.equal(ws.getCell(5, 9).value, 85);
    const f = ws.getCell(5, 11).value as { formula: string };
    assert.equal(f.formula, 'IF(J5="","",I5-J5)');
  });

  await test('an empty day still writes a valid workbook', async () => {
    const wb = await roundTrip([]);
    assert.equal(wb.getWorksheet('WMS')!.getCell('A4').value, 'Lokasi');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
