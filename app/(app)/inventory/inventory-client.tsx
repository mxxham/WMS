"use client";
import { unpackLines, type PackedLines } from "@/lib/inventory-pack";
import { Fragment, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Download, Edit2, Plus } from "lucide-react";
import { AdjustLineButton } from "@/components/app/adjust-line";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ExpiryBadge } from "@/components/ui/badge";
import { Input, Label, Select } from "@/components/ui/input";
import { Table, Td, Th } from "@/components/ui/table";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { OtherPersonField, PersonNameField, usePersonName } from "@/components/app/person-name";
import { MANUAL_REASONS, REASON_CODES, type ReasonCode } from "@/lib/inventory-control";
import { expiryStatus } from "@/config/warehouse";
import { expectedExpiry, expiryCheck, MISMATCH_LABEL } from "@/lib/batch-code";
import { INVENTORY_SORTS, lineSortCompare, LOC_LABEL, skuSortCompare, SHELF_BUCKETS, locType, shelfBucket, stockKey, type InventorySort, type LocType, type ShelfBucket } from "@/lib/inventory-view";
import { cn, fmtDate, fmtNum } from "@/lib/utils";
import { createClient } from "@/lib/supabase/client";
import { useRouter } from "next/navigation";

export type InvLine = {
  bin_code: string; zone: string; rack: string | null; level: string | null; bin_status: "active" | "blocked";
  sku: string; description: string; uom: string | null; upp: number | null; item_abc: string | null;
  batch_lot: string; quantity: number; expiry_date: string | null; received_date: string | null; days_remaining: number | null;
  held: number; hold_reasons: string | null;
};
export type OpenTask = {
  task_type: "PICK" | "REPLENISH"; sku: string; from_bin: string; to_bin: string | null;
  batch_lot: string; expiry_date: string; quantity: number; wave_no: string; planned_date: string;
};

/** an empty rack position Shell can use: listed with quantity 0 */
export type EmptyRackBin = { bin_code: string; zone: string; rack: string | null; level: string | null };

type Line = InvLine & { loc: LocType; bucket: ShelfBucket; reserved: number; incoming: number; available: number; waves: string[];
  /** an empty bin, not a stock line: no SKU, quantity 0, nothing to adjust */
  empty?: boolean };
type SkuRow = {
  sku: string; description: string; uom: string | null; upp: number | null; abc: string | null;
  total: number; byLoc: Record<LocType, number>; reserved: number; held: number; available: number; pallets: number;
  bins: number; batches: number; earliest: string | null; earliestDays: number | null; firstBin: string; lines: Line[];
};
type View = "sku" | "line";
type Sort = InventorySort;
const PAGE = 300;

const SORTS: Sort[] = INVENTORY_SORTS;

const LEVELS = ["A", "B", "C", "D", "E", "F"];

