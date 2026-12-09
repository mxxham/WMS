import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAll } from "@/lib/fetch-all";
import type { StockLine } from "@/lib/stockcheck";

type Inv = Omit<StockLine, "reserved" | "waves"> & { quantity: number };
type TaskPromise = { sku: string; from_bin: string; batch_lot: string; expiry_date: string | null; quantity: number; wave_no: string };

/**
 * Every line with what the open wave tasks promised on it. The identity is bin + SKU + batch + expiry,
 * and an undated line (`expiry_date` null) is an identity of its own.
 */
function withPromised(inv: Inv[], tasks: TaskPromise[]): StockLine[] {
  const promised = new Map<string, { qty: number; waves: Set<string> }>();
  for (const t of tasks) {
    const k = `${t.from_bin}|${t.sku}|${t.batch_lot}|${t.expiry_date ?? ""}`;
    const p = promised.get(k) ?? { qty: 0, waves: new Set<string>() };
    p.qty += Number(t.quantity); p.waves.add(t.wave_no); promised.set(k, p);
  }
  return inv.map((l) => {
    const p = promised.get(`${l.bin_code}|${l.sku}|${l.batch_lot}|${l.expiry_date ?? ""}`);
    return { ...l, quantity: Number(l.quantity), held: Number(l.held ?? 0), reserved: p?.qty ?? 0, waves: p ? [...p.waves].sort() : [] };
  });
}

/**
 * The rows of Stock Opname Rak for one aisle: the bins Shell may use, every stock line in the aisle
 * (also in a bin Shell may not use, stock is stock) and what open wave tasks have promised on each.
 * Used by the page (server client) and by the Excel download (browser client).
 */
export async function loadAisle(db: SupabaseClient, aisle: string): Promise<{ bins: string[]; lines: StockLine[] }> {
  const like = `${aisle}%`;
  const [bins, inv, tasks] = await Promise.all([
    // Only positions Shell can use are listed when empty (CKB 3PL, missing and planned bins are not free space).
    // 0147: a Block C lane (FA, FB) lists its active floor slots, in slot order; a rack aisle lists Shell's rack positions.
    /^F[A-Z]$/.test(aisle)
      ? fetchAll<{ bin_code: string }>((a, b) => db.from("bins").select("bin_code")
          .eq("site", "BLOCKC").eq("zone", aisle).eq("status", "active").order("bin_code").range(a, b))
      : fetchAll<{ bin_code: string }>((a, b) => db.from("bin_summary").select("bin_code")
          .like("bin_code", like).not("rack", "is", null).eq("status", "active").eq("owner", "SHELL").order("bin_code").range(a, b)),
    fetchAll<Inv>((a, b) => db.from("inventory_detail")
      .select("bin_code, sku, description, uom, batch_lot, quantity, expiry_date, held")
      .like("bin_code", like).gt("quantity", 0).order("bin_code").order("sku").order("batch_lot").order("id").range(a, b)),
    fetchAll<TaskPromise>((a, b) => db.from("pick_task_detail")
      .select("sku, from_bin, batch_lot, expiry_date, quantity, wave_no")
      .like("from_bin", like).eq("status", "PLANNED").in("wave_status", ["PENDING", "RESCHEDULED"]).order("id").range(a, b)),
  ]);
  return { bins: bins.map((b) => b.bin_code), lines: withPromised(inv, tasks) };
}

/**
 * The stock of a list of SKUs everywhere — every rack, staging, quarantine — with what open wave tasks
 * promised on it. This is the search across the whole warehouse: a SAP reconciliation's differences
 * looked up at once instead of one SKU per rack. MIA comes beside the stock, not in it (it is not on
 * the shelves). Used by the page and by the browser search.
 */
export async function loadSkus(db: SupabaseClient, skus: string[]): Promise<{ lines: StockLine[]; mia: Record<string, number> }> {
  if (skus.length === 0) return { lines: [], mia: {} };
  const [inv, tasks, miaRows] = await Promise.all([
    fetchAll<Inv>((a, b) => db.from("inventory_detail")
      .select("bin_code, sku, description, uom, batch_lot, quantity, expiry_date, held")
      .in("sku", skus).gt("quantity", 0).order("sku").order("bin_code").order("batch_lot").order("id").range(a, b)),
    fetchAll<TaskPromise>((a, b) => db.from("pick_task_detail")
      .select("sku, from_bin, batch_lot, expiry_date, quantity, wave_no")
      .in("sku", skus).eq("status", "PLANNED").in("wave_status", ["PENDING", "RESCHEDULED"]).order("id").range(a, b)),
    fetchAll<{ sku: string; quantity: number }>((a, b) => db.from("mia_stock")
      .select("sku, quantity").in("sku", skus).order("sku").range(a, b)),
  ]);
  const mia: Record<string, number> = {};
  for (const m of miaRows) mia[m.sku] = (mia[m.sku] ?? 0) + Number(m.quantity);
  return { lines: withPromised(inv, tasks), mia };
}

/** The aisles to choose from: the layout's order (Rak & Lokasi), else CA–CF. */
export async function loadAisles(db: SupabaseClient): Promise<string[]> {
  const { data } = await db.from("settings").select("value").eq("key", "layout").maybeSingle();
  const order = ((data?.value as { aisle_order?: string[] } | null)?.aisle_order ?? []).filter((a) => /^[A-Z]{2}$/.test(a));
  const racks = order.length ? order : ["CA", "CB", "CC", "CD", "CE", "CF"];
  // Block C lanes (0147) after the rack aisles, once they have active slots.
  const { data: slots } = await db.from("bins").select("zone").eq("site", "BLOCKC").eq("status", "active");
  const lanes = [...new Set((slots ?? []).map((r) => r.zone as string))].filter((z) => /^F[A-Z]$/.test(z)).sort();
  return [...racks, ...lanes.filter((z) => !racks.includes(z))];
}
