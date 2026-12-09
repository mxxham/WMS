/**
 * Riwayat barang (lib/item-history.ts): stock card and running balance, the
 * mass balance, one step back (receipts), one step forward (shipments), the
 * batch ladder, the exceptions and the Excel sheets.
 */
import { strict as assert } from 'node:assert';
import { buildPositions } from '../lib/trace';
import {
  balanceRows, batchRows, buildBatchLadder, buildCard, buildItemAlerts, buildItemHeader, buildMassBalance,
  buildOneDown, buildOneUp, cardRows, downRows, filterCard, itemFileName, itemSheets, moveKind, openingBefore,
  truckMismatch, upRows,
  type ItemExpected, type ItemHold, type ItemLoad, type ItemMaster, type ItemMove, type ItemOutbound, type ItemReceipt, type ItemReport,
} from '../lib/item-history';

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const SKU = '550044709';
const item: ItemMaster = {
  sku: SKU, description: 'Helix HX7 4x4L', uom: 'CAR', upp: 40, volume_l: 4, abc_class: 'A', shelf_life_months: 48,
};

let seq = 0;
const mv = (over: Partial<ItemMove> = {}): ItemMove => ({
  id: `m${String(++seq).padStart(3, '0')}`, type: 'inbound', quantity: 40, batch_lot: '29E26JJ', expiry_date: '2030-08-14',
  created_at: '2026-12-01T02:00:00Z', note: null, reason_code: null, by_name: null, approved_by_name: null, user: null,
  from_bin: null, to_bin: 'CA10A02', shipment: null, wave_no: null, wave_date: null, truck: null, destination: null,
  ref_id: null, ...over,
});

/** The ordinary life of 40 cartons: in, put away, 10 picked, two corrections. */
const ordinary = (): ItemMove[] => [
  mv({ id: 'm-in', type: 'inbound', quantity: 40, to_bin: 'STAGING', ref_id: 'r-1', created_at: '2026-12-01T02:00:00Z' }),
  mv({ id: 'm-put', type: 'putaway', quantity: 40, from_bin: 'STAGING', to_bin: 'CA10A02', created_at: '2026-12-01T03:00:00Z' }),
  mv({ id: 'm-pick', type: 'picking', quantity: 10, from_bin: 'CA10A02', to_bin: null, shipment: 'S100', wave_no: '7', wave_date: '2026-12-02', truck: 'B 1234 CD', created_at: '2026-12-02T04:00:00Z', ref_id: null }),
  mv({ id: 'm-adj-1', type: 'adjustment', quantity: -2, from_bin: null, to_bin: 'CA10A02', reason_code: 'COUNT_VARIANCE', created_at: '2026-12-03T01:00:00Z' }),
  mv({ id: 'm-adj-2', type: 'adjustment', quantity: 1, from_bin: null, to_bin: 'CA10A02', reason_code: 'FOUND', created_at: '2026-12-03T02:00:00Z' }),
];

const stock = (over: Partial<Parameters<typeof buildPositions>[0][number]> = {}) => ({
  bin_code: 'CA10A02', zone: 'CA', rack: 'CA10', level: 'A', bin_status: 'active', sku: SKU, description: item.description,
  uom: 'CAR', upp: 40, batch_lot: '29E26JJ', quantity: 29, expiry_date: '2030-08-14', received_date: '2026-12-01',
  days_remaining: 1340, held: 0, hold_reasons: null, ...over,
});
const positionsOf = (rows = [stock()] as ReturnType<typeof stock>[], tasks: Parameters<typeof buildPositions>[1] = []) =>
  buildPositions(rows, tasks, '2026-12-08');

const receipt = (over: Partial<ItemReceipt> = {}): ItemReceipt => ({
  id: 'r-1', doc_no: 'DO-001', plan_date: '2026-12-01', source: 'PLAN', shipment_no: 'S100', sales_order: 'SO-9',
  container_no: 'CONT-1', seal_no: 'SEAL-1', transporter: 'PT Tiga Jaya', slot_time: '08:00', status: 'POSTED',
  posted_at: '2026-12-01T02:10:00Z', posted_by_name: 'Budi', checked_by_name: 'Andi', ...over,
});
const expected: ItemExpected[] = [{ receipt_id: 'r-1', quantity: 40 }];
const hold = (over: Partial<ItemHold> = {}): ItemHold => ({
  id: 'h1', scope: 'BATCH', bin_code: null, sku: SKU, batch_lot: '29E26JJ', expiry_date: null, quantity: null, covered_qty: 12,
  reason_code: 'RECALL', note: 'recall Shell', status: 'ACTIVE', created_by_name: 'Sari', created_at: '2026-12-04T03:00:00Z',
  released_by_name: null, released_at: null, ...over,
});

