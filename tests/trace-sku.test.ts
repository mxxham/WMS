/** Lacak batch → Daftar batch per SKU (lib/trace-sku.ts): reading a pasted request, batches per material, the reply sheets. */
import { strict as assert } from 'node:assert';
import {
  buildSkuReport, parseQty, parseSkuRequest, skuReplyTsv, skuReportSheets, skuReportTotals, skuSummaryRows,
  type SkuItem, type SkuStock,
} from '../lib/trace-sku';
import { SUMMARY_HEADERS } from '../lib/near-expired';

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

// An e-mail table pasted from Outlook: one cell per line, blank lines and padding between.
const EMAIL = [
  'Dear Pak Ismail & Pak Somad,', '',
  'Mohon dikirimkan data batch number, production dan expired date dari produk berikut :', '',
  'Material', '    ', '', 'Product', '    ', '', 'Family', '    ', '', 'Stock I003', '',
  '550058593', '    ', '', 'Adv4TAX515W40SLMA2_12*0.8L_A04W', '    ', '', 'Advance', '    ', '', '                             3,474', '',
  '550044709', '    ', '', 'Adv4TAX5Sc10W30SLMB_12*0.8L_A04W', '    ', '', 'Advance', '    ', '', '                             7,854', '',
  '550044635', '    ', '', 'Rimula R2 40 CF_12*1L_A04W', '    ', '', 'Rimula', '    ', '', '                                    42', '',
  '550025058', '    ', '', 'Spirax S2 G 90_4*4L_A04W', '    ', '', 'Spirax', '    ', '', '                                      5 ', '',
  'Terima kasih,', 'Budi', '081234567890',
].join('\n');

const stock = (over: Partial<SkuStock> = {}): SkuStock => ({
  bin_code: 'CA10A02', zone: 'CA', sku: '550058593', description: 'Advance AX5 15W-40 12x0.8L', uom: 'CAR',
  batch_lot: '14H26JJ', quantity: 40, expiry_date: '2030-08-14', received_date: null, days_remaining: 1367, held: 0, ...over,
});
const ITEMS: SkuItem[] = [
  { sku: '550058593', description: 'Advance AX5 15W-40 12x0.8L', uom: 'CAR', shelf_life_months: null },
  { sku: '550044709', description: 'Advance AX5 Sc 10W-30 12x0.8L', uom: 'CAR', shelf_life_months: 60 },
  { sku: '550044635', description: 'Rimula R2 40 12x1L', uom: 'CAR', shelf_life_months: null },
];

console.log('\nDaftar batch per SKU');

test('quantities: thousands separators either way, plain and decimal numbers', () => {
  assert.equal(parseQty('3,474'), 3474); assert.equal(parseQty('3.474'), 3474); assert.equal(parseQty('1,234,567'), 1234567);
  assert.equal(parseQty('42'), 42); assert.equal(parseQty('12.5'), 12.5); assert.equal(parseQty('12,5'), 12.5);
  assert.equal(parseQty('Advance'), null); assert.equal(parseQty('12*1L'), null);
});

test('an e-mail table: material, product name and Stock I003, in the order written', () => {
  assert.deepEqual(parseSkuRequest(EMAIL), [
    { sku: '550058593', name: 'Adv4TAX515W40SLMA2_12*0.8L_A04W', sap: 3474 },
    { sku: '550044709', name: 'Adv4TAX5Sc10W30SLMB_12*0.8L_A04W', sap: 7854 },
    { sku: '550044635', name: 'Rimula R2 40 CF_12*1L_A04W', sap: 42 },
    // the phone number in the signature is not this material's stock
    { sku: '550025058', name: 'Spirax S2 G 90_4*4L_A04W', sap: 5 },
  ]);
});

