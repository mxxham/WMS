/**
 * Riwayat barang: one item's whole transaction record, derived in one place.
 *
 * Pure functions, no I/O: the page reads, this derives, so the screen, the
 * Excel download and the print view can never disagree. `lib/trace.ts` is the
 * same idea for one batch.
 *
 * The shape follows what auditors, principals and recall drills ask for:
 *  - GS1 Global Traceability Standard (GTS2): every row is a critical tracking
 *    event carrying Who, What, Where, When, Why, plus Links to the paperwork.
 *  - SAP's material document (MKPF header / MSEG line, seen through MB51): a
 *    signed quantity, a running balance and a document reference per row.
 *  - "One step back, one step forward": who supplied it, who received it.
 *  - A mass balance: received = shipped + on hand ± adjustments, with a gap
 *    reported as a number, never smoothed over.
 *
 * Stock identity stays bin + SKU + batch + expiry, as everywhere else: two
 * expiry dates of one batch are two rows here too.
 */
import { MANUAL_SHIPMENT, jakartaDay, jakartaDateTime, moveDelta, type Position, type SheetRow } from "@/lib/trace";
import { MOVEMENT_LABEL } from "@/lib/movement-view";

// ---- What the page reads --------------------------------------------------

/** `items`: the master data the report is headed with. */
export type ItemMaster = {
  sku: string;
  description: string;
  uom: string | null;
  upp: number | null;
  volume_l: number | null;
  abc_class: string | null;
  shelf_life_months: number | null;
};

/** One `movements` row: a critical tracking event, with the links it can reach. */
export type ItemMove = {
  id: string;
  type: string;
  quantity: number;
  batch_lot: string;
  expiry_date: string | null;
  created_at: string;
  note: string | null;
  reason_code: string | null;
  by_name: string | null;
  approved_by_name: string | null;
  user: string | null;
  from_bin: string | null;
  to_bin: string | null;
  /** pick only: the shipment the cartons went to */
  shipment: string | null;
  wave_no: string | null;
  wave_date: string | null;
  truck: string | null;
  destination: string | null;
  /**
   * Polymorphic: the receipt id for an `inbound` row, the original movement for
   * a koreksi picklist, the rebagging job for a REPACK. Read it only after
   * checking `type` (`buildOneUp` does).
   */
  ref_id: string | null;
};

/** `receipts`: the inbound document, one step back. */
export type ItemReceipt = {
  id: string;
  doc_no: string;
  plan_date: string | null;
  source: string | null;
  shipment_no: string | null;
  sales_order: string | null;
  container_no: string | null;
  seal_no: string | null;
  transporter: string | null;
  slot_time: string | null;
  status: string | null;
  posted_at: string | null;
  posted_by_name: string | null;
  checked_by_name: string | null;
};

/** `receipt_expected`: what the plan said this item would bring, per receipt. */
export type ItemExpected = { receipt_id: string; quantity: number };

/** `outbound`: demand per shipment + SKU, with destination and planned truck. */
export type ItemOutbound = {
  shipment_number: string;
  sku: string;
  destination: string | null;
  truck: string | null;
  order_nos: string[] | null;
};

/** `shipment_loads`: the truck that actually took it. */
export type ItemLoad = {
  shipment_number: string;
  truck: string | null;
  loaded_by_name: string | null;
  loaded_at: string | null;
};

/** `stock_hold_detail`: a hold is part of the record, so it is one of the exceptions. */
export type ItemHold = {
  id: string;
  scope: "LINE" | "BATCH";
  bin_code: string | null;
  sku: string;
  batch_lot: string;
  expiry_date: string | null;
  quantity: number | null;
  covered_qty: number | null;
  reason_code: string;
  note: string;
  status: "ACTIVE" | "RELEASED";
  created_by_name: string;
  created_at: string;
  released_by_name: string | null;
  released_at: string | null;
};

// ---- What the page shows --------------------------------------------------

/** How a movement counts in the record. `move` leaves the warehouse total alone. */
export type MoveKind = "opening" | "in" | "out" | "adjust" | "move";