console.log('\nRiwayat barang');

test('the stock card runs a balance oldest first, with the effect of each type', () => {
  const card = buildCard(ordinary());
  assert.deepEqual(card.map((r) => r.id), ['m-in', 'm-put', 'm-pick', 'm-adj-1', 'm-adj-2']);
  assert.deepEqual(card.map((r) => r.delta), [40, 0, -10, -2, 1]);
  assert.deepEqual(card.map((r) => r.balance), [40, 40, 30, 28, 29]);
  assert.deepEqual(card.map((r) => r.kind), ['in', 'move', 'out', 'adjust', 'adjust']);
  assert.equal(card[2].label, 'Picking');
});

test('a putaway with no source bin is stock appearing, not a move', () => {
  const [r] = buildCard([mv({ type: 'putaway', quantity: 12, from_bin: null, to_bin: 'CA10A02' })]);
  assert.equal(r.delta, 12);
  assert.equal(r.kind, 'in');
});

test('an opening balance is its own line, never a penyesuaian', () => {
  assert.equal(moveKind({ type: 'adjustment', note: 'OPENING BALANCE 2026-11-01' }), 'opening');
  assert.equal(moveKind({ type: 'adjustment', note: 'Selisih hitung' }), 'adjust');
  assert.equal(moveKind({ type: 'inbound', note: null }), 'in');
  assert.equal(moveKind({ type: 'picking', note: null }), 'out');
  assert.equal(moveKind({ type: 'transfer', note: null }), 'move');
  const [r] = buildCard([mv({ type: 'adjustment', quantity: 100, note: 'OPENING BALANCE 2026-11-01' })]);
  assert.equal(r.balance, 100);
  assert.equal(r.kind, 'opening');
});

test('the date filter is a Jakarta day window and hides rows without changing a balance', () => {
  // 17:30Z is already 00:30 the next day in Jakarta.
  const card = buildCard([
    mv({ id: 'a', created_at: '2026-12-08T16:00:00Z' }),
    mv({ id: 'b', created_at: '2026-12-08T17:30:00Z' }),
  ]);
  assert.deepEqual(filterCard(card, { to: '2026-12-08' }).map((r) => r.id), ['a']);
  assert.deepEqual(filterCard(card, { from: '2026-12-09' }).map((r) => r.id), ['b']);
  assert.equal(filterCard(card, { from: '2026-12-09' })[0].balance, 80, 'the balance is all-time');
  assert.equal(openingBefore(card, '2026-12-09'), 40);
  assert.equal(openingBefore(card, undefined), 0);
});

test('the filters: type, batch, bin on either side, stock-changing only, free text', () => {
  const card = buildCard(ordinary());
  assert.deepEqual(filterCard(card, { type: 'picking' }).map((r) => r.id), ['m-pick']);
  assert.equal(filterCard(card, { batch: '29e26jj' }).length, 5);
  assert.equal(filterCard(card, { batch: 'other' }).length, 0);
  assert.deepEqual(filterCard(card, { bin: 'STAGING' }).map((r) => r.id), ['m-in', 'm-put']);
  assert.deepEqual(filterCard(card, { stock: true }).map((r) => r.id), ['m-in', 'm-pick', 'm-adj-1', 'm-adj-2']);
  assert.deepEqual(filterCard(card, { q: 's100' }).map((r) => r.id), ['m-pick']);
});

test('the mass balance adds up, and a gap is reported as a number', () => {
  const card = buildCard(ordinary());
  const b = buildMassBalance(card, 29);
  assert.equal(b.opening, 0);
  assert.equal(b.received, 40);
  assert.equal(b.shipped, 10);
  assert.equal(b.adjusted, -1);
  assert.equal(b.ledger, 29);
  assert.equal(b.onHand, 29);
  assert.equal(b.gap, 0);
  assert.equal(b.moves, 5);
  assert.equal(b.first, '2026-12-01T02:00:00Z');
  assert.equal(b.last, '2026-12-03T02:00:00Z');

  const short = buildMassBalance(card, 25);
  assert.equal(short.gap, -4, 'four cartons on hand are not explained by the ledger');
});

