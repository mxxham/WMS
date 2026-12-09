/**
 * The reads behind Riwayat barang (`/item/[sku]`).
 *
 * Five reads and three follow-ups, no SQL function: the ledger is append-only
 * and `movements_item_created_idx` already answers "everything for one item".
 * Derivation lives in `lib/item-history.ts` so the page and the .xlsx export
 * cannot disagree. Page and export call this one loader.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { fetchAll } from "@/lib/fetch-all";
import { parsePolicy } from "@/lib/inventory-control";
import { jakartaDate } from "@/lib/inventory-view";
import { buildPositions, jakartaDateTime, type Position, type TraceStock, type TraceTask } from "@/lib/trace";
import {
  buildBatchLadder, buildCard, buildItemAlerts, buildItemHeader, buildMassBalance, buildOneDown, buildOneUp,
  filterCard, openingBefore,
  type CardFilter, type ItemExpected, type ItemHold, type ItemLoad, type ItemMaster, type ItemMove, type ItemOutbound,
  type ItemReceipt, type ItemReport,
} from "@/lib/item-history";
import { fmtDate } from "@/lib/utils";

const STOCK_COLS = "bin_code, zone, rack, level, bin_status, sku, description, uom, upp, batch_lot, quantity, expiry_date, received_date, days_remaining, held, hold_reasons";

type MoveRow = {
  id: string; type: string; quantity: number; batch_lot: string; expiry_date: string | null; created_at: string;
  note: string | null; reason_code: string | null; by_name: string | null; approved_by_name: string | null; ref_id: string | null;
  items: { sku: string; description: string; uom: string | null } | null;
  from_bin: { bin_code: string } | null; to_bin: { bin_code: string } | null; profiles: { name: string } | null;
  pick_tasks: { shipment_number: string | null; waves: { wave_no: string; planned_date: string; truck: string | null; destination: string | null } | null } | null;
};

/** PostgREST caps `.in()` at a comfortable size; a busy item has many shipments. */
const CHUNK = 100;

async function inChunks<T>(
  ids: string[],
  make: (part: string[]) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await make(ids.slice(i, i + CHUNK));
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as T[]));
  }
  return out;
}

export type LoadedItem = { report: ItemReport; nearDays: number };

/**
 * Everything the report needs for one SKU, already derived. `filter` narrows
 * the stock card only: the summary, the receipts, the shipments and the batch
 * ladder are always the whole history, because a trace record is not a range.
 * Returns null when the SKU is not in `items`. `client` is for tests and
 * throwaway reads (a service-role client); the app leaves it out.
 */