test('rows copied from Excel (tabs), a bare list, and a sentence all read the same way', () => {
  assert.deepEqual(parseSkuRequest('550058593\tAdv 0.8L\tAdvance\t3474\n550058592\tAdv 1L\tAdvance\t3,595'), [
    { sku: '550058593', name: 'Adv 0.8L', sap: 3474 }, { sku: '550058592', name: 'Adv 1L', sap: 3595 }]);
  assert.deepEqual(parseSkuRequest('550058593\n550058592\n550058593').map((x) => x.sku), ['550058593', '550058592']);
  assert.deepEqual(parseSkuRequest('tolong cek 550058593, 550058592 dan 550077345').map((x) => [x.sku, x.sap]),
    [['550058593', null], ['550058592', null], ['550077345', null]]);
  assert.deepEqual(parseSkuRequest('tidak ada nomor, hanya 12345 dan 1234567890'), []);
});

const STOCK = [
  stock(), stock({ bin_code: 'CB03B01', quantity: 12 }),
  stock({ batch_lot: '02K26JJ', expiry_date: '2030-11-02', bin_code: 'CA02A01', quantity: 30, held: 4 }),
  stock({ sku: '550044709', batch_lot: '12658123', expiry_date: '2031-03-10', bin_code: 'CC01A01', quantity: 100 }),
  stock({ sku: '550044709', batch_lot: '14H26JJ', expiry_date: '1930-08-14', days_remaining: -35000, bin_code: 'QUARANTINE', zone: 'QUARANTINE', quantity: 6 }),
  stock({ sku: '550044709', batch_lot: '', expiry_date: null, days_remaining: null, bin_code: 'STAGING', zone: 'STAGING', quantity: 2 }),
  stock({ sku: '550058593', batch_lot: 'ZERO', quantity: 0 }),
  stock({ sku: '559999999', quantity: 999 }), // not asked for
];

test('batches per material: earliest expiry first, bins summed, one line per batch + expiry', () => {
  const rows = buildSkuReport(parseSkuRequest(EMAIL), STOCK, ITEMS, 48);
  assert.deepEqual(rows.map((r) => r.sku), ['550058593', '550044709', '550044635', '550025058']);
  const a = rows[0];
  assert.equal(a.wms, 82); assert.equal(a.sap, 3474); assert.equal(a.diff, -3392);
  assert.deepEqual(a.batches.map((b) => [b.batch, b.expiry, b.qty]), [['14H26JJ', '2030-08-14', 52], ['02K26JJ', '2030-11-02', 30]]);
  assert.deepEqual(a.batches[0].bins, [{ code: 'CA10A02', qty: 40 }, { code: 'CB03B01', qty: 12 }]);
  assert.equal(a.batches[1].held, 4);
});

test('production date: from the batch code, else expiry minus the item shelf life; mismatches are named', () => {
  const rows = buildSkuReport(parseSkuRequest(EMAIL), STOCK, ITEMS, 48);
  assert.equal(rows[0].batches[0].mfg, '2026-08-14'); assert.equal(rows[0].batches[0].mfgSource, 'batch'); assert.equal(rows[0].batches[0].note, null);
  const b = rows[1].batches;
  assert.deepEqual(b.map((x) => x.batch), ['14H26JJ', '12658123', '']); // 1930 first, no date last
  // SAP lot number, 60-month item: 10 Mar 2031 - 60 months
  assert.equal(b[1].mfg, '2026-03-10'); assert.equal(b[1].mfgSource, 'shelf_life');
  // date-coded batch with a 1930 expiry: production from the code, expiry flagged (60 months -> 14 Aug 2031)
  assert.equal(b[0].mfg, '2026-08-14'); assert.match(b[0].note ?? '', /2031-08-14 \(tahun salah\)/);
  assert.equal(b[0].held, 6); // quarantine
  assert.equal(b[2].mfg, null); assert.equal(b[2].mfgSource, null);
});

test('a material with nothing on hand, and one the item master does not know, still get a row', () => {
  const rows = buildSkuReport(parseSkuRequest(EMAIL), STOCK, ITEMS, 48);
  assert.equal(rows[2].wms, 0); assert.equal(rows[2].known, true); assert.equal(rows[2].diff, -42); assert.deepEqual(rows[2].batches, []);
  assert.equal(rows[3].known, false); assert.equal(rows[3].description, null);
  assert.deepEqual(skuReportTotals(rows), { skus: 4, withStock: 2, unknown: 1, batches: 5, wms: 190, sap: 11375, diff: 190 - 11375, differing: 4 });
});