test('the header: on hand, reserved, held, available, pallets, litres, bins and batches', () => {
  const tasks = [{ task_type: 'PICK', sku: SKU, description: item.description, from_bin: 'CA10A02', to_bin: null, batch_lot: '29E26JJ', expiry_date: '2030-08-14', quantity: 9, wave_no: '8', planned_date: '2026-12-09', shipment_number: 'S101' }];
  const positions = positionsOf([stock({ quantity: 30, held: 4 }), stock({ bin_code: 'CA11A01', quantity: 10 })], tasks as never);
  const h = buildItemHeader(item, positions, buildCard(ordinary()));
  assert.equal(h.onHand, 40);
  assert.equal(h.reserved, 9);
  assert.equal(h.held, 4);
  assert.equal(h.available, 27);
  assert.equal(h.bins, 2);
  assert.equal(h.batches, 1);
  assert.equal(h.pallets, 1);
  assert.equal(h.litres, 160);
  assert.equal(h.earliest, '2030-08-14');
});

test('one step back: inbound grouped per receipt, with transporter and plan', () => {
  const ups = buildOneUp(buildCard(ordinary()), [receipt()], expected);
  assert.equal(ups.length, 1);
  const u = ups[0];
  assert.equal(u.doc_no, 'DO-001');
  assert.equal(u.transporter, 'PT Tiga Jaya');
  assert.equal(u.container_no, 'CONT-1');
  assert.equal(u.seal_no, 'SEAL-1');
  assert.equal(u.slot_time, '08:00');
  assert.equal(u.date, '2026-12-01');
  assert.equal(u.shipment_no, 'S100');
  assert.equal(u.qty, 40);
  assert.equal(u.planned, 40);
  assert.deepEqual(u.bins, ['STAGING']);
});

test('one step back: ref_id on a non-inbound row is never read as a receipt', () => {
  // A koreksi picklist points ref_id at the FOUND movement, a rebag at its job.
  const moves = [
    mv({ id: 'm-found', type: 'adjustment', quantity: 5, reason_code: 'FOUND', note: '2026-12-02 NO 7 #3', ref_id: 'some-movement-id' }),
    mv({ id: 'm-rebag', type: 'transfer', quantity: 5, from_bin: 'CG01A01', to_bin: 'CG01A02', ref_id: 'job-1' }),
  ];
  const ups = buildOneUp(buildCard(moves), [{ ...receipt({ id: 'some-movement-id', doc_no: 'BUKAN-DO' }) }]);
  assert.equal(ups.length, 0, 'no inbound row, so nothing came from a supplier here');
});

test('one step back: an inbound with no document still counts, by the day it landed', () => {
  const ups = buildOneUp(buildCard([mv({ id: 'm1', ref_id: null, created_at: '2026-12-05T02:00:00Z' })]), []);
  assert.equal(ups.length, 1);
  assert.equal(ups[0].doc_no, null);
  assert.equal(ups[0].transporter, null);
  assert.equal(ups[0].date, '2026-12-05');
  assert.equal(ups[0].planned, null);
});

test('one step forward: shipments with DO numbers, destination and both trucks', () => {
  const moves = [
    mv({ id: 'p1', type: 'picking', quantity: 10, from_bin: 'CA10A02', shipment: 'S100', wave_no: '7', wave_date: '2026-12-02', truck: 'B 1234 CD', created_at: '2026-12-02T04:00:00Z' }),
    mv({ id: 'p2', type: 'picking', quantity: 5, from_bin: 'CA11A01', shipment: 'S100', wave_no: '7', wave_date: '2026-12-02', truck: 'B 1234 CD', created_at: '2026-12-02T05:00:00Z' }),
    mv({ id: 'p3', type: 'picking', quantity: 2, from_bin: 'CA10A02', shipment: null, created_at: '2026-12-03T04:00:00Z' }),
  ];
  const outbound: ItemOutbound[] = [{ shipment_number: 'S100', sku: SKU, destination: 'Surabaya', truck: 'B 1234 CD', order_nos: ['DO-7', 'DO-8'] }];
  const loads: ItemLoad[] = [{ shipment_number: 'S100', truck: 'B 1234 CD', loaded_by_name: 'Joko', loaded_at: '2026-12-02T07:00:00Z' }];
  const downs = buildOneDown(buildCard(moves), outbound, loads);
  assert.equal(downs.length, 2);
  const s100 = downs.find((d) => d.shipment === 'S100')!;
  assert.equal(s100.qty, 15);
  assert.equal(s100.destination, 'Surabaya');
  assert.deepEqual(s100.orders, ['DO-7', 'DO-8']);
  assert.equal(s100.date, '2026-12-02');
  assert.equal(s100.truck_plan, 'B 1234 CD');
  assert.equal(s100.truck_load, 'B 1234 CD');
  assert.equal(s100.loaded_by, 'Joko');
  assert.deepEqual(s100.bins, ['CA10A02', 'CA11A01']);
  assert.equal(truckMismatch(s100.truck_plan, s100.truck_load), false);

  const manual = downs.find((d) => d.shipment === '(pick manual)')!;
  assert.equal(manual.qty, 2);
  assert.equal(manual.orders.length, 0);
});