export async function loadItemReport(sku: string, filter: CardFilter, period: string, client?: SupabaseClient): Promise<LoadedItem | null> {
  const supabase: SupabaseClient = client ?? await createClient();

  const { data: itemRow, error: itemErr } = await supabase.from("items")
    .select("id, sku, description, uom, upp, volume_l, abc_class, shelf_life_months")
    .eq("sku", sku).maybeSingle();
  if (itemErr) throw new Error(itemErr.message);
  if (!itemRow) return null;
  const { id: itemId, ...master } = itemRow as ItemMaster & { id: string };
  const item: ItemMaster = master;

  const [moveRows, stock, tasks, holdsRes, policyRes] = await Promise.all([
    fetchAll<MoveRow>((a, b) => supabase.from("movements")
      .select("id, type, quantity, batch_lot, expiry_date, created_at, note, reason_code, by_name, approved_by_name, ref_id, items!inner(sku, description, uom), from_bin:bins!movements_from_bin_id_fkey(bin_code), to_bin:bins!movements_to_bin_id_fkey(bin_code), profiles(name), pick_tasks(shipment_number, waves(wave_no, planned_date, truck, destination))")
      .eq("item_id", itemId)
      .order("created_at").order("id").range(a, b)),
    fetchAll<TraceStock>((a, b) => supabase.from("inventory_detail_all").select(STOCK_COLS)
      .eq("sku", sku).order("bin_code").order("id").range(a, b)),
    fetchAll<TraceTask>((a, b) => supabase.from("pick_task_detail")
      .select("task_type, sku, description, from_bin, to_bin, batch_lot, expiry_date, quantity, wave_no, planned_date, shipment_number")
      .eq("status", "PLANNED").in("wave_status", ["PENDING", "RESCHEDULED"]).eq("sku", sku)
      .order("planned_date").order("id").range(a, b)),
    supabase.from("stock_hold_detail")
      .select("id, scope, bin_code, sku, batch_lot, expiry_date, quantity, reason_code, note, status, created_by_name, created_at, released_by_name, released_at, covered_qty")
      .eq("sku", sku).order("created_at", { ascending: false }).limit(200),
    supabase.rpc("inventory_policy"),
  ]);

  const nearDays = parsePolicy(policyRes.data).near_expiry_days;
  const moves: ItemMove[] = moveRows.map((m) => ({
    id: m.id, type: m.type, quantity: Number(m.quantity), batch_lot: m.batch_lot, expiry_date: m.expiry_date, created_at: m.created_at,
    note: m.note, reason_code: m.reason_code, by_name: m.by_name, approved_by_name: m.approved_by_name, ref_id: m.ref_id,
    user: m.profiles?.name ?? null,
    from_bin: m.from_bin?.bin_code ?? null, to_bin: m.to_bin?.bin_code ?? null,
    shipment: m.pick_tasks?.shipment_number ?? null,
    wave_no: m.pick_tasks?.waves?.wave_no ?? null,
    wave_date: m.pick_tasks?.waves?.planned_date ?? null,
    truck: m.pick_tasks?.waves?.truck ?? null,
    destination: m.pick_tasks?.waves?.destination ?? null,
  }));
  const card = buildCard(moves);

  // One step forward: which shipments this item actually left in.
  const shipments = [...new Set(card.filter((r) => r.type === "picking" && r.shipment).map((r) => r.shipment as string))];
  // One step back: only an inbound row may name a receipt (ref_id is polymorphic).
  const receiptIds = [...new Set(card.filter((r) => r.type === "inbound" && r.ref_id).map((r) => r.ref_id as string))];

  const [receipts, outbound, loads, expected] = await Promise.all([
    inChunks<ItemReceipt>(receiptIds, (part) => supabase.from("receipts")
      .select("id, doc_no, plan_date, source, shipment_no, sales_order, container_no, seal_no, transporter, slot_time, status, posted_at, posted_by_name, checked_by_name")
      .in("id", part)),
    inChunks<ItemOutbound>(shipments, (part) => supabase.from("outbound")
      .select("shipment_number, sku, destination, truck, order_nos")
      .eq("sku", sku).in("shipment_number", part)),
    inChunks<ItemLoad>(shipments, (part) => supabase.from("shipment_loads")
      .select("shipment_number, truck, loaded_by_name, loaded_at").in("shipment_number", part)),
    fetchAll<ItemExpected>((a, b) => supabase.from("receipt_expected")
      .select("receipt_id, quantity").eq("item_id", itemId).order("id").range(a, b)),
  ]);

  const holds = (holdsRes.data ?? []) as ItemHold[];
  const positions: Position[] = buildPositions(stock, tasks, jakartaDate());
  const header = buildItemHeader(item, positions, card);
  const balance = buildMassBalance(card, header.onHand);
  const ups = buildOneUp(card, receipts, expected);
  const downs = buildOneDown(card, outbound, loads);
  const batches = buildBatchLadder(card, positions);
  const alerts = buildItemAlerts({ balance, positions, holds, ups, downs, nearDays, fmtDate: (d) => fmtDate(d) });

  const report: ItemReport = {
    item, printedAt: jakartaDateTime(new Date().toISOString()), period,
    header, balance,
    card: [...filterCard(card, filter)].reverse(),
    openingInView: openingBefore(card, filter.from),
    ups, downs, batches, alerts,
  };
  return { report, nearDays };
}