test('a request without stock figures is not compared', () => {
  const rows = buildSkuReport(parseSkuRequest('550058593\n550044635'), STOCK, ITEMS, 48);
  assert.equal(rows[0].diff, null);
  const t = skuReportTotals(rows);
  assert.equal(t.sap, null); assert.equal(t.diff, null); assert.equal(t.differing, 0);
});

test('the reply: the file\'s eight columns, one line per batch + expiry + GR date, a Grand Total', () => {
  const rows = buildSkuReport(parseSkuRequest(EMAIL), STOCK, ITEMS, 48);
  const reply = skuSummaryRows(rows, '2026-11-24');
  assert.equal(reply.length, 5); // 2 + 3; a material with nothing on hand has no line, like the pivot
  assert.deepEqual(Object.keys(reply[0]), [...SUMMARY_HEADERS]);
  assert.deepEqual(reply[0], {
    item: '550044709', Description: 'Adv4TAX5Sc10W30SLMB_12*0.8L_A04W', Batch: '14H26JJ', 'Expired Date': '1930-08-14',
    'GR date': '', 'Aging Expired': '96 Year, 3 Month, 10 Days lewat', 'Aging day': '', Total: 6,
  });
  assert.deepEqual(reply.map((r) => [r.item, r.Batch, r.Total]), [
    ['550044709', '14H26JJ', 6], ['550044709', '12658123', 100], ['550044709', '', 2],
    ['550058593', '14H26JJ', 52], ['550058593', '02K26JJ', 30],
  ]);
  const sheets = skuReportSheets(rows, '2026-11-24');
  assert.deepEqual(sheets.extra.map((s) => s.name), ['Ringkasan', 'Per bin']);
  assert.equal(sheets.summary.length, 5);
  assert.equal(sheets.extra[0].rows.length, 4);
  assert.equal(sheets.extra[0].rows[0]['Stock WMS'], 82);
  assert.equal('Selisih' in sheets.extra[0].rows[0], false); // the summary keeps the comparison out of the sheet
  assert.equal(sheets.extra[0].rows[0]['Expired terdekat'], '2030-08-14');
  assert.equal(sheets.extra[1].rows.length, 6);
  const tsv = skuReplyTsv(rows, '2026-11-24').split('\n');
  assert.equal(tsv[0], SUMMARY_HEADERS.join('\t'));
  assert.equal(tsv[1], ['550044709', 'Adv4TAX5Sc10W30SLMB_12*0.8L_A04W', '14H26JJ', '1930-08-14', '', '96 Year, 3 Month, 10 Days lewat', '', 6].join('\t'));
  assert.equal(tsv[6], ['Grand Total', '', '', '', '', '', '', 190].join('\t'));
  assert.equal(tsv.length, 7);
});

test('GR date is part of the identity: one batch received twice is two lines, each aged from its own GR', () => {
  const s = [
    stock({ bin_code: 'CA10A02', quantity: 10, received_date: '2026-11-20' }),
    stock({ bin_code: 'CA10A03', quantity: 5, received_date: '2026-11-22' }),
  ];
  const rows = buildSkuReport(parseSkuRequest('550058593'), s, ITEMS, 48);
  assert.deepEqual(rows[0].batches.map((b) => [b.gr, b.qty]), [['2026-11-20', 10], ['2026-11-22', 5]]);
  const summary = skuSummaryRows(rows, '2026-11-24');
  assert.deepEqual(summary.map((r) => [r['GR date'], r['Aging day'], r.Total]),
    [['2026-11-20', '0 Month,  4 Days', 10], ['2026-11-22', '0 Month,  2 Days', 5]]);
});

console.log(`\n  ${passed} passed, ${failed} failed\n`);
if (failed) process.exit(1);