test('the planned truck and the loaded truck disagree: that is a finding', () => {
  assert.equal(truckMismatch('B 1234 CD', 'b  1234  cd'), false, 'spacing and case are not a difference');
  assert.equal(truckMismatch('B 1234 CD', 'B 9999 ZZ'), true);
  assert.equal(truckMismatch('', 'B 9999 ZZ'), false, 'a missing plan is not a mismatch');
  assert.equal(truckMismatch(null, null), false);
  const downs = buildOneDown(buildCard([mv({ type: 'picking', quantity: 1, shipment: 'S9', truck: 'B 1' })]), [], [{ shipment_number: 'S9', truck: 'B 2', loaded_by_name: 'A', loaded_at: '2026-12-02T00:00:00Z' }]);
  assert.equal(downs[0].truck_plan, 'B 1');
  assert.equal(downs[0].truck_load, 'B 2');
});

test('the batch ladder keeps two expiry dates of one batch apart', () => {
  const moves = [
    mv({ id: 'a', batch_lot: 'B1', expiry_date: '2030-01-01', quantity: 40 }),
    mv({ id: 'b', batch_lot: 'B1', expiry_date: '2030-02-01', quantity: 20, created_at: '2026-12-01T05:00:00Z' }),
    mv({ id: 'c', batch_lot: 'B1', expiry_date: '2030-01-01', type: 'picking', quantity: 10, from_bin: 'CA10A02', created_at: '2026-12-02T05:00:00Z' }),
  ];
  const positions = positionsOf([
    stock({ batch_lot: 'B1', expiry_date: '2030-01-01', quantity: 30 }),
    stock({ bin_code: 'CA11A01', batch_lot: 'B1', expiry_date: '2030-02-01', quantity: 20 }),
  ]);
  const rows = buildBatchLadder(buildCard(moves), positions);
  assert.equal(rows.length, 2);
  const first = rows[0];
  assert.equal(first.expiry, '2030-01-01');
  assert.equal(first.received, 40);
  assert.equal(first.shipped, 10);
  assert.equal(first.left, 30);
  assert.equal(first.on_hand, 30);
  const second = rows[1];
  assert.equal(second.expiry, '2030-02-01');
  assert.equal(second.left, 20);
  assert.equal(second.on_hand, 20);
  assert.equal(second.bins[0], 'CA11A01');
});

test('a batch that is gone still shows its full history', () => {
  const rows = buildBatchLadder(buildCard([
    mv({ type: 'inbound', quantity: 12, batch_lot: 'OLD' }),
    mv({ type: 'picking', quantity: 12, from_bin: 'CA10A02', batch_lot: 'OLD', created_at: '2026-12-02T00:00:00Z' }),
  ]), []);
  assert.equal(rows[0].left, 0);
  assert.equal(rows[0].on_hand, 0);
  assert.deepEqual(rows[0].bins, []);
});