/**
 * The category a row belongs to. Only one definition, so the balance, the
 * batch ladder and the Excel sheet always agree.
 *
 * `putaway` out of staging is a move inside the warehouse (delta 0); a putaway
 * with no source bin is stock appearing (an import, a manual receipt).
 */
export function moveKind(m: Pick<ItemMove, "type" | "note">): MoveKind {
  if (m.type === "adjustment") return (m.note ?? "").startsWith("OPENING BALANCE") ? "opening" : "adjust";
  if (m.type === "inbound") return "in";
  if (m.type === "picking") return "out";
  if (m.type === "putaway") return "move"; // refined by buildCard through moveDelta
  return "move";
}

export type CardRow = ItemMove & {
  /** signed effect on the item's stock in the warehouse; 0 for a move between bins */
  delta: number;
  /** the item's stock after this movement, by the movements alone */
  balance: number;
  kind: MoveKind;
  label: string;
};

/**
 * The stock card: movements oldest first, each with its stock effect and the
 * running balance. The balance is all-time, so a date filter later only hides
 * rows — it never changes a figure.
 */
export function buildCard(moves: ItemMove[]): CardRow[] {
  let balance = 0;
  return [...moves]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    .map((m) => {
      const delta = moveDelta({ type: m.type, quantity: Number(m.quantity), from_bin: m.from_bin });
      balance += delta;
      const kind: MoveKind = m.type === "putaway" ? (delta > 0 ? "in" : "move") : moveKind(m);
      return { ...m, quantity: Number(m.quantity), delta, balance, kind, label: MOVEMENT_LABEL[m.type] ?? m.type };
    });
}

export type CardFilter = { from?: string; to?: string; type?: string; batch?: string; bin?: string; stock?: boolean; q?: string };

