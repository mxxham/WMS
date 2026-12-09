/**
 * Stock Opname Rak: the search box as a list of SKUs (all the differences of a SAP reconciliation pasted
 * at once) and the all-rack result it opens — per-bin rows, totals, SKUs with no stock, MIA beside the
 * stock. Pure helpers only; no database.
 */
import { strict as assert } from 'node:assert';
import { groupSkuStock, matchesSearch, type CheckRow, type StockLine } from '../lib/stockcheck';
import { MAX_SEARCH_SKUS, parseSkuList, skuTermsOf } from '../lib/sku-search';

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const line = (o: Partial<StockLine> & { bin_code: string; sku: string }): StockLine => ({
  description: 'Helix 1L', uom: 'CAR', batch_lot: 'B1', expiry_date: '2030-08-20', quantity: 48, held: 0, reserved: 0, waves: [], ...o,
});
const NAMES = new Map([['550044709', 'Helix 1L'], ['550062463', 'Advance 0.8L']]);
const row = (bin: string, l: StockLine | null): CheckRow => ({ key: l ? `${bin}|${l.sku}` : `${bin}|empty`, bin, line: l });

console.log('\nThe search box as a list');

test('a column pasted from Excel: one SKU per line', () => {
  assert.deepEqual(parseSkuList('550044709\n550062463\n550024919\n'), ['550044709', '550062463', '550024919']);
});

test('commas, semicolons, tabs and spaces all separate', () => {
  assert.deepEqual(parseSkuList('550044709, 550062463;550024919\t550024921  550024929'), ['550044709', '550062463', '550024919', '550024921', '550024929']);
});

test('trimmed, upper-cased, quotes dropped, duplicates kept once', () => {
  assert.deepEqual(parseSkuList('  "550044709" ,550044709, 550062463 '), ['550044709', '550062463']);
});

test('empty and punctuation-only input is no term at all', () => {
  assert.deepEqual(parseSkuList(''), []);
  assert.deepEqual(parseSkuList(' , ; \n\t '), []);
});

test(`at most ${MAX_SEARCH_SKUS} SKUs, in the order typed`, () => {
  const many = Array.from({ length: MAX_SEARCH_SKUS + 25 }, (_, i) => String(550000000 + i)).join('\n');
  const out = parseSkuList(many);
  assert.equal(out.length, MAX_SEARCH_SKUS);
  assert.equal(out[0], '550000000');
  assert.equal(out[MAX_SEARCH_SKUS - 1], String(550000000 + MAX_SEARCH_SKUS - 1));
});

test('a bin code or a word is not a SKU: it stays with the rack filter', () => {
  assert.deepEqual(skuTermsOf(['CB07A02', 'HELIX', '550044709'], (s) => NAMES.has(s)), ['550044709']);
});

test('a 9-digit SKU SAP has and WMS does not is still searched (the only-in-SAP line)', () => {
  assert.deepEqual(skuTermsOf(['999999999'], (s) => NAMES.has(s)), ['999999999']);
});

test('a short number is not a SKU', () => {
  assert.deepEqual(skuTermsOf(['07', '12', '550044709'], () => false), ['550044709']);
});

test('searching several SKUs does not look like one bin or one word', () => {
  const terms = parseSkuList('550044709\n550062463');
  assert.equal(skuTermsOf(terms, (s) => NAMES.has(s)).length, 2);
});

console.log('\nThe rack rows the box shows');

test('no term shows every row', () => {
  assert.equal(matchesSearch(row('CB07A02', null), []), true);
});

test('a single SKU finds its row in the rack', () => {
  const r = row('CB07A02', line({ bin_code: 'CB07A02', sku: '550044709' }));
  assert.equal(matchesSearch(r, ['550044709']), true);
  assert.equal(matchesSearch(r, ['550062463']), false);
});

test('several SKUs light up the rows of any of them', () => {
  const a = row('CB07A02', line({ bin_code: 'CB07A02', sku: '550044709' }));
  const b = row('CB07A03', line({ bin_code: 'CB07A03', sku: '550062463' }));
  const terms = parseSkuList('550024919, 550062463');
  assert.equal(matchesSearch(a, terms), false);
  assert.equal(matchesSearch(b, terms), true);
});

