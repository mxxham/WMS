import { mergeDos } from "@/lib/audit-do";
import type { createClient } from "@/lib/supabase/server";
import type { LineState } from "@/lib/pick-audit";

/** Audit state of one bin + SKU, and of a rack (aisle) as a whole. */
export type BinState = "TODO" | "HOLD" | "MISMATCH" | "RESOLVED" | "OK";
export type RackState = "TODO" | "MISMATCH" | "DONE";

export const BIN_STATE_LABEL: Record<BinState, string> = {
  TODO: "Belum dihitung", HOLD: "On hold", MISMATCH: "Selisih", RESOLVED: "Diterima supervisor", OK: "OK",
};
export const BIN_STATE_TONE: Record<BinState, string> = {
  TODO: "bg-steel-100 text-steel-700", HOLD: "bg-warn/10 text-warn", MISMATCH: "bg-bad/10 text-bad",
  RESOLVED: "bg-warn/10 text-warn", OK: "bg-ok/10 text-ok",
};

/** An active On hold from pick_audit_hold (0164): who held the bin, when and why. */
export type RackHold = { id: string; note: string; by: string; at: string };

/**
 * The bin's status. A count wins over a (stale) hold, and a hold only means something while a
 * line is still TODO: once the bin is counted the hold is settled and the audit result stands.
 */
export function binState(states: LineState[], hold: boolean): BinState {
  if (states.includes("MISMATCH")) return "MISMATCH";
  if (states.includes("TODO")) return hold ? "HOLD" : "TODO";
  if (states.includes("RESOLVED")) return "RESOLVED";
  return "OK";
}
export const RACK_STATE_LABEL: Record<RackState, string> = { TODO: "Belum selesai", MISMATCH: "Ada selisih", DONE: "Selesai" };
export const RACK_STATE_TONE: Record<RackState, string> = { TODO: "bg-steel-100 text-steel-700", MISMATCH: "bg-bad/10 text-bad", DONE: "bg-ok/10 text-ok" };

/** One bin + SKU picked on the date. `system` / `counted` only once the bin was counted at the rack. */
export type RackBin = {
  bin_code: string; zone: string; sku: string; description: string; uom: string | null;
  lines: number; shipments: string[]; pickers: string[]; state: BinState;
  /** the DO numbers of every line picked out of this bin for the SKU, first-seen order; "–" when none */
  do_nos: string[];
  /** what the system holds of the SKU in the bin now, all batches (only when one rack is loaded) */
  bin_qty: number | null;
  /** open to a count: still has lines to audit on a shipment that is not loaded */
  countable: boolean;
  /** already counted and still open to a supervisor's correction (Ubah, 0032) */
  correctable: boolean;
  last: { checker: string; system: number | null; counted: number | null; at: string } | null;
  /** 0164: the inventory team must come back to this bin; null when it is not held */
  hold: RackHold | null;
};
export type RackSummary = {
  zone: string; bins: number; lines: number; todo: number; mismatch: number; done: number; state: RackState;
  /** 0164: bins still open as On hold (they also count in `todo`) */
  hold?: number;
  /** Bin To Bin lines into this rack (picking only): audited at the destination bin */
  moves?: { total: number; todo: number; mismatch: number; done: number };
};

type Line = {
  task_id: string; from_bin: string; zone: string; sku: string; description: string; uom: string | null;
  shipment_number: string; picked_by_name: string | null; line_state: LineState; loaded: boolean;
  /** the item's own DOs (task_do_nos, 0124); only read when one rack is loaded */
  do_nos?: string[] | null;
};

const LINE_COLS = "task_id, from_bin, zone, sku, description, uom, shipment_number, picked_by_name, line_state, loaded";

// Walking order inside an aisle: rack, then position, then level (CC15A02 -> 15, 02, A).
export function walkKey(bin: string): string {
  const m = /^([A-Z]{2})(\d{2})([A-Z])(\d{2})$/.exec(bin);
  return m ? `${m[1]}${m[2]}${m[4]}${m[3]}` : bin;
}