/** The card as shown: a Jakarta-day window plus the optional filters. */
export function filterCard(card: CardRow[], f: CardFilter = {}): CardRow[] {
  const q = f.q?.trim().toLowerCase();
  const batch = f.batch?.trim().toUpperCase();
  const bin = f.bin?.trim().toUpperCase();
  return card.filter((r) => {
    const day = jakartaDay(r.created_at);
    if (f.from && day < f.from) return false;
    if (f.to && day > f.to) return false;
    if (f.type && r.type !== f.type) return false;
    if (batch && r.batch_lot.toUpperCase() !== batch) return false;
    if (bin && (r.from_bin ?? "").toUpperCase() !== bin && (r.to_bin ?? "").toUpperCase() !== bin) return false;
    if (f.stock && r.delta === 0) return false;
    if (q) {
      const hay = `${r.batch_lot} ${r.note ?? ""} ${r.by_name ?? ""} ${r.shipment ?? ""} ${r.wave_no ?? ""} ${r.from_bin ?? ""} ${r.to_bin ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** The balance carried into a window: what the rows before `from` added up to. */
export function openingBefore(card: CardRow[], from: string | undefined): number {
  if (!from) return 0;
  let sum = 0;
  for (const r of card) if (jakartaDay(r.created_at) < from) sum += r.delta;
  return sum;
}

/** The mass balance: what came in, what went out, and what does not add up. */
export type MassBalance = {
  opening: number;
  received: number;
  shipped: number;
  adjusted: number;
  ledger: number;
  onHand: number;
  gap: number;
  moves: number;
  first: string | null;
  last: string | null;
};

/**
 * Received = shipped + on hand ± adjustments is the equation an auditor checks
 * first. `gap` is on hand minus what the movements alone explain: a real number
 * with a reason, not an error to hide.
 */
export function buildMassBalance(card: CardRow[], onHand: number): MassBalance {
  let opening = 0, received = 0, shipped = 0, adjusted = 0;
  for (const r of card) {
    if (r.kind === "opening") opening += r.delta;
    else if (r.kind === "in") received += r.delta;
    else if (r.kind === "out") shipped += -r.delta;
    else if (r.kind === "adjust") adjusted += r.delta;
  }
  const ledger = opening + received - shipped + adjusted;
  return {
    opening, received, shipped, adjusted, ledger,
    onHand, gap: onHand - ledger, moves: card.length,
    first: card[0]?.created_at ?? null, last: card[card.length - 1]?.created_at ?? null,
  };
}

/** The heading of the record: identity, position now and the shape of the history. */
export type ItemHeader = {
  onHand: number;
  reserved: number;
  held: number;
  available: number;
  bins: number;
  batches: number;
  earliest: string | null;
  pallets: number | null;
  litres: number | null;
  firstSeen: string | null;
  lastMove: string | null;
};

export function buildItemHeader(item: ItemMaster, positions: Position[], card: CardRow[]): ItemHeader {
  let onHand = 0, reserved = 0, held = 0, available = 0;
  const bins = new Set<string>(), batches = new Set<string>();
  let earliest: string | null = null;
  for (const p of positions) {
    onHand += p.quantity; reserved += p.reserved; held += p.held; available += p.available;
    bins.add(p.bin_code);
    if (p.batch_lot) batches.add(p.batch_lot);
    if (p.expiry_date && (!earliest || p.expiry_date < earliest)) earliest = p.expiry_date;
  }
  const upp = Number(item.upp ?? 0);
  const volume = Number(item.volume_l ?? 0);
  return {
    onHand, reserved, held, available,
    bins: bins.size, batches: batches.size, earliest,
    pallets: upp > 0 ? onHand / upp : null,
    litres: volume > 0 ? onHand * volume : null,
    firstSeen: card[0]?.created_at ?? null,
    lastMove: card[card.length - 1]?.created_at ?? null,
  };
}

// ---- One step back --------------------------------------------------------

export type UpRow = {
  /** the receipt id, or `manual|<day>` when the stock came in without a document */
  key: string;
  doc_no: string | null;
  /** the Jakarta day it landed */
  date: string;
  shipment_no: string | null;
  transporter: string | null;
  container_no: string | null;
  seal_no: string | null;
  slot_time: string | null;
  qty: number;
  /** what the inbound plan expected for this item, when there was a plan */
  planned: number | null;
  batches: string[];
  bins: string[];
  checked_by_name: string | null;
  posted_by_name: string | null;
  last: string;
};

/**
 * Who supplied it: inbound rows grouped per receipt. `movements.ref_id` is
 * polymorphic, so only `type = 'inbound'` rows are read as a receipt id.
 * A receipt with no plan (manual) is still one step back — it just has no
 * transporter to name.
 */
export function buildOneUp(card: CardRow[], receipts: ItemReceipt[], expected: ItemExpected[] = []): UpRow[] {
  const byId = new Map(receipts.map((r) => [r.id, r]));
  const planned = new Map(expected.map((e) => [e.receipt_id, Number(e.quantity)]));
  const m = new Map<string, UpRow & { batchSet: Set<string>; binSet: Set<string> }>();
  for (const r of card) {
    if (r.type !== "inbound") continue;
    const receipt = r.ref_id ? byId.get(r.ref_id) : undefined;
    const key = receipt ? receipt.id : `manual|${jakartaDay(r.created_at)}`;
    let e = m.get(key);
    if (!e) {
      e = {
        key, doc_no: receipt?.doc_no ?? null, date: jakartaDay(receipt?.plan_date ?? r.created_at),
        shipment_no: receipt?.shipment_no ?? null, transporter: receipt?.transporter ?? null,
        container_no: receipt?.container_no ?? null, seal_no: receipt?.seal_no ?? null, slot_time: receipt?.slot_time ?? null,
        qty: 0, planned: receipt ? planned.get(receipt.id) ?? null : null,
        batches: [], bins: [], checked_by_name: receipt?.checked_by_name ?? null,
        posted_by_name: receipt?.posted_by_name ?? null, last: r.created_at,
        batchSet: new Set(), binSet: new Set(),
      };
      m.set(key, e);
    }
    e.qty += Number(r.quantity);
    if (r.batch_lot) e.batchSet.add(r.batch_lot);
    if (r.to_bin) e.binSet.add(r.to_bin);
    if (r.created_at > e.last) e.last = r.created_at;
  }
  return [...m.values()]
    .map(({ batchSet, binSet, ...r }) => ({ ...r, batches: [...batchSet].sort(), bins: [...binSet].sort() }))
    .sort((a, b) => b.last.localeCompare(a.last) || a.key.localeCompare(b.key));
}

// ---- One step forward -----------------------------------------------------

export type DownRow = {
  shipment: string;
  /** the wave's planned date, else the day the cartons were picked */
  date: string;
  wave: string;
  destination: string;
  /** what the allocation said, and what the loader actually wrote down */
  truck_plan: string | null;
  truck_load: string | null;
  loaded_by: string | null;
  loaded_at: string | null;
  orders: string[];
  qty: number;
  batches: string[];
  bins: string[];
  last: string;
};

const normTruck = (t: string | null | undefined) => (t ?? "").trim().toUpperCase().replace(/\s+/g, " ");

/** The two truck fields disagree: the paperwork and the floor do not match. */
export function truckMismatch(a: string | null, b: string | null): boolean {
  if (!a?.trim() || !b?.trim()) return false;
  return normTruck(a) !== normTruck(b);
}

/**
 * Who received it: pick rows grouped per shipment, with the DO numbers, the
 * destination, the planned truck and the truck the loader recorded. This list
 * is the call list when a batch has to come back.
 */
export function buildOneDown(card: CardRow[], outbound: ItemOutbound[], loads: ItemLoad[]): DownRow[] {
  // One item per report, so the demand row is keyed by shipment alone (the page filters it by SKU).
  const outBy = new Map(outbound.map((o) => [o.shipment_number, o]));
  const loadBy = new Map<string, ItemLoad>();
  for (const l of [...loads].sort((a, b) => (a.loaded_at ?? "").localeCompare(b.loaded_at ?? ""))) loadBy.set(l.shipment_number, l);
  const m = new Map<string, DownRow & { batchSet: Set<string>; binSet: Set<string> }>();
  for (const r of card) {
    if (r.type !== "picking") continue;
    const shipment = r.shipment ?? MANUAL_SHIPMENT;
    let e = m.get(shipment);
    if (!e) {
      const o = outBy.get(shipment);
      const load = loadBy.get(shipment);
      e = {
        shipment, date: r.wave_date ?? jakartaDay(r.created_at), wave: r.wave_no ?? "",
        destination: o?.destination ?? r.destination ?? "",
        truck_plan: o?.truck ?? r.truck ?? null, truck_load: load?.truck ?? null,
        loaded_by: load?.loaded_by_name ?? null, loaded_at: load?.loaded_at ?? null,
        orders: o?.order_nos ?? [], qty: 0, batches: [], bins: [], last: r.created_at,
        batchSet: new Set(), binSet: new Set(),
      };
      m.set(shipment, e);
    }
    e.qty += Number(r.quantity);
    if (r.batch_lot) e.batchSet.add(r.batch_lot);
    if (r.from_bin) e.binSet.add(r.from_bin);
    if (r.created_at > e.last) e.last = r.created_at;
  }
  return [...m.values()]
    .map(({ batchSet, binSet, ...r }) => ({ ...r, batches: [...batchSet].sort(), bins: [...binSet].sort() }))
    .sort((a, b) => b.last.localeCompare(a.last) || a.shipment.localeCompare(b.shipment));
}

// ---- The batch ladder -----------------------------------------------------

export type BatchLadderRow = {
  batch: string;
  expiry: string | null;
  received: number;
  shipped: number;
  adjusted: number;
  /** received − shipped + adjusted, by the movements alone */
  left: number;
  /** what is on the shelf now, by inventory */
  on_hand: number;
  bins: string[];
  days: number | null;
  first: string | null;
  last: string | null;
};

/**
 * Per batch + expiry: what came in, what went out and what is left. One batch
 * with two expiry dates stays two rows — that is two stock identities, and
 * FEFO works inside one of them.
 */
export function buildBatchLadder(card: CardRow[], positions: Position[]): BatchLadderRow[] {
  const m = new Map<string, BatchLadderRow & { binSet: Set<string> }>();
  const key = (batch: string, expiry: string | null) => `${batch}|${expiry ?? ""}`;
  const get = (batch: string, expiry: string | null) => {
    const k = key(batch, expiry);
    let e = m.get(k);
    if (!e) {
      e = { batch, expiry, received: 0, shipped: 0, adjusted: 0, left: 0, on_hand: 0, bins: [], days: null, first: null, last: null, binSet: new Set() };
      m.set(k, e);
    }
    return e;
  };
  for (const r of card) {
    const e = get(r.batch_lot, r.expiry_date);
    if (r.kind === "in") e.received += r.delta;
    else if (r.kind === "out") e.shipped += -r.delta;
    else if (r.kind === "adjust") e.adjusted += r.delta;
    if (!e.first || r.created_at < e.first) e.first = r.created_at;
    if (!e.last || r.created_at > e.last) e.last = r.created_at;
  }
  for (const p of positions) {
    const e = get(p.batch_lot, p.expiry_date);
    e.on_hand += p.quantity;
    if (p.bin_code) e.binSet.add(p.bin_code);
    if (p.days_remaining !== null && (e.days === null || p.days_remaining < e.days)) e.days = p.days_remaining;
  }
  return [...m.values()]
    .map(({ binSet, ...r }) => ({ ...r, left: r.received - r.shipped + r.adjusted, bins: [...binSet].sort() }))
    .sort((a, b) => (a.expiry ?? "9999").localeCompare(b.expiry ?? "9999") || a.batch.localeCompare(b.batch));
}

// ---- What needs attention -------------------------------------------------

export type ItemAlert = { tone: "bad" | "warn" | "info"; text: string };

/**
 * Everything that makes the record incomplete or the stock doubtful, said out
 * loud: a ledger gap, expired or undated stock, MIA, blocked bins, active
 * holds, picks with no shipment, deliveries with no truck.
 */
export function buildItemAlerts(a: {
  balance: MassBalance;
  positions: Position[];
  holds: ItemHold[];
  ups: UpRow[];
  downs: DownRow[];
  nearDays: number;
  fmtDate: (d: string | null) => string;
}): ItemAlert[] {
  const { balance, positions, holds, ups, downs, nearDays, fmtDate } = a;
  const out: ItemAlert[] = [];
  const n = (v: number) => v.toLocaleString("id-ID");
  const qty = (rows: Position[]) => rows.reduce((s, p) => s + p.quantity, 0);

  if (balance.gap !== 0) {
    out.push({
      tone: "info",
      text: `Stok sekarang ${n(balance.onHand)}, menurut riwayat mutasi ${n(balance.ledger)} (selisih ${balance.gap > 0 ? "+" : ""}${n(balance.gap)}). Sebagian riwayat tercatat dengan SKU lain, atau stok masuk lewat impor sebelum riwayat ini ada.`,
    });
  }

  const expired = positions.filter((p) => p.days_remaining !== null && p.days_remaining < 0);
  if (expired.length) out.push({ tone: "bad", text: `${n(qty(expired))} unit sudah expired, masih tercatat di ${n(new Set(expired.map((p) => p.bin_code)).size)} bin.` });

  const near = positions.filter((p) => p.days_remaining !== null && p.days_remaining >= 0 && p.days_remaining <= nearDays);
  if (near.length) out.push({ tone: "warn", text: `${n(qty(near))} unit expired dalam ${nearDays} hari (${n(new Set(near.map((p) => p.bin_code)).size)} bin).` });

  const noDate = positions.filter((p) => !p.expiry_date);
  if (noDate.length) out.push({ tone: "warn", text: `${n(qty(noDate))} unit tanpa tanggal expired: FEFO tidak bisa mengurutkannya.` });

  const mia = positions.filter((p) => p.loc === "mia");
  if (mia.length) out.push({ tone: "warn", text: `${n(qty(mia))} unit ada di MIA (barang belum ketemu, bukan stok rak).` });

  const quarantine = positions.filter((p) => p.loc === "quarantine");
  if (quarantine.length) out.push({ tone: "warn", text: `${n(qty(quarantine))} unit ada di karantina.` });

  const blocked = positions.filter((p) => p.bin_status === "blocked");
  if (blocked.length) out.push({ tone: "warn", text: `${n(qty(blocked))} unit ada di ${n(new Set(blocked.map((p) => p.bin_code)).size)} bin yang diblokir: tidak akan dipick.` });

  const activeHolds = holds.filter((h) => h.status === "ACTIVE");
  for (const h of activeHolds) {
    const q = h.scope === "BATCH" ? Number(h.covered_qty ?? 0) : Number(h.quantity ?? 0);
    out.push({
      tone: "bad",
      text: `Ditahan ${h.scope === "BATCH" ? "seluruh batch" : `di ${h.bin_code ?? "satu baris"}`} sejak ${fmtDate(h.created_at.slice(0, 10))} oleh ${h.created_by_name} (${h.reason_code}): ${h.note}${q ? ` — ${n(q)} unit.` : ""}`,
    });
  }

  const unplanned = ups.filter((u) => !u.doc_no);
  if (unplanned.length) out.push({ tone: "info", text: `${n(unplanned.length)} penerimaan tanpa dokumen rencana: transporter tidak tercatat.` });

  const noTruck = downs.filter((d) => d.shipment !== MANUAL_SHIPMENT && !d.truck_plan?.trim() && !d.truck_load?.trim());
  if (noTruck.length) out.push({ tone: "warn", text: `${n(noTruck.length)} pengiriman tanpa nomor truk (rencana maupun muat).` });

  const mismatch = downs.filter((d) => truckMismatch(d.truck_plan, d.truck_load));
  for (const d of mismatch) out.push({ tone: "warn", text: `Shipment ${d.shipment}: truk rencana "${d.truck_plan}" tetapi dimuat dengan "${d.truck_load}".` });

  const manualPicks = downs.filter((d) => d.shipment === MANUAL_SHIPMENT).length;
  if (manualPicks) out.push({ tone: "info", text: `${n(manualPicks)} pick tanpa shipment (pick manual): tidak ada DO yang bisa ditunjuk.` });

  if (balance.moves === 0) out.push({ tone: "warn", text: "Tidak ada mutasi tercatat untuk SKU ini." });

  return out;
}

// ---- Excel ----------------------------------------------------------------

export type ItemReport = {
  item: ItemMaster;
  printedAt: string;
  /** a plain sentence for the printed record: which rows the card shows */
  period: string;
  header: ItemHeader;
  balance: MassBalance;
  /** the stock card, newest first, exactly the rows on screen */
  card: CardRow[];
  /** the balance carried into the shown window */
  openingInView: number;
  ups: UpRow[];
  downs: DownRow[];
  batches: BatchLadderRow[];
  alerts: ItemAlert[];
};

const r1 = (v: number | null) => (v === null ? "" : Math.round(v * 10) / 10);
const dirLabel = (d: number) => (d > 0 ? "Masuk" : d < 0 ? "Keluar" : "Pindah");

export function summaryRows(d: ItemReport): SheetRow[] {
  const { item, header, balance } = d;
  return [{
    SKU: item.sku, Deskripsi: item.description, UOM: item.uom ?? "", UPP: r1(item.upp), "Volume per unit (L)": r1(item.volume_l),
    "Kelas ABC": item.abc_class ?? "", "Umur simpan (bulan)": item.shelf_life_months ?? "",
    "Stok sekarang": header.onHand, "Palet (setara)": r1(header.pallets), "Volume (L)": r1(header.litres),
    Dipesan: header.reserved, Ditahan: header.held, Tersedia: header.available, "Jumlah bin": header.bins, "Jumlah batch": header.batches,
    "Expired terdekat": header.earliest ?? "", "Mutasi pertama": d.balance.first ? jakartaDateTime(d.balance.first) : "",
    "Mutasi terakhir": d.balance.last ? jakartaDateTime(d.balance.last) : "", Periode: d.period, Dicetak: d.printedAt,
  }];
}

export function balanceRows(d: ItemReport): SheetRow[] {
  const b = d.balance;
  return [
    { Keterangan: "Saldo awal (impor/opening)", Qty: b.opening },
    { Keterangan: "Diterima", Qty: b.received },
    { Keterangan: "Dikirim", Qty: b.shipped },
    { Keterangan: "Penyesuaian", Qty: b.adjusted },
    { Keterangan: "Saldo menurut riwayat", Qty: b.ledger },
    { Keterangan: "Stok fisik sekarang", Qty: b.onHand },
    { Keterangan: "Selisih", Qty: b.gap },
    { Keterangan: "Jumlah mutasi", Qty: b.moves },
    { Keterangan: "Periode kartu stok", Qty: d.period },
  ];
}

export function cardRows(card: CardRow[]): SheetRow[] {
  return card.map((r) => ({
    Waktu: jakartaDateTime(r.created_at), "Tgl bisnis": r.wave_date ?? jakartaDay(r.created_at),
    Jenis: r.label, Arah: dirLabel(r.delta), Qty: r.quantity, "Efek stok": r.delta, Saldo: r.balance,
    Dari: r.from_bin ?? "", Ke: r.to_bin ?? "", Batch: r.batch_lot, Expired: r.expiry_date ?? "",
    Shipment: r.shipment ?? "", Wave: r.wave_no ? `NO ${r.wave_no}` : "",
    Truk: r.truck ?? "", Tujuan: r.destination ?? "", "Kode alasan": r.reason_code ?? "",
    Petugas: r.by_name ?? "", Penyetuju: r.approved_by_name ?? "", Akun: r.user ?? "sistem",
    Catatan: r.note ?? "", Dokumen: r.ref_id ?? "",
  }));
}

export function upRows(ups: UpRow[]): SheetRow[] {
  return ups.map((u) => ({
    Tanggal: u.date, Dokumen: u.doc_no ?? "(tanpa dokumen)", Shipment: u.shipment_no ?? "",
    Transporter: u.transporter ?? "", Container: u.container_no ?? "", Seal: u.seal_no ?? "", Slot: u.slot_time ?? "",
    Qty: u.qty, "Rencana (dokumen)": u.planned ?? "", "Selisih": u.planned === null ? "" : u.qty - u.planned,
    Batch: u.batches.join(", "), Bin: u.bins.join(", "), Diperiksa: u.checked_by_name ?? "", Diposting: u.posted_by_name ?? "",
  }));
}

export function downRows(downs: DownRow[]): SheetRow[] {
  return downs.map((x) => ({
    Tanggal: x.date, Shipment: x.shipment, "No DO": x.orders.join(", "), Wave: x.wave ? `NO ${x.wave}` : "",
    Tujuan: x.destination, "Truk rencana": x.truck_plan ?? "", "Truk muat": x.truck_load ?? "",
    "Beda truk": truckMismatch(x.truck_plan, x.truck_load) ? "ya" : "",
    "Dimuat oleh": x.loaded_by ?? "", "Waktu muat": x.loaded_at ? jakartaDateTime(x.loaded_at) : "",
    Qty: x.qty, Batch: x.batches.join(", "), Bin: x.bins.join(", "),
  }));
}

export function batchRows(batches: BatchLadderRow[]): SheetRow[] {
  return batches.map((b) => ({
    Batch: b.batch, Expired: b.expiry ?? "", "Sisa hari": b.days ?? "", Masuk: b.received, Keluar: b.shipped,
    Penyesuaian: b.adjusted, "Saldo riwayat": b.left, "Di gudang": b.on_hand, "Jumlah bin": b.bins.length,
    Bin: b.bins.join(", "), "Mutasi pertama": b.first ? jakartaDateTime(b.first) : "", "Mutasi terakhir": b.last ? jakartaDateTime(b.last) : "",
  }));
}

export function alertRows(alerts: ItemAlert[]): SheetRow[] {
  return alerts.map((a) => ({ Tingkat: a.tone === "bad" ? "Penting" : a.tone === "warn" ? "Perhatian" : "Info", Keterangan: a.text }));
}

/** The whole record as one workbook. Sheet names stay within Excel's 31 characters. */
export function itemSheets(d: ItemReport): Record<string, SheetRow[]> {
  return {
    Ringkasan: summaryRows(d),
    Neraca: balanceRows(d),
    "Kartu stok": cardRows(d.card),
    "Masuk (dari)": upRows(d.ups),
    "Keluar (ke)": downRows(d.downs),
    Batch: batchRows(d.batches),
    Pengecualian: alertRows(d.alerts),
  };
}

export const itemFileName = (sku: string) => `riwayat-barang_${sku.replace(/[^\w-]+/g, "_") || "tanpa-sku"}.xlsx`;