test('a bin code, a batch and a description still search as before', () => {
  const r = row('CB07A02', line({ bin_code: 'CB07A02', sku: '550044709', batch_lot: '02I26JJ', description: 'Helix 1L' }));
  assert.equal(matchesSearch(r, ['CB07']), true);
  assert.equal(matchesSearch(r, ['02I26']), true);
  assert.equal(matchesSearch(r, ['HELIX']), true);
  assert.equal(matchesSearch(r, ['ADVANCE']), false);
});

console.log('\nEvery rack, one search');

test('one block per SKU, in the order searched', () => {
  const lines = [
    line({ bin_code: 'CC02A01', sku: '550062463', quantity: 10 }),
    line({ bin_code: 'CB07A02', sku: '550044709', quantity: 48 }),
  ];
  const out = groupSkuStock(['550044709', '550062463'], lines, NAMES);
  assert.deepEqual(out.map((s) => s.sku), ['550044709', '550062463']);
  assert.equal(out[0].lines.length, 1);
  assert.equal(out[0].lines[0].bin, 'CB07A02');
  assert.equal(out[0].description, 'Helix 1L');
  assert.equal(out[1].total, 10);
});

test('a SKU in several bins: every bin, bins in rack order (CB02 before CB10)', () => {
  const lines = [
    line({ bin_code: 'CB10A01', sku: '550044709', quantity: 7 }),
    line({ bin_code: 'CB02A01', sku: '550044709', quantity: 20 }),
    line({ bin_code: 'CB02A01', sku: '550044709', batch_lot: 'B0', expiry_date: '2029-01-01', quantity: 3 }),
  ];
  const [s] = groupSkuStock(['550044709'], lines, NAMES);
  assert.deepEqual(s.lines.map((l) => `${l.bin}/${l.batch_lot}`), ['CB02A01/B0', 'CB02A01/B1', 'CB10A01/B1']);
  assert.equal(s.total, 30);
});

test('a SKU with nothing is kept, with no lines: the only-in-SAP line still shows', () => {
  const [s] = groupSkuStock(['999999999'], [], new Map());
  assert.deepEqual(s.lines, []);
  assert.equal(s.total, 0);
  assert.equal(s.known, false);
  assert.equal(s.description, null);
});

test('MIA is counted beside the stock, never in it', () => {
  const [s] = groupSkuStock(['550044709'], [line({ bin_code: 'CB07A02', sku: '550044709', quantity: 48 })], NAMES, { '550044709': 24 });
  assert.equal(s.total, 48);
  assert.equal(s.mia, 24);
});

test('reserved and held are totalled over the bins (what the rack page shows beside each line)', () => {
  const lines = [
    line({ bin_code: 'CB07A02', sku: '550044709', quantity: 20, reserved: 12, held: 4 }),
    line({ bin_code: 'CB07A03', sku: '550044709', quantity: 10, reserved: 5, held: 0 }),
  ];
  const [s] = groupSkuStock(['550044709'], lines, NAMES);
  assert.equal(s.total, 30);
  assert.equal(s.reserved, 17);
  assert.equal(s.held, 4);
});

test('stock that is not on a rack is still listed (staging, quarantine)', () => {
  const lines = [
    line({ bin_code: 'STAGING', sku: '550044709', quantity: 12 }),
    line({ bin_code: 'QUARANTINE', sku: '550044709', quantity: 3 }),
  ];
  const [s] = groupSkuStock(['550044709'], lines, NAMES);
  assert.deepEqual(s.lines.map((l) => l.bin), ['QUARANTINE', 'STAGING']);
  assert.equal(s.total, 15);
});

test('a zero-quantity row is not stock', () => {
  const [s] = groupSkuStock(['550044709'], [line({ bin_code: 'CB07A02', sku: '550044709', quantity: 0 })], NAMES);
  assert.deepEqual(s.lines, []);
  assert.equal(s.total, 0);
});

test('an SKU with stock is described from its line even when the master list passed in is empty', () => {
  const [s] = groupSkuStock(['550044709'], [line({ bin_code: 'CB07A02', sku: '550044709', description: 'Helix 1L' })], new Map());
  assert.equal(s.known, true);
  assert.equal(s.description, 'Helix 1L');
});

console.log(`\n  ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