test('the exceptions say what is wrong: gap, expired, MIA, blocked bin, hold, no truck', () => {
  const positions = positionsOf([
    stock({ bin_code: 'CA10A02', quantity: 10, days_remaining: -3, expiry_date: '2026-12-05' }),
    stock({ bin_code: 'MIA', zone: 'MIA', rack: null, quantity: 5, batch_lot: 'M1', days_remaining: 100 }),
    stock({ bin_code: 'CA12A01', quantity: 4, bin_status: 'blocked', batch_lot: 'B2' }),
  ]);
  const card = buildCard(ordinary());
  const downs = buildOneDown(buildCard([mv({ type: 'picking', quantity: 1, shipment: 'S5' })]), [], []);
  const alerts = buildItemAlerts({
    balance: buildMassBalance(card, 19), positions, holds: [hold()], ups: [], downs,
    nearDays: 90, fmtDate: (d) => d ?? '–',
  });
  const text = alerts.map((a) => a.text).join(' | ');
  assert.match(text, /selisih/);
  assert.match(text, /expired/);
  assert.match(text, /MIA/);
  assert.match(text, /diblokir/);
  assert.match(text, /Ditahan seluruh batch/);
  assert.match(text, /tanpa nomor truk/);
  assert.equal(alerts.filter((a) => a.tone === 'bad').length, 2, 'expired + the batch hold');
});

test('an item with no movements says so instead of looking empty', () => {
  const alerts = buildItemAlerts({
    balance: buildMassBalance([], 0), positions: [], holds: [], ups: [], downs: [], nearDays: 90, fmtDate: (d) => d ?? '–',
  });
  assert.ok(alerts.some((a) => /Tidak ada mutasi/.test(a.text)));
});

const report = (): ItemReport => {
  const card = buildCard(ordinary());
  const positions = positionsOf();
  const ups = buildOneUp(card, [receipt()], expected);
  const downs = buildOneDown(card, [{ shipment_number: 'S100', sku: SKU, destination: 'Surabaya', truck: 'B 1234 CD', order_nos: ['DO-7'] }], []);
  return {
    item, printedAt: '08 Des 2026 10:00', period: '1 Des 2026 – 8 Des 2026',
    header: buildItemHeader(item, positions, card), balance: buildMassBalance(card, 29),
    card: [...card].reverse(), openingInView: 0,
    ups, downs, batches: buildBatchLadder(card, positions),
    alerts: buildItemAlerts({ balance: buildMassBalance(card, 29), positions, holds: [], ups, downs, nearDays: 90, fmtDate: (d) => d ?? '–' }),
  };
};

test('the Excel record: seven sheets that carry the same figures as the screen', () => {
  const d = report();
  const sheets = itemSheets(d);
  assert.deepEqual(Object.keys(sheets), ['Ringkasan', 'Neraca', 'Kartu stok', 'Masuk (dari)', 'Keluar (ke)', 'Batch', 'Pengecualian']);
  assert.equal(sheets.Ringkasan[0].SKU, SKU);
  assert.equal(sheets.Ringkasan[0]['Stok sekarang'], 29);
  assert.equal(sheets['Kartu stok'].length, 5);
  assert.equal(sheets['Kartu stok'][0].Saldo, 29, 'newest first, balance still all-time');
  assert.equal(sheets.Neraca.find((r) => r.Keterangan === 'Stok fisik sekarang')!.Qty, 29);
  assert.equal(sheets.Neraca.find((r) => r.Keterangan === 'Selisih')!.Qty, 0);
  assert.equal(sheets['Masuk (dari)'][0].Transporter, 'PT Tiga Jaya');
  assert.equal(sheets['Keluar (ke)'][0]['No DO'], 'DO-7');
  assert.equal(sheets['Keluar (ke)'][0]['Truk rencana'], 'B 1234 CD');
  assert.equal(sheets.Batch[0].Masuk, 40);
  assert.equal(sheets.Pengecualian.length, 0, 'a clean record has nothing to flag');
});

test('the row helpers are the only place a column is named', () => {
  const d = report();
  assert.equal(cardRows(d.card)[0].Arah, 'Masuk');
  assert.equal(cardRows(d.card)[3].Arah, 'Pindah');
  assert.equal(upRows(d.ups)[0].Qty, 40);
  assert.equal(downRows(d.downs)[0].Shipment, 'S100');
  assert.equal(batchRows(d.batches)[0].Batch, '29E26JJ');
  assert.equal(balanceRows(d).length, 9);
});

test('the file name is safe for any SKU text', () => {
  assert.equal(itemFileName(SKU), 'riwayat-barang_550044709.xlsx');
  assert.equal(itemFileName('A/B 01'), 'riwayat-barang_A_B_01.xlsx');
  assert.equal(itemFileName(''), 'riwayat-barang_tanpa-sku.xlsx');
});

console.log(`\n  ${passed} passed, ${failed} failed\n`);
if (failed) process.exit(1);