/** Every bin + SKU picked on `date` (cancelled waves and 0-picks left out), in walking order. */
export async function rackBins(supabase: Awaited<ReturnType<typeof createClient>>, date: string, zone?: string): Promise<RackBin[]> {
  let q = supabase.from("pick_audit_line")
    // The DOs are only shown on one rack's page (like `bin_qty`): the index page lists racks, not items.
    .select(zone ? `${LINE_COLS}, do_nos` : LINE_COLS)
    .eq("planned_date", date).neq("wave_status", "CANCELLED").neq("line_state", "AUTO_PASS");
  if (zone) q = q.eq("zone", zone);
  const { data } = await q;
  const lines = (data ?? []) as unknown as Line[];
  if (!lines.length) return [];

  const { data: counts } = await supabase.from("pick_audits")
    .select("task_id, checker_name, rack_system, rack_counted, created_at, pick_tasks!inner(waves!inner(planned_date))")
    .eq("method", "RACK").eq("pick_tasks.waves.planned_date", date).order("created_at");

  const byBin = new Map<string, { bin: RackBin; states: LineState[]; open: boolean; fixable: boolean }>();
  for (const l of lines) {
    const k = `${l.from_bin}|${l.sku}`;
    const g = byBin.get(k) ?? {
      bin: { bin_code: l.from_bin, zone: l.zone, sku: l.sku, description: l.description, uom: l.uom, lines: 0,
             shipments: [], pickers: [], state: "OK" as BinState, do_nos: [], bin_qty: null, countable: false, correctable: false,
             last: null, hold: null },
      states: [], open: false, fixable: false,
    };
    g.bin.lines += 1;
    if (!g.bin.shipments.includes(l.shipment_number)) g.bin.shipments.push(l.shipment_number);
    if (l.picked_by_name && !g.bin.pickers.includes(l.picked_by_name)) g.bin.pickers.push(l.picked_by_name);
    // One bin + SKU can serve several DOs (one line each): the union, first-seen order.
    g.bin.do_nos = mergeDos(g.bin.do_nos, l.do_nos);
    g.states.push(l.line_state);
    if (!l.loaded && (l.line_state === "TODO" || l.line_state === "MISMATCH")) g.open = true;
    if (!l.loaded && (l.line_state === "OK" || l.line_state === "MISMATCH")) g.fixable = true;
    byBin.set(k, g);
  }
  if (zone) {
    const { data: stock } = await supabase.from("inventory_detail").select("bin_code, sku, quantity")
      .in("bin_code", [...new Set(lines.map((l) => l.from_bin))]);
    for (const g of byBin.values()) g.bin.bin_qty = 0;
    for (const r of (stock ?? []) as { bin_code: string; sku: string; quantity: number }[]) {
      const g = byBin.get(`${r.bin_code}|${r.sku}`);
      if (g) g.bin.bin_qty! += Number(r.quantity);
    }
  }
  const binOf = new Map(lines.map((l) => [l.task_id, `${l.from_bin}|${l.sku}`]));
  for (const c of counts ?? []) {
    const g = byBin.get(binOf.get(c.task_id) ?? "");
    if (g) g.bin.last = { checker: c.checker_name, system: c.rack_system, counted: c.rack_counted, at: c.created_at };
  }
  // 0164: an active On hold keeps the bin open. A hold left over on a bin that has since been
  // counted is not shown: the count is the result then.
  let hq = supabase.from("pick_audit_hold").select("id, bin_code, sku, note, held_by_name, created_at").eq("planned_date", date);
  if (zone) hq = hq.eq("zone", zone);
  const { data: holds } = await hq;
  for (const h of (holds ?? []) as { id: string; bin_code: string; sku: string; note: string; held_by_name: string; created_at: string }[]) {
    const g = byBin.get(`${h.bin_code}|${h.sku}`);
    if (g && binState(g.states, true) === "HOLD") {
      g.bin.hold = { id: h.id, note: h.note, by: h.held_by_name, at: h.created_at };
    }
  }
  return [...byBin.values()].map(({ bin, states, open, fixable }): RackBin => ({
    ...bin,
    countable: open,
    correctable: fixable,
    state: binState(states, !!bin.hold),
  })).sort((a, b) => walkKey(a.bin_code).localeCompare(walkKey(b.bin_code)) || a.sku.localeCompare(b.sku));
}

/** Per aisle (CA, CB, ...): how many bins were picked and how far the count is. */
export function rackSummary(bins: RackBin[]): RackSummary[] {
  const by = new Map<string, RackSummary>();
  for (const b of bins) {
    const s = by.get(b.zone) ?? { zone: b.zone, bins: 0, lines: 0, todo: 0, mismatch: 0, done: 0, state: "DONE" as RackState };
    s.bins += 1; s.lines += b.lines;
    // On hold is still open work: it counts under `todo`, with `hold` naming how much of it.
    if (b.state === "MISMATCH") s.mismatch += 1;
    else if (b.state === "OK" || b.state === "RESOLVED") s.done += 1;
    else s.todo += 1;
    if (b.state === "HOLD") s.hold = (s.hold ?? 0) + 1;
    by.set(b.zone, s);
  }
  return [...by.values()].map((s) => ({ ...s, state: s.mismatch ? "MISMATCH" : s.todo ? "TODO" : "DONE" } as RackSummary))
    .sort((a, b) => a.zone.localeCompare(b.zone));
}

type MoveSide = "TODO" | "OK" | "MISMATCH" | "RESOLVED" | "AUTO_PASS";

/**
 * Adds the day's Bin To Bin lines to the racks they touch: a move CB05C01 -> CF05A01 is one check in
 * rack CB (what is left in the source bin, 0114) and one in rack CF (what arrived, 0088). A rack is
 * done only when its picked bins and its move checks are; a rack with moves but no picks still gets a row.
 */
export function withMoves(racks: RackSummary[],
  moves: { zone: string | null; to_zone: string | null; line_state: MoveSide; from_state?: MoveSide }[]): RackSummary[] {
  const by = new Map(racks.map((r) => [r.zone, { ...r }]));
  // from_state is missing until 0114 is on the database: then only the destination side counts.
  const add = (zone: string | null, state: MoveSide | undefined) => {
    if (!zone || !state || state === "AUTO_PASS") return;
    const r = by.get(zone) ?? { zone, bins: 0, lines: 0, todo: 0, mismatch: 0, done: 0, state: "DONE" as RackState };
    const v = r.moves ?? { total: 0, todo: 0, mismatch: 0, done: 0 };
    v.total += 1;
    if (state === "TODO") v.todo += 1; else if (state === "MISMATCH") v.mismatch += 1; else v.done += 1;
    r.moves = v;
    by.set(zone, r);
  };
  for (const m of moves) { add(m.zone, m.from_state); add(m.to_zone, m.line_state); }
  return [...by.values()].map((r) => {
    const mismatch = r.mismatch + (r.moves?.mismatch ?? 0), todo = r.todo + (r.moves?.todo ?? 0);
    return { ...r, state: (mismatch ? "MISMATCH" : todo ? "TODO" : "DONE") as RackState };
  }).sort((a, b) => a.zone.localeCompare(b.zone));
}
