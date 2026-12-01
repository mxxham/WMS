/**
 * The "summary near expired" sheet of the Shell workbook (Warehouse Management
 * System, one sheet per day): one line per item + description + batch + expiry +
 * GR date, with the two aging columns taken straight from the workbook's own
 * DATEDIF formulas and the stock as the Total. The same shape is used by
 * Inventory → FEFO ("Excel untuk Shell") and by Lacak batch → Daftar batch per
 * SKU, so both read like the file the principal already receives.
 *
 * Pure functions, no I/O. The aging text is English ("3 Year, 5 Month, 27
 * Days"), not the Indonesian text the rest of the app uses: it copies the
 * workbook, not the screen.
 */

export const SUMMARY_HEADERS = [
  "item", "Description", "Batch", "Expired Date", "GR date", "Aging Expired", "Aging day", "Total",
] as const;

export type SummaryRow = {
  item: string;
  Description: string;
  Batch: string;
  "Expired Date": string;
  "GR date": string;
  "Aging Expired": string;
  "Aging day": string;
  Total: number;
};

/** One stock line as the summary sees it (a bin row of inventory_detail). */
export type SummaryLine = {
  sku: string;
  description: string | null;
  batch: string | null;
  expiry: string | null;
  /** received_date: the GR date the workbook groups by */
  received: string | null;
  qty: number;
};

const day = (iso: string) => iso.slice(0, 10);
const parts = (iso: string) => {
  const [y, m, d] = day(iso).split("-").map(Number);
  return { y, m, d };
};
const cmpDate = (a: string, b: string) => day(a).localeCompare(day(b));

/** Days in a 1-based month. daysInMonth(2030, 4) = 30. */
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** The same day-of-month n months later, clamped to that month's length (31 Jan + 1 = 28/29 Feb). */
function addMonths(a: { y: number; m: number; d: number }, n: number) {
  const idx = a.y * 12 + (a.m - 1) + n;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return { y, m, d: Math.min(a.d, daysInMonth(y, m)) };
}

/**
 * DATEDIF(from, to) as Excel computes it: complete years, the months inside the
 * last year ("ym") and the days inside the last month ("md"). The workbook's
 * two aging columns are these three numbers, so the text matches cell for cell.
 * Called with `from <= to`; agingExpired swaps the dates for stock already past
 * its expiry.
 */
export function datedif(from: string, to: string): { y: number; m: number; d: number } {
  const a = parts(from);
  const b = parts(to);
  let months = (b.y - a.y) * 12 + (b.m - a.m);
  if (b.d < a.d) months -= 1; // the last month is not complete yet
  const y = Math.floor(months / 12);
  const m = months % 12;
  const base = addMonths(a, months);
  const d = Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(base.y, base.m - 1, base.d)) / 86_400_000);
  return { y, m, d };
}

/**
 * "3 Year, 5 Month, 27 Days" — the workbook's Aging Expired, which counts from
 * today to the expiry date. Stock already past its date keeps the same text
 * followed by " lewat" (the formula itself would end in #NUM!).
 */
export function agingExpired(today: string, expiry: string | null): string {
  if (!expiry) return "";
  const expired = cmpDate(expiry, today) < 0;
  const { y, m, d } = expired ? datedif(expiry, today) : datedif(today, expiry);
  const text = `${y} Year, ${m} Month, ${d} Days`;
  return expired ? `${text} lewat` : text;
}

/**
 * "0 Month,  4 Days" — the workbook's Aging day, months + days since the GR
 * date ("ym" wraps after a year, exactly like the formula). The comma is
 * followed by two spaces: the sheet is copied as it is, spacing included.
 */
export function agingDay(gr: string | null, today: string): string {
  if (!gr) return "";
  // a GR date after today (bad data) has no age yet; the formula would be #NUM!
  const { m, d } = cmpDate(gr, today) > 0 ? { m: 0, d: 0 } : datedif(gr, today);
  return `${m} Month,  ${d} Days`;
}

/**
 * Group by item + description + batch + expiry + GR date (the pivot's row
 * fields) and sum the stock. Sorted item → expiry → batch → GR date, the order
 * a person reads a per-principal reply in; the pivot itself keeps cache order.
 */
export function buildSummaryRows(lines: SummaryLine[], today: string): SummaryRow[] {
  const m = new Map<string, SummaryLine & { qty: number; expiry: string | null; received: string | null }>();
  for (const l of lines) {
    const qty = Number(l.qty);
    if (!(qty > 0)) continue;
    const expiry = l.expiry ? day(l.expiry) : null;
    const received = l.received ? day(l.received) : null;
    const k = `${l.sku}|${l.description ?? ""}|${l.batch ?? ""}|${expiry ?? ""}|${received ?? ""}`;
    const g = m.get(k);
    if (g) g.qty += qty;
    else m.set(k, { ...l, qty, expiry, received });
  }
  return [...m.values()]
    .sort((a, b) =>
      a.sku.localeCompare(b.sku)
      || (a.expiry ?? "9999").localeCompare(b.expiry ?? "9999")
      || (a.batch ?? "").localeCompare(b.batch ?? "")
      || (a.received ?? "").localeCompare(b.received ?? ""))
    .map((g) => ({
      item: g.sku,
      Description: g.description ?? "",
      Batch: g.batch ?? "",
      "Expired Date": g.expiry ?? "",
      "GR date": g.received ?? "",
      "Aging Expired": agingExpired(today, g.expiry),
      "Aging day": agingDay(g.received, today),
      Total: g.qty,
    }));
}

export const summaryTotal = (rows: SummaryRow[]) => rows.reduce((s, r) => s + Number(r.Total), 0);