export function InventoryClient({ packed, tasks, initialQuery, initialAbc, initialSort, initialAisle, initialLevel, initialView, emptyBins = [], emptyRack = [], canAdjust = false }: {
  /** every empty rack position: a row with quantity 0 in "Per lokasi", and under "Per SKU" when the search finds it */
  emptyRack?: EmptyRackBin[];
  /** the stock lines, packed (lib/inventory-pack): each SKU and bin once */
  packed: PackedLines; tasks: OpenTask[]; initialQuery: string; initialAbc?: string; initialSort?: string;
  /** supervisors adjust a line right here (AdjustLineButton) instead of finding it again on Adjust stok */
  canAdjust?: boolean;
  initialAisle?: string; initialLevel?: string; initialView?: View; emptyBins?: { code: string; blocked: boolean }[];
}) {
  const lines: InvLine[] = useMemo(() => unpackLines(packed), [packed]);
  const [q, setQ] = useState(initialQuery);
  const [loc, setLoc] = useState<LocType | "all">("all");
  const [aisle, setAisle] = useState(initialAisle ?? "all");
  const [level, setLevel] = useState(initialLevel ?? "all");
  // ?abc=A|B|C|– from the dashboard's ABC card; anything else = all classes.
  const [abc, setAbc] = useState(["A", "B", "C", "–"].includes(initialAbc ?? "") ? initialAbc! : "all");
  const [bucket, setBucket] = useState<ShelfBucket | "all" | "risk">("all");
  const [onlyReserved, setOnlyReserved] = useState(false);
  const [onlyHeld, setOnlyHeld] = useState(false);
  const [view, setView] = useState<View>(initialView ?? "sku");
  const [sort, setSort] = useState<Sort>(SORTS.includes(initialSort as Sort) ? (initialSort as Sort) : "sku");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [limit, setLimit] = useState(PAGE);

  // Reserved (open tasks taking stock out) and incoming (replenish into) per stock identity.
  const enriched: Line[] = useMemo(() => {
    const out = new Map<string, { q: number; waves: Set<string> }>();
    const inc = new Map<string, number>();
    for (const t of tasks) {
      const k = stockKey(t.from_bin, t.sku, t.batch_lot, t.expiry_date);
      const e = out.get(k) ?? { q: 0, waves: new Set<string>() };
      e.q += Number(t.quantity); e.waves.add(`NO ${t.wave_no} (${fmtDate(t.planned_date)})`);
      out.set(k, e);
      if (t.task_type === "REPLENISH" && t.to_bin) {
        const ki = stockKey(t.to_bin, t.sku, t.batch_lot, t.expiry_date);
        inc.set(ki, (inc.get(ki) ?? 0) + Number(t.quantity));
      }
    }
    return lines.map((l) => {
      const k = stockKey(l.bin_code, l.sku, l.batch_lot, l.expiry_date);
      const r = out.get(k);
      const reserved = Math.min(r?.q ?? 0, Number(l.quantity));
      const where = locType(l);
      // Held (0017) and quarantined stock is not available to ship.
      const held = where === "quarantine" ? Number(l.quantity) : Number(l.held ?? 0);
      return { ...l, held, loc: where, bucket: shelfBucket(l.days_remaining), reserved, incoming: inc.get(k) ?? 0,
        available: Math.max(Number(l.quantity) - reserved - held, 0), waves: r ? [...r.waves] : [] };
    });
  }, [lines, tasks]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return enriched.filter((l) =>
      (!needle || l.sku.toLowerCase().includes(needle) || l.description?.toLowerCase().includes(needle)
        || l.batch_lot.toLowerCase().includes(needle) || l.bin_code.toLowerCase().includes(needle))
      && (loc === "all" || l.loc === loc)
      && (abc === "all" || (l.item_abc ?? "–") === abc)
      && (bucket === "all" || (bucket === "risk" ? l.bucket === "expired" || l.bucket === "d90" : l.bucket === bucket))
      && (!onlyReserved || l.reserved > 0)
      && (!onlyHeld || l.held > 0)
      && (aisle === "all" || (l.rack !== null && l.zone === aisle))
      && (level === "all" || (l.rack !== null && l.level === level)));
  }, [enriched, q, loc, abc, bucket, onlyReserved, onlyHeld, aisle, level]);
  // Empty bins have no SKU, batch, expiry, reservation or hold: any filter on those leaves them out.
  const emptyRows: Line[] = useMemo(() => {
    if ((loc !== "all" && loc !== "rack") || abc !== "all" || bucket !== "all" || onlyReserved || onlyHeld) return [];
    const needle = q.trim().toLowerCase();
    return emptyRack
      .filter((e) => (!needle || e.bin_code.toLowerCase().includes(needle))
        && (aisle === "all" || e.zone === aisle) && (level === "all" || e.level === level))
      .map((e) => ({
        bin_code: e.bin_code, zone: e.zone, rack: e.rack, level: e.level, bin_status: "active" as const,
        sku: "", description: "", uom: null, upp: null, item_abc: null, batch_lot: "", quantity: 0, expiry_date: null,
        received_date: null, days_remaining: null, held: 0, hold_reasons: null,
        loc: "rack" as const, bucket: shelfBucket(null), reserved: 0, incoming: 0, available: 0, waves: [], empty: true,
      }));
  }, [emptyRack, q, loc, abc, bucket, onlyReserved, onlyHeld, aisle, level]);
  const aisles = useMemo(() => [...new Set([...lines.filter((l) => l.rack).map((l) => l.zone), ...emptyRack.map((e) => e.zone)])].sort(), [lines, emptyRack]);
  // Empty positions came from the server for the aisle/level the page was opened with.
  const showEmpty = emptyBins.length > 0 && aisle === (initialAisle ?? "all") && level === (initialLevel ?? "all");
  const occupiedBins = new Set(filtered.map((l) => l.bin_code)).size;

  const skuRows: SkuRow[] = useMemo(() => {
    const m = new Map<string, SkuRow>();
    for (const l of filtered) {
      const r = m.get(l.sku) ?? {
        sku: l.sku, description: l.description, uom: l.uom, upp: l.upp, abc: l.item_abc, total: 0,
        byLoc: { rack: 0, staging: 0, quarantine: 0, mia: 0, other: 0 }, reserved: 0, held: 0, available: 0, pallets: 0,
        bins: 0, batches: 0, earliest: null, earliestDays: null, firstBin: l.bin_code, lines: [],
      };
      const qty = Number(l.quantity);
      r.total += qty; r.byLoc[l.loc] += qty; r.reserved += l.reserved; r.held += l.held; r.available += l.available;
      r.pallets += l.upp ? qty / Number(l.upp) : 0; r.lines.push(l);
      if (l.bin_code < r.firstBin) r.firstBin = l.bin_code;
      if (l.expiry_date && (!r.earliest || l.expiry_date < r.earliest)) { r.earliest = l.expiry_date; r.earliestDays = l.days_remaining; }
      m.set(l.sku, r);
    }
    const rows = [...m.values()];
    for (const r of rows) {
      r.bins = new Set(r.lines.map((l) => l.bin_code)).size;
      r.batches = new Set(r.lines.map((l) => l.batch_lot)).size;
      // Opened stock first (pickfaces, broken pallets: fewer cartons than UPP), full pallets below; FEFO inside each.
      const full = (l: InvLine) => (l.upp && Number(l.quantity) >= Number(l.upp) ? 1 : 0);
      r.lines.sort((a, b) => full(a) - full(b) || (a.expiry_date ?? "9999").localeCompare(b.expiry_date ?? "9999") || a.bin_code.localeCompare(b.bin_code));
    }
    return rows.sort(skuSortCompare(sort));
  }, [filtered, sort]);

  // Stock first in the chosen order, then the empty bins (quantity 0) by bin code.
  const lineRows = useMemo(() => [...[...filtered].sort(lineSortCompare(sort)), ...emptyRows], [filtered, sort, emptyRows]);
  // "Per SKU" has no row for a bin without a SKU: a search that finds empty bins lists them under the table.
  const searchedEmpty = q.trim() ? emptyRows : [];

  const totals = useMemo(() => ({
    skus: new Set(filtered.map((l) => l.sku)).size,
    qty: filtered.reduce((s, l) => s + Number(l.quantity), 0),
    pallets: filtered.reduce((s, l) => s + (l.upp ? Number(l.quantity) / Number(l.upp) : 0), 0),
    reserved: filtered.reduce((s, l) => s + l.reserved, 0),
    held: filtered.reduce((s, l) => s + l.held, 0),
    available: filtered.reduce((s, l) => s + l.available, 0),
    bins: new Set(filtered.map((l) => l.bin_code)).size,
  }), [filtered]);

  async function exportXlsx() {
    // Loaded on click: the Excel library (~140 kB) is not part of the page.
    const XLSX = await import("xlsx");
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(skuRows.map((r) => ({
      SKU: r.sku, Deskripsi: r.description, ABC: r.abc ?? "", UOM: r.uom ?? "", UPP: r.upp ?? "",
      Total: r.total, Rak: r.byLoc.rack, Staging: r.byLoc.staging, Karantina: r.byLoc.quarantine, "Lantai lain": r.byLoc.other,
      Dipesan: r.reserved, Ditahan: r.held, Tersedia: r.available, "Palet (setara)": Math.round(r.pallets * 10) / 10,
      Bin: r.bins, Batch: r.batches, "Expired terdekat": r.earliest ?? "",
    }))), "Per SKU");
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(lineRows.map((l) => ({
      Bin: l.bin_code, Lokasi: LOC_LABEL[l.loc], "Status bin": l.bin_status, SKU: l.sku, Deskripsi: l.empty ? "Kosong" : l.description,
      Batch: l.batch_lot, Expired: l.expiry_date ?? "", "Sisa hari": l.days_remaining ?? "", Qty: Number(l.quantity),
      Dipesan: l.reserved, Ditahan: l.held, "Alasan hold": l.hold_reasons ?? "", Tersedia: l.available, "Masuk (replenish)": l.incoming, Wave: l.waves.join(", "), "Tgl terima": l.received_date ?? "",
    }))), "Per lokasi");
    XLSX.writeFile(book, `inventory_${new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" })}.xlsx`);
  }

  const toggle = (sku: string) => setOpen((s) => { const n = new Set(s); if (n.has(sku)) n.delete(sku); else n.add(sku); return n; });

  return (
    <div className="space-y-4 p-4 lg:p-8">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        {([["SKU", fmtNum(totals.skus)], ["Total stok", fmtNum(totals.qty)], ["Palet (setara)", fmtNum(totals.pallets, 1)],
          ["Dipesan wave", fmtNum(totals.reserved)], ["Ditahan / karantina", fmtNum(totals.held)], ["Tersedia", fmtNum(totals.available)], ["Bin terisi", fmtNum(totals.bins)]] as const).map(([l, v]) => (
          <div key={l} className="rounded-lg bg-white p-3">
            <div className="text-xs text-steel-500">{l}</div>
            <div className="font-cond text-2xl font-semibold tabular">{v}</div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-lg bg-white p-4">
        <div className="min-w-56 flex-1"><Label htmlFor="q">Cari</Label>
          <Input id="q" value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }} placeholder="SKU, deskripsi, batch, atau bin" /></div>
        <div><Label htmlFor="loc">Lokasi</Label>
          <Select id="loc" value={loc} onChange={(e) => setLoc(e.target.value as LocType | "all")}>
            <option value="all">Semua</option>{(Object.keys(LOC_LABEL) as LocType[]).filter((k) => k !== "mia").map((k) => <option key={k} value={k}>{LOC_LABEL[k]}</option>)}
          </Select></div>
        <div><Label htmlFor="aisle">Aisle</Label>
          <Select id="aisle" value={aisle} onChange={(e) => setAisle(e.target.value)}>
            <option value="all">Semua</option>{aisles.map((a) => <option key={a} value={a}>{a}</option>)}
          </Select></div>
        <div><Label htmlFor="level">Level</Label>
          <Select id="level" value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="all">Semua</option>{LEVELS.map((lv) => <option key={lv} value={lv}>{lv}</option>)}
          </Select></div>
        <div><Label htmlFor="abc">ABC</Label>
          <Select id="abc" value={abc} onChange={(e) => setAbc(e.target.value)}>
            <option value="all">Semua</option>{["A", "B", "C", "–"].map((k) => <option key={k} value={k}>{k === "–" ? "Tanpa" : k}</option>)}
          </Select></div>
        <div><Label htmlFor="exp">Umur simpan</Label>
          <Select id="exp" value={bucket} onChange={(e) => setBucket(e.target.value as ShelfBucket | "all" | "risk")}>
            <option value="all">Semua</option><option value="risk">Expired + ≤ 90 hari</option>
            {SHELF_BUCKETS.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
          </Select></div>
        <div><Label htmlFor="sort">Urutkan</Label>
          <Select id="sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="sku">SKU</option><option value="qty">Stok terbanyak</option><option value="expiry">Expired terdekat</option><option value="reserved">Dipesan terbanyak</option><option value="bin">Bin</option>
          </Select></div>
        <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={onlyReserved} onChange={(e) => setOnlyReserved(e.target.checked)} />Hanya yang dipesan</label>
        <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={onlyHeld} onChange={(e) => setOnlyHeld(e.target.checked)} />Hanya yang ditahan</label>
        <div className="flex gap-2">
          <div className="flex rounded-md border border-steel-300 text-sm">
            {(["sku", "line"] as const).map((v) => (
              <button key={v} type="button" onClick={() => setView(v)} className={cn("px-3 py-2 first:rounded-l-md last:rounded-r-md", view === v ? "bg-ckb text-white" : "hover:bg-steel-100")}>
                {v === "sku" ? "Per SKU" : "Per lokasi"}
              </button>
            ))}
          </div>
          <Button variant="outline" onClick={exportXlsx} disabled={lineRows.length === 0}><Download className="h-4 w-4" />Excel</Button>
        </div>
      </div>

      {showEmpty && (
        <Card>
          <CardContent className="space-y-2">
            <p className="text-sm">
              <b>{aisle !== "all" ? `Aisle ${aisle}` : "Semua aisle"}{level !== "all" ? ` · level ${level}` : ""}</b>:{" "}
              {fmtNum(occupiedBins)} posisi terisi, <b>{fmtNum(emptyBins.length)} posisi kosong</b>
              {" "}({Math.round((occupiedBins / Math.max(occupiedBins + emptyBins.length, 1)) * 100)}% terisi).
            </p>
            <div className="flex flex-wrap gap-1.5">
              {emptyBins.map((b) => (
                <Link key={b.code} href={`/bin/${encodeURIComponent(b.code)}`}
                  className={cn("rounded border px-2 py-0.5 font-mono text-xs hover:bg-paper", b.blocked ? "border-bad text-bad" : "border-steel-300")}
                  title={b.blocked ? "Kosong, diblokir" : "Kosong"}>
                  {b.code}
                </Link>
              ))}
            </div>
            <p className="text-xs text-steel-500">Posisi kosong di rak ini (merah = diblokir). Klik untuk membuka bin.</p>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent>
          {(view === "sku" ? filtered.length === 0 : lineRows.length === 0)
            ? (view === "sku" && searchedEmpty.length > 0 ? null : <p className="text-sm text-steel-500">Tidak ada stok untuk filter ini.</p>)
            : view === "sku" ? (
            <Table>
              <thead><tr>
                <Th /><Th>SKU</Th><Th>Deskripsi</Th><Th>ABC</Th><Th className="text-right">Total</Th><Th className="text-right">Rak</Th>
                <Th className="text-right">Staging</Th><Th className="text-right">Karantina</Th><Th className="text-right">Dipesan</Th><Th className="text-right">Ditahan</Th>
                <Th className="text-right">Tersedia</Th><Th className="text-right">Palet</Th><Th className="text-right">Bin · batch</Th><Th>Expired terdekat</Th>
              </tr></thead>
              <tbody>{skuRows.slice(0, limit).map((r) => (
                <Fragment key={r.sku}>
                  <tr className="cursor-pointer hover:bg-paper" onClick={() => toggle(r.sku)}>
                    <Td>{open.has(r.sku) ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}</Td>
                    <Td className="font-semibold">
                      <Link href={`/item/${encodeURIComponent(r.sku)}`} onClick={(e) => e.stopPropagation()}
                        className="underline decoration-dotted underline-offset-2 hover:text-ckb" title="Riwayat barang">
                        {r.sku}
                      </Link>
                    </Td>
                    <Td className="text-xs">{r.description}</Td>
                    <Td>{r.abc ?? "–"}</Td>
                    <Td className="text-right font-semibold tabular">{fmtNum(r.total)} <span className="text-xs font-normal text-steel-500">{r.uom}</span></Td>
                    <Td className="text-right tabular">{fmtNum(r.byLoc.rack + r.byLoc.other)}</Td>
                    <Td className="text-right tabular">{r.byLoc.staging ? fmtNum(r.byLoc.staging) : "–"}</Td>
                    <Td className="text-right tabular">{r.byLoc.quarantine ? fmtNum(r.byLoc.quarantine) : "–"}</Td>
                    <Td className="text-right tabular">{r.reserved ? fmtNum(r.reserved) : "–"}</Td>
                    <Td className={cn("text-right tabular", r.held > 0 && "text-warn")}>{r.held ? fmtNum(r.held) : "–"}</Td>
                    <Td className={cn("text-right font-semibold tabular", r.available === 0 && "text-bad")}>{fmtNum(r.available)}</Td>
                    <Td className="text-right tabular">{fmtNum(r.pallets, 1)}</Td>
                    <Td className="text-right tabular">{r.bins} · {r.batches}</Td>
                    <Td className="whitespace-nowrap text-xs">{fmtDate(r.earliest)} <ExpiryBadge status={expiryStatus(r.earliest)} /></Td>
                  </tr>
                  {open.has(r.sku) && (
                    <tr><td colSpan={14} className="bg-paper px-4 py-2"><LineTable lines={r.lines} compact canAdjust={canAdjust} /></td></tr>
                  )}
                </Fragment>
              ))}</tbody>
            </Table>
          ) : <LineTable lines={lineRows.slice(0, limit)} canAdjust={canAdjust} />}
          {view === "sku" && searchedEmpty.length > 0 && (
            <div className={cn(filtered.length > 0 && "mt-4")}>
              <p className="mb-2 text-sm"><b>{fmtNum(searchedEmpty.length)} bin kosong</b> cocok dengan pencarian ini.</p>
              <LineTable lines={searchedEmpty.slice(0, PAGE)} canAdjust={canAdjust} />
            </div>
          )}
          {(view === "sku" ? skuRows.length : lineRows.length) > limit && (
            <Button variant="outline" className="mt-3" onClick={() => setLimit(limit + PAGE)}>
              Tampilkan lebih banyak ({fmtNum((view === "sku" ? skuRows.length : lineRows.length) - limit)} lagi)
            </Button>
          )}
        </CardContent>
      </Card>
      <p className="text-xs text-steel-500">Dipesan = stok yang akan diambil tugas wave yang belum dikerjakan. Ditahan = stok on hold (QC, rusak, investigasi, recall) atau di karantina. Tersedia = stok fisik dikurangi yang dipesan dan yang ditahan. Palet setara = stok ÷ UPP.</p>
    </div>
  );
}

/**
 * The item's shelf life in months (Master item, else the policy default), used
 * to decode the expiry from a date-coded batch while it is typed. Debounced so
 * typing a SKU does not send one request per digit. Same rule as Penerimaan,
 * Cycle count and the bin page's putaway (lib/batch-code).
 */
function useShelfLifeMonths(sku: string, active: boolean) {
  const [months, setMonths] = useState(48);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const db = createClient();
      const { data: pol } = await db.rpc("inventory_policy");
      let next = Number((pol as { default_shelf_life_months?: number } | null)?.default_shelf_life_months ?? 48);
      if (sku.trim()) {
        const { data: item } = await db.from("items").select("shelf_life_months").eq("sku", sku.trim().toUpperCase()).maybeSingle();
        next = Number((item as { shelf_life_months?: number } | null)?.shelf_life_months ?? next);
      }
      if (!cancelled) setMonths(next);
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [sku, active]);
  return months;
}

/** Per-row stock identity correction (batch / expiry / SKU). Mirrors AdjustLineButton pattern. */
function CorrectIdentityButton({ line }: { line: Line }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<"form" | "confirm">("form");
  const [person, setPerson] = usePersonName();
  const [sku, setSku] = useState(line.sku);
  const [batch, setBatch] = useState(line.batch_lot);
  const [expiry, setExpiry] = useState(line.expiry_date ?? "");
  const [reason, setReason] = useState<ReasonCode | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState("");
  const [approver, setApprover] = useState("");
  const [limit, setLimit] = useState(20);
  const shelfLife = useShelfLifeMonths(sku, open);
  // Typing a date-coded batch fills the expiry; an expiry that still differs is
  // offered as a one-click fix (the batch is the physical truth on the carton).
  const mismatch = expiryCheck(batch, expiry, shelfLife);
  const setBatchAndExpiry = (v: string) => {
    setBatch(v);
    const exp = expectedExpiry(v, shelfLife);
    if (exp) setExpiry(exp);
  };

  // Approval limit from inventory_policy, fetched once per dialog open.
  useEffect(() => {
    if (!open) return;
    createClient().rpc("inventory_policy").then(({ data }) =>
      setLimit(Number((data as { adjust_approval_qty?: number } | null)?.adjust_approval_qty ?? 20)));
  }, [open]);

  const skuChanged = sku.trim().toUpperCase() !== line.sku.toUpperCase();
  const batchChanged = batch.trim().toUpperCase() !== line.batch_lot.toUpperCase();
  const expiryChanged = expiry !== (line.expiry_date ?? "");
  const hasChanges = skuChanged || batchChanged || expiryChanged;
  // SKU replacement enforces the same approval rule as the Adjust page:
  // above the threshold a second person signs.
  const needsApprover = skuChanged && Number(line.quantity) > limit;
  const ready = hasChanges && !!reason && person.trim().length >= 2
    && (!needsApprover || approver.trim().length >= 2);

  function buildSummary() {
    const newSku = sku.trim().toUpperCase() || line.sku;
    const newBatch = batch.trim().toUpperCase() || "–";
    const newExpiry = expiry || "–";
    const op = skuChanged ? "SKU diganti" : "identitas dikoreksi";
    setSummary(`${line.bin_code} / ${line.sku} ${line.batch_lot || "–"} → ${newSku} batch ${newBatch} exp ${fmtDate(newExpiry)} · ${fmtNum(Number(line.quantity))} karton · ${op}`);
  }

  async function review(e: React.FormEvent) {
    e.preventDefault(); setError(null);
    if (!ready) return;
    buildSummary();
    setStep("confirm");
  }

  async function commit() {
    setBusy(true); setError(null);
    const supabase = createClient();
    try {
      let err: { message: string } | null = null;
      const pBin = line.bin_code;
      const pSku = line.sku;
      const pBatch = line.batch_lot;
      const pExpiry = line.expiry_date;
      if (!reason) return setError("Kode alasan wajib dipilih");
      const pReason = REASON_CODES[reason];
      const pByName = person.trim();

      if (skuChanged) {
        // SKU change → replace_stock_item
        const { error } = await supabase.rpc("replace_stock_item", {
          p_bin_code: pBin,
          p_sku: pSku,
          p_batch: pBatch,
          p_expiry: pExpiry,
          p_new_sku: sku.trim().toUpperCase(),
          p_new_batch: batch.trim().toUpperCase(),
          p_new_expiry: expiry,
          p_new_qty: Number(line.quantity),
          p_reason_code: reason,
          p_reason: pReason,
          p_by_name: pByName,
          p_approver_name: needsApprover ? approver.trim() : null,
        });
        err = error;
      } else {
        // Only batch/expiry change → correct_stock_identity
        const { error } = await supabase.rpc("correct_stock_identity", {
          p_bin_code: pBin,
          p_sku: pSku,
          p_batch: pBatch,
          p_expiry: pExpiry,
          p_new_batch: batch.trim().toUpperCase(),
          p_new_expiry: expiry,
          p_reason: pReason,
          p_by_name: pByName,
        });
        err = error;
      }

      if (err) {
        // Surface Postgres error (e.g., open pick tasks)
        setError(err.message);
        setStep("form");
      } else {
        router.refresh();
        setOpen(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Terjadi kesalahan");
      setStep("form");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) { setStep("form"); setError(null); setSku(line.sku); setBatch(line.batch_lot); setExpiry(line.expiry_date ?? ""); setReason(""); setApprover(""); } }}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" className="h-7 px-2" title={`Koreksi identitas ${line.bin_code} · ${line.sku}`} onClick={(e) => e.stopPropagation()}>
          <Edit2 className="h-4 w-4" /><span className="sr-only">Koreksi</span>
        </Button>
      </DialogTrigger>
      <DialogContent title={`Koreksi identitas ${line.bin_code}`} description={`${line.sku} · batch ${line.batch_lot || "–"} · exp ${line.expiry_date ? fmtDate(line.expiry_date) : "–"} · ${fmtNum(Number(line.quantity))} ${line.uom ?? ""}`}>
        <div className="space-y-4" onClick={(e) => e.stopPropagation()}>
          {step === "confirm" ? (
            <div className="space-y-4">
              <p className="rounded-md bg-plate/30 p-3 text-base">{summary}</p>
              {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" size="lg" onClick={() => { setError(null); setStep("form"); }}>Ubah</Button>
                <Button size="lg" onClick={commit} disabled={busy}>{busy ? "Menyimpan…" : "Konfirmasi"}</Button>
              </div>
            </div>
          ) : (
            <form onSubmit={review} className="space-y-4">
              <div className="rounded-md bg-steel-100 p-3 text-sm">
                <p>Tercatat: <b>{line.sku}</b> {line.description}</p>
                <p>Bin <b>{line.bin_code}</b> (tidak bisa diubah — pindah bin lewat <b>Mutasi</b> / <b>Tukar dengan bin lain</b> di halaman Adjust)</p>
                <p>Batch {line.batch_lot || "–"} · exp {fmtDate(line.expiry_date)} · {fmtNum(Number(line.quantity))} {line.uom ?? ""}</p>
              </div>
              <div>
                <Label htmlFor="ci-sku">SKU</Label>
                <Input id="ci-sku" inputMode="numeric" value={sku} onChange={(e) => setSku(e.target.value)} required />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label htmlFor="ci-batch">Batch</Label>
                  <Input id="ci-batch" className="uppercase" value={batch} onChange={(e) => setBatchAndExpiry(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="ci-exp">Expired</Label>
                  <Input id="ci-exp" type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} required />
                </div>
              </div>
              {mismatch && (
                <div className="rounded-md bg-warn/15 p-2 text-sm">
                  Batch {batch.trim().toUpperCase()} → expired seharusnya <b>{fmtDate(mismatch.expected)}</b> ({MISMATCH_LABEL[mismatch.kind]}).{" "}
                  <button type="button" className="underline" onClick={() => setExpiry(mismatch.expected)}>Pakai tanggal ini</button>
                </div>
              )}
              <div>
                <Label htmlFor="ci-reason">Kode alasan</Label>
                <Select id="ci-reason" value={reason} onChange={(e) => setReason(e.target.value as ReasonCode)} required>
                  <option value="">Pilih…</option>
                  {MANUAL_REASONS.map((c) => <option key={c} value={c}>{REASON_CODES[c]}</option>)}
                </Select>
              </div>
              <PersonNameField id="ci-person" value={person} onChange={setPerson} label="Nama Anda" />
              {needsApprover && <OtherPersonField id="ci-approver" label={`Penyetuju (di atas ${fmtNum(limit)} unit)`} value={approver} onChange={setApprover} notSameAs={person} />}
              {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
              <Button type="submit" size="lg" className="w-full" disabled={!ready}>{busy ? "Memeriksa…" : "Lanjut ke konfirmasi"}</Button>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Add stock to an empty bin from its row (0142): SKU, batch, expired, quantity, a reason
 *  and a name, posted as one positive adjustment through create_stock_in_bin — apply_movement
 *  creates the stock line. Same gating as Adjust: supervisor / admin (canAdjust), posted at
 *  once without a second person (the same decision as 0140 for this tab). */
function AddStockButton({ line }: { line: Line }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<"form" | "confirm">("form");
  const [person, setPerson] = usePersonName();
  const [sku, setSku] = useState("");
  const [batch, setBatch] = useState("");
  const [expiry, setExpiry] = useState("");
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState<ReasonCode | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState("");
  const shelfLife = useShelfLifeMonths(sku, open);
  const mismatch = expiryCheck(batch, expiry, shelfLife);
  const setBatchAndExpiry = (v: string) => {
    setBatch(v);
    const exp = expectedExpiry(v, shelfLife);
    if (exp) setExpiry(exp);
  };

  const n = Number(qty);
  const ready = sku.trim().length > 0 && Number.isInteger(n) && n > 0 && !!expiry && !!reason && person.trim().length >= 2;

  function review(e: React.FormEvent) {
    e.preventDefault(); setError(null);
    if (!ready || !reason) return;
    setSummary(`${line.bin_code} (kosong) → ${sku.trim().toUpperCase()} batch ${batch.trim().toUpperCase() || "–"} exp ${fmtDate(expiry)} · ${fmtNum(n)} karton · ${REASON_CODES[reason]}`);
    setStep("confirm");
  }

  async function commit() {
    if (!reason) return;
    setBusy(true); setError(null);
    try {
      const { error } = await createClient().rpc("create_stock_in_bin", {
        p_bin_code: line.bin_code, p_sku: sku.trim().toUpperCase(), p_batch: batch.trim().toUpperCase(),
        p_expiry: expiry, p_qty: n, p_reason_code: reason, p_note: REASON_CODES[reason], p_by_name: person,
      });
      if (error) { setError(error.message); setStep("form"); }
      else { router.refresh(); setOpen(false); }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Terjadi kesalahan");
      setStep("form");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) { setStep("form"); setError(null); setSku(""); setBatch(""); setExpiry(""); setQty(""); setReason(""); } }}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" className="h-7 px-2" title={`Tambah stok ${line.bin_code}`}>
          <Plus className="h-4 w-4" /><span className="sr-only">Tambah stok</span>
        </Button>
      </DialogTrigger>
      <DialogContent title={`Tambah stok ${line.bin_code}`} description="Bin kosong: isi SKU, batch, expired dan jumlah barang yang ada di bin sekarang.">
        <div className="space-y-4" onClick={(e) => e.stopPropagation()}>
          {step === "confirm" ? (
            <div className="space-y-4">
              <p className="rounded-md bg-plate/30 p-3 text-base">{summary}</p>
              {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" size="lg" onClick={() => { setError(null); setStep("form"); }}>Ubah</Button>
                <Button size="lg" onClick={commit} disabled={busy}>{busy ? "Menyimpan…" : "Konfirmasi"}</Button>
              </div>
            </div>
          ) : (
            <form onSubmit={review} className="space-y-4">
              <div className="rounded-md bg-steel-100 p-3 text-sm">
                <p>Bin <b>{line.bin_code}</b> · {LOC_LABEL[line.loc]} · status kosong</p>
                <p>Tercatat sebagai adjustment (riwayat mutasi dan Buku stok), bukan penerimaan dokumen.</p>
              </div>
              <div>
                <Label htmlFor="as-sku">SKU</Label>
                <Input id="as-sku" inputMode="numeric" value={sku} onChange={(e) => setSku(e.target.value)} required />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label htmlFor="as-batch">Batch</Label>
                  <Input id="as-batch" className="uppercase" value={batch} onChange={(e) => setBatchAndExpiry(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="as-exp">Expired</Label>
                  <Input id="as-exp" type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} required />
                </div>
              </div>
              {mismatch && (
                <div className="rounded-md bg-warn/15 p-2 text-sm">
                  Batch {batch.trim().toUpperCase()} → expired seharusnya <b>{fmtDate(mismatch.expected)}</b> ({MISMATCH_LABEL[mismatch.kind]}).{" "}
                  <button type="button" className="underline" onClick={() => setExpiry(mismatch.expected)}>Pakai tanggal ini</button>
                </div>
              )}
              <div>
                <Label htmlFor="as-qty">Jumlah (karton)</Label>
                <Input id="as-qty" type="number" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} required />
              </div>
              <div>
                <Label htmlFor="as-reason">Kode alasan</Label>
                <Select id="as-reason" value={reason} onChange={(e) => setReason(e.target.value as ReasonCode)} required>
                  <option value="">Pilih…</option>
                  {MANUAL_REASONS.map((c) => <option key={c} value={c}>{REASON_CODES[c]}</option>)}
                </Select>
              </div>
              <PersonNameField id="as-person" value={person} onChange={setPerson} label="Nama Anda" />
              {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
              <Button type="submit" size="lg" className="w-full" disabled={!ready}>Lanjut ke konfirmasi</Button>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function LineTable({ lines, compact, canAdjust }: { lines: Line[]; compact?: boolean; canAdjust?: boolean }) {
  return (
    <Table>
      <thead><tr>
        <Th>Bin</Th><Th>Lokasi</Th>{!compact && <><Th>SKU</Th><Th>Deskripsi</Th></>}<Th>Batch</Th><Th>Expired</Th><Th className="text-right">Qty</Th>
        <Th className="text-right">Dipesan</Th><Th className="text-right">Ditahan</Th><Th className="text-right">Tersedia</Th><Th>Wave</Th><Th>Terima</Th>{canAdjust && <Th className="w-20"><span className="sr-only">Actions</span></Th>}
      </tr></thead>
      <tbody>{lines.map((l, i) => (
        <tr key={i}>
          <Td><Link className="font-semibold underline" href={`/bin/${encodeURIComponent(l.bin_code)}`} onClick={(e) => e.stopPropagation()}>{l.bin_code}</Link>
            {l.bin_status === "blocked" && <span className="ml-1 text-xs text-bad">diblokir</span>}</Td>
          <Td className="text-xs">{LOC_LABEL[l.loc]}</Td>
          {!compact && <><Td className="font-semibold">{l.sku || "–"}</Td><Td className="text-xs">{l.empty ? "Kosong" : l.description}</Td></>}
          <Td>{l.batch_lot || "–"}</Td>
          <Td className="whitespace-nowrap text-xs">{l.empty ? "–" : <>{fmtDate(l.expiry_date)} <ExpiryBadge status={expiryStatus(l.expiry_date)} /></>}</Td>
          <Td className="text-right tabular">{fmtNum(Number(l.quantity))} <span className="text-xs text-steel-500">{l.uom}</span></Td>
          <Td className="text-right tabular">{l.reserved ? fmtNum(l.reserved) : "–"}{l.incoming ? <span className="block text-xs text-ok">+{fmtNum(l.incoming)} masuk</span> : null}</Td>
          <Td className={cn("text-right tabular", l.held > 0 && "text-warn")}>{l.held ? fmtNum(l.held) : "–"}{l.hold_reasons && <span className="block text-[11px]">{l.hold_reasons}</span>}</Td>
          <Td className="text-right font-semibold tabular">{fmtNum(l.available)}</Td>
          <Td className="text-xs">{l.waves.join(", ") || "–"}</Td>
          <Td className="whitespace-nowrap text-xs">{fmtDate(l.received_date)}</Td>
          {canAdjust && <Td className="flex items-center gap-1">{l.empty ? <AddStockButton line={l} /> : <><AdjustLineButton line={l} direct /><CorrectIdentityButton line={l} /></>}</Td>}
        </tr>
      ))}</tbody>
    </Table>
  );
}
