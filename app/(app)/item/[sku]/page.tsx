import Link from "next/link";
import { requirePage } from "@/lib/auth";
import { PageHeader } from "@/components/app/page-header";
import { PrintButton } from "@/components/app/print-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select } from "@/components/ui/input";
import { Table, Td, Th } from "@/components/ui/table";
import { loadItemReport } from "@/lib/item-history-data";
import { MOVEMENT_LABEL, fmtDay, shiftDay, validDay } from "@/lib/movement-view";
import { jakartaDate } from "@/lib/inventory-view";
import { jakartaDateTime, jakartaDay } from "@/lib/trace";
import { truckMismatch, type CardRow, type ItemAlert, type ItemReport } from "@/lib/item-history";
import { cn, fmtDate, fmtNum } from "@/lib/utils";

export const dynamic = "force-dynamic";
const PAGE = 100;
const TYPES = Object.keys(MOVEMENT_LABEL);
/** The card's quick ranges. The default is 90 days, so it is a chip here (Mutasi stops at 30). */
const RANGES = [
  { label: "Hari ini", days: 0 },
  { label: "7 hari", days: 6 },
  { label: "30 hari", days: 29 },
  { label: "90 hari", days: 89 },
] as const;

type SP = { from?: string; to?: string; jenis?: string; batch?: string; bin?: string; stok?: string; q?: string; all?: string; limit?: string };

/**
 * Riwayat barang: every transaction of one item, as a traceability record.
 *
 * Not a second ledger — a view over the append-only `movements` table, the same
 * rows Mutasi shows, joined to the paperwork that gives them a why: the receipt
 * and its transporter one step back, the shipment, its DO and the truck that
 * loaded it one step forward. Plus the one number an auditor checks first: does
 * received − shipped ± adjustments equal what is on the shelf.
 */
export default async function ItemHistoryPage({ params, searchParams }: { params: Promise<{ sku: string }>; searchParams: Promise<SP> }) {
  await requirePage("/item");
  const { sku: raw } = await params;
  const sku = decodeURIComponent(raw).trim();
  const sp = await searchParams;

  const today = jakartaDate();
  const all = sp.all === "1";
  const from = all ? undefined : validDay(sp.from) ?? shiftDay(today, 89);
  const to = all ? undefined : validDay(sp.to) ?? today;
  const period = all ? "seluruh riwayat" : `${fmtDay(from)} – ${fmtDay(to)}`;
  const limit = Math.max(PAGE, Number(sp.limit) || PAGE);

  let loaded: Awaited<ReturnType<typeof loadItemReport>> = null;
  let error: string | null = null;
  try {
    loaded = await loadItemReport(sku, { from, to, type: sp.jenis, batch: sp.batch, bin: sp.bin, stock: sp.stok === "1", q: sp.q }, period);
  } catch (e) { error = (e as Error).message; }

  const qs = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "limit") as [string, string][]).toString();
  const exportHref = `/api/item/${encodeURIComponent(sku)}/export${qs ? `?${qs}` : ""}`;

  if (!loaded) {
    return (
      <main>
        <PageHeader title="Riwayat barang" />
        <div className="p-4 lg:p-8">
          <div className="mx-auto max-w-lg rounded-lg border-2 border-bad bg-white p-5">
            <p className="font-mono text-2xl font-bold">{sku || "(tanpa SKU)"}</p>
            <h1 className="mt-2 text-lg font-semibold text-bad">{error ? "Riwayat tidak bisa dibaca" : "SKU tidak ditemukan"}</h1>
            <p className="mt-1 text-sm text-steel-700">{error ?? "Nomor ini belum ada di master item. Periksa nomor SKU, atau daftarkan dulu di Master item."}</p>
            <div className="mt-4 flex gap-2">
              <Button asChild size="lg" className="flex-1"><Link href="/inventory">Buka Inventory</Link></Button>
              <Button asChild size="lg" variant="outline"><Link href="/admin/items">Master item</Link></Button>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const { report } = loaded;
  const shown = report.card.slice(0, limit);
  const more = report.card.length - shown.length;
  const keep = (extra: Record<string, string>) => {
    const next = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "limit") as [string, string][]);
    for (const [k, v] of Object.entries(extra)) { if (v) next.set(k, v); else next.delete(k); }
    return `/item/${encodeURIComponent(sku)}${next.size ? `?${next}` : ""}`;
  };

  return (
    <main>
      <PageHeader title="Riwayat barang">
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline"><a href={exportHref}>Unduh Excel</a></Button>
          <PrintButton />
        </div>
      </PageHeader>

      <div className="space-y-4 p-4 lg:p-8">
        <Identity report={report} />

        <Balance report={report} />

        {report.alerts.length > 0 && (
          <Card>
            <CardHeader><CardTitle>Yang perlu diperhatikan</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              {report.alerts.map((a) => <Alert key={a.text} alert={a} />)}
            </CardContent>
          </Card>
        )}

        <form className="grid grid-cols-2 gap-3 rounded-lg border border-steel-100 bg-white p-4 md:grid-cols-4 xl:grid-cols-7">
          <input type="hidden" name="all" value={all ? "1" : ""} />
          <div><Label htmlFor="from">Dari</Label><Input id="from" name="from" type="date" defaultValue={from} disabled={all} /></div>
          <div><Label htmlFor="to">Sampai</Label><Input id="to" name="to" type="date" defaultValue={to} disabled={all} /></div>
          <div><Label htmlFor="jenis">Jenis</Label><Select id="jenis" name="jenis" defaultValue={sp.jenis ?? ""}><option value="">Semua</option>{TYPES.map((t) => <option key={t} value={t}>{MOVEMENT_LABEL[t]}</option>)}</Select></div>
          <div><Label htmlFor="batch">Batch</Label><Input id="batch" name="batch" defaultValue={sp.batch} placeholder="semua" autoComplete="off" /></div>
          <div><Label htmlFor="bin">Bin</Label><Input id="bin" name="bin" defaultValue={sp.bin} placeholder="semua" autoComplete="off" /></div>
          <div><Label htmlFor="q">Cari</Label><Input id="q" name="q" defaultValue={sp.q} placeholder="catatan, petugas, DO" autoComplete="off" /></div>
          <div className="flex items-end gap-2">
            <Button type="submit" className="flex-1">Terapkan</Button>
            <Button asChild variant="ghost"><Link href={`/item/${encodeURIComponent(sku)}`}>Reset</Link></Button>
          </div>
          <label className="col-span-2 flex items-center gap-2 text-sm md:col-span-4 xl:col-span-7">
            <input type="checkbox" name="stok" value="1" defaultChecked={sp.stok === "1"} className="h-4 w-4" />
            Hanya mutasi yang mengubah stok (sembunyikan pindah bin)
          </label>
        </form>

        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-steel-500">Rentang cepat:</span>
          {RANGES.map((r) => {
            const end = today, start = shiftDay(end, r.days);
            const active = !all && from === start && to === end;
            return (
              <Link key={r.label} href={keep({ from: start, to: end, all: "" })} aria-current={active ? "true" : undefined}
                className={cn("rounded-full border px-3 py-1", active ? "border-steel bg-steel text-white" : "border-steel-300 bg-white hover:bg-steel-100")}>{r.label}</Link>
            );
          })}
          <Link href={keep({ all: all ? "" : "1", from: "", to: "" })} aria-current={all ? "true" : undefined}
            className={cn("rounded-full border px-3 py-1", all ? "border-steel bg-steel text-white" : "border-steel-300 bg-white hover:bg-steel-100")}>Semua</Link>
          <span className="text-xs text-steel-500">Filter hanya untuk kartu stok. Ringkasan, masuk, keluar dan batch selalu seluruh riwayat.</span>
        </div>

        <StockCard rows={shown} more={more} nextHref={keep({ limit: String(limit + PAGE) })} period={period} opening={report.openingInView} uom={report.item.uom} total={report.card.length} />

        <OneUp report={report} />
        <OneDown report={report} />
        <Batches report={report} />

        <p className="text-xs text-steel-500">
          Buku mutasi bersifat append-only: baris tidak pernah diubah atau dihapus, koreksi adalah baris baru. Dicetak {report.printedAt}.
        </p>
      </div>
    </main>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-steel-100 p-3">
      <dt className="text-xs text-steel-500">{label}</dt>
      <dd className={cn("font-cond text-xl font-semibold tabular", tone)}>{value}{sub && <span className="ml-1 text-xs font-normal text-steel-500">{sub}</span>}</dd>
    </div>
  );
}

function Identity({ report }: { report: ItemReport }) {
  const { item, header } = report;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <CardTitle className="font-mono">{item.sku}</CardTitle>
            <p className="text-sm text-steel-600">{item.description}</p>
          </div>
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Badge>UOM {item.uom ?? "–"}</Badge>
            <Badge>UPP {fmtNum(item.upp)}</Badge>
            <Badge>{item.volume_l ? `${fmtNum(item.volume_l)} L/unit` : "volume –"}</Badge>
            <Badge>Kelas {item.abc_class ?? "–"}</Badge>
            <Badge>Umur simpan {item.shelf_life_months ?? "–"} bln</Badge>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-8">
          <Stat label="Stok sekarang" value={fmtNum(header.onHand)} sub={item.uom ?? ""} />
          <Stat label="Palet setara" value={fmtNum(header.pallets, 1)} />
          <Stat label="Volume" value={header.litres === null ? "–" : fmtNum(header.litres)} sub="L" />
          <Stat label="Dipesan wave" value={fmtNum(header.reserved)} />
          <Stat label="Ditahan" value={fmtNum(header.held)} tone={header.held > 0 ? "text-warn" : undefined} />
          <Stat label="Tersedia" value={fmtNum(header.available)} tone={header.available === 0 && header.onHand > 0 ? "text-bad" : undefined} />
          <Stat label="Bin · batch" value={`${fmtNum(header.bins)} · ${fmtNum(header.batches)}`} />
          <Stat label="Expired terdekat" value={header.earliest ? fmtDate(header.earliest) : "–"} />
        </dl>
      </CardContent>
    </Card>
  );
}

function Balance({ report }: { report: ItemReport }) {
  const b = report.balance;
  const rows: [string, number, boolean?][] = [
    ["Saldo awal (impor/opening)", b.opening],
    ["Diterima", b.received],
    ["Dikirim", -b.shipped],
    ["Penyesuaian", b.adjusted],
    ["Saldo menurut riwayat", b.ledger, true],
    ["Stok fisik sekarang", b.onHand, true],
    ["Selisih", b.gap, true],
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Neraca (mass balance)</CardTitle>
        <p className="mt-0.5 text-sm text-steel-500">Diterima − dikirim ± penyesuaian harus sama dengan stok di rak. Selisih ditampilkan apa adanya, tidak diratakan.</p>
      </CardHeader>
      <CardContent className="grid gap-4 lg:grid-cols-2">
        <Table>
          <thead><tr><Th>Keterangan</Th><Th className="text-right">Qty</Th></tr></thead>
          <tbody>{rows.map(([label, qty, strong]) => (
            <tr key={label} className={cn(strong && "font-semibold", label === "Selisih" && qty !== 0 && "text-warn")}>
              <Td>{label}</Td>
              <Td className="text-right tabular">{qty > 0 ? "+" : ""}{fmtNum(qty)}</Td>
            </tr>
          ))}</tbody>
        </Table>
        <div className="space-y-2 text-sm text-steel-600">
          <p><b>{fmtNum(b.moves)}</b> mutasi tercatat{b.first ? `, ${jakartaDateTime(b.first)} sampai ${jakartaDateTime(b.last)}` : ""}.</p>
          <p>Kartu stok di bawah menampilkan <b>{report.period}</b>{report.openingInView !== 0 && <> , mulai dari saldo <b>{fmtNum(report.openingInView)}</b></>}.</p>
          {b.gap !== 0 && <p className="text-warn">Selisih {b.gap > 0 ? "+" : ""}{fmtNum(b.gap)}: sebagian riwayat mungkin tercatat dengan SKU lain, atau stok masuk lewat impor sebelum riwayat ini dimulai.</p>}
        </div>
      </CardContent>
    </Card>
  );
}

function Alert({ alert }: { alert: ItemAlert }) {
  const tone = alert.tone === "bad" ? "border-bad/40 bg-bad/5 text-bad" : alert.tone === "warn" ? "border-warn/50 bg-warn/10 text-steel-800" : "border-steel-200 bg-paper text-steel-700";
  return <p className={cn("rounded-md border px-3 py-2 text-sm", tone)}>{alert.text}</p>;
}

function MoveBadge({ row }: { row: CardRow }) {
  const tone = row.delta > 0 ? "bg-ok/15 text-ok" : row.delta < 0 ? "bg-bad/10 text-bad" : "bg-steel-100 text-steel-600";
  return <Badge className={tone}>{row.label}</Badge>;
}

function Qty({ row, uom }: { row: CardRow; uom: string | null }) {
  const text = row.delta === 0 ? fmtNum(row.quantity) : `${row.delta > 0 ? "+" : "−"}${fmtNum(Math.abs(row.delta))}`;
  return <span className={cn("font-semibold", row.delta > 0 ? "text-ok" : row.delta < 0 ? "text-bad" : "text-steel-500")}>{text} <span className="text-xs font-normal text-steel-500">{uom}</span></span>;
}

function BinRoute({ row }: { row: CardRow }) {
  return <span className="whitespace-nowrap font-mono text-xs">{row.from_bin ?? "–"} → {row.to_bin ?? "–"}</span>;
}

function StockCard({ rows, more, nextHref, period, opening, uom, total }: { rows: CardRow[]; more: number; nextHref: string; period: string; opening: number; uom: string | null; total: number }) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <CardTitle>Kartu stok</CardTitle>
          <span className="text-sm text-steel-500">{fmtNum(total)} baris · {period}</span>
        </div>
        <p className="mt-0.5 text-sm text-steel-500">Terbaru di atas, saldo berjalan dihitung dari seluruh riwayat{opening !== 0 ? ` (saldo masuk periode ini ${fmtNum(opening)})` : ""}.</p>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-steel-500">Tidak ada mutasi untuk filter ini.</p>
        ) : (
          <>
            <div className="hidden md:block">
              <Table sticky>
                <thead><tr>
                  <Th>Waktu</Th><Th>Jenis</Th><Th className="text-right">Qty</Th><Th className="text-right">Saldo</Th><Th>Dari → ke</Th>
                  <Th>Batch · expired</Th><Th>Shipment · wave</Th><Th>Truk · tujuan</Th><Th>Petugas · catatan</Th>
                </tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r.id} className="hover:bg-paper">
                    <Td className="whitespace-nowrap text-xs">{jakartaDateTime(r.created_at)}{r.wave_date && r.wave_date !== jakartaDay(r.created_at) && <div className="text-steel-500">hari bisnis {fmtDate(r.wave_date)}</div>}</Td>
                    <Td><MoveBadge row={r} /></Td>
                    <Td className="whitespace-nowrap text-right"><Qty row={r} uom={uom} /></Td>
                    <Td className="text-right tabular">{fmtNum(r.balance)}</Td>
                    <Td><BinRoute row={r} /></Td>
                    <Td className="text-xs">{r.batch_lot || "(tanpa batch)"}<div className="text-steel-500">{r.expiry_date ? fmtDate(r.expiry_date) : "–"}</div></Td>
                    <Td className="text-xs">{r.shipment ?? "–"}{r.wave_no && <div className="text-steel-500">NO {r.wave_no}</div>}</Td>
                    <Td className="text-xs">{r.truck ?? "–"}{r.destination && <div className="text-steel-500">{r.destination}</div>}</Td>
                    <Td className="text-xs">{r.by_name ?? r.user ?? "sistem"}{r.note && <div className="text-steel-500">{r.note}</div>}</Td>
                  </tr>
                ))}</tbody>
              </Table>
            </div>
            <ul className="space-y-2 md:hidden">
              {rows.map((r) => (
                <li key={r.id} className="rounded-lg border border-steel-100 p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <MoveBadge row={r} />
                    <span className="text-xs text-steel-500">{jakartaDateTime(r.created_at)}</span>
                  </div>
                  <div className="mt-2 flex items-baseline justify-between gap-2">
                    <span><Qty row={r} uom={uom} /></span>
                    <span className="text-xs text-steel-500">saldo <b className="tabular">{fmtNum(r.balance)}</b></span>
                  </div>
                  <div className="mt-1"><BinRoute row={r} /></div>
                  <div className="text-xs text-steel-500">Batch {r.batch_lot || "–"} · exp {r.expiry_date ? fmtDate(r.expiry_date) : "–"}</div>
                  {(r.shipment || r.truck) && <div className="mt-1 text-xs">{r.shipment ?? ""}{r.wave_no && ` · NO ${r.wave_no}`}{r.truck && ` · ${r.truck}`}</div>}
                  {r.note && <div className="mt-1 text-xs">{r.note}</div>}
                  <div className="mt-1 text-xs text-steel-500">{r.by_name ?? r.user ?? "sistem"}</div>
                </li>
              ))}
            </ul>
            {more > 0 && <Button asChild variant="outline" className="mt-3"><Link href={nextHref}>Tampilkan {fmtNum(Math.min(more, PAGE))} baris lagi ({fmtNum(more)} tersisa)</Link></Button>}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function OneUp({ report }: { report: ItemReport }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Masuk — satu langkah ke belakang</CardTitle>
        <p className="mt-0.5 text-sm text-steel-500">Dari siapa barang datang: dokumen, transporter, container dan slot waktunya.</p>
      </CardHeader>
      <CardContent>
        {report.ups.length === 0 ? <p className="text-sm text-steel-500">Tidak ada penerimaan tercatat.</p> : (
          <Table sticky>
            <thead><tr>
              <Th>Tanggal</Th><Th>Dokumen</Th><Th>Transporter</Th><Th>Container · seal</Th><Th>Slot</Th>
              <Th className="text-right">Qty</Th><Th className="text-right">Rencana</Th><Th>Batch</Th><Th>Bin</Th><Th>Diperiksa · diposting</Th>
            </tr></thead>
            <tbody>{report.ups.map((u) => (
              <tr key={u.key} className="hover:bg-paper">
                <Td className="whitespace-nowrap text-xs">{fmtDate(u.date)}</Td>
                <Td className="text-xs">{u.doc_no ?? <span className="text-steel-500">(tanpa dokumen)</span>}{u.shipment_no && <div className="text-steel-500">{u.shipment_no}</div>}</Td>
                <Td className="text-xs">{u.transporter ?? "–"}</Td>
                <Td className="font-mono text-xs">{u.container_no ?? "–"}{u.seal_no && <div className="text-steel-500">{u.seal_no}</div>}</Td>
                <Td className="text-xs">{u.slot_time ?? "–"}</Td>
                <Td className="text-right font-semibold tabular">{fmtNum(u.qty)}</Td>
                <Td className={cn("text-right text-xs tabular", u.planned !== null && u.planned !== u.qty && "text-warn")}>{u.planned === null ? "–" : fmtNum(u.planned)}{u.planned !== null && u.planned !== u.qty && <div>{u.qty - u.planned > 0 ? "+" : ""}{fmtNum(u.qty - u.planned)}</div>}</Td>
                <Td className="font-mono text-xs">{u.batches.join(", ") || "–"}</Td>
                <Td className="font-mono text-xs">{u.bins.join(", ") || "–"}</Td>
                <Td className="text-xs">{u.checked_by_name ?? "–"}{u.posted_by_name && <div className="text-steel-500">{u.posted_by_name}</div>}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function OneDown({ report }: { report: ItemReport }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Keluar — satu langkah ke depan</CardTitle>
        <p className="mt-0.5 text-sm text-steel-500">Ke siapa barang pergi: shipment, nomor DO, tujuan, truk rencana dan truk yang benar-benar memuat.</p>
      </CardHeader>
      <CardContent>
        {report.downs.length === 0 ? <p className="text-sm text-steel-500">Tidak ada pengiriman tercatat.</p> : (
          <Table sticky>
            <thead><tr>
              <Th>Tanggal</Th><Th>Shipment</Th><Th>No DO</Th><Th>Wave</Th><Th>Tujuan</Th>
              <Th>Truk rencana</Th><Th>Truk muat</Th><Th className="text-right">Qty</Th><Th>Batch</Th><Th>Bin</Th>
            </tr></thead>
            <tbody>{report.downs.map((d) => (
              <tr key={d.shipment} className="hover:bg-paper">
                <Td className="whitespace-nowrap text-xs">{fmtDate(d.date)}</Td>
                <Td className="font-semibold">{d.shipment}</Td>
                <Td className="text-xs">{d.orders.join(", ") || "–"}</Td>
                <Td className="text-xs">{d.wave ? `NO ${d.wave}` : "–"}</Td>
                <Td className="text-xs">{d.destination || "–"}</Td>
                <Td className="text-xs">{d.truck_plan ?? "–"}</Td>
                <Td className={cn("text-xs", truckMismatch(d.truck_plan, d.truck_load) && "text-warn")}>
                  {d.truck_load ?? "–"}
                  {truckMismatch(d.truck_plan, d.truck_load) && <div className="font-semibold">beda dengan rencana</div>}
                  {d.loaded_by && <div className="text-steel-500">{d.loaded_by}{d.loaded_at && ` · ${jakartaDateTime(d.loaded_at)}`}</div>}
                </Td>
                <Td className="text-right font-semibold tabular">{fmtNum(d.qty)}</Td>
                <Td className="font-mono text-xs">{d.batches.join(", ") || "–"}</Td>
                <Td className="font-mono text-xs">{d.bins.join(", ") || "–"}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function Batches({ report }: { report: ItemReport }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Tangga batch</CardTitle>
        <p className="mt-0.5 text-sm text-steel-500">Satu baris per batch + expired. Satu batch dengan dua tanggal expired tetap dua baris: dua identitas stok.</p>
      </CardHeader>
      <CardContent>
        {report.batches.length === 0 ? <p className="text-sm text-steel-500">Tidak ada batch tercatat.</p> : (
          <Table sticky>
            <thead><tr>
              <Th>Batch</Th><Th>Expired</Th><Th className="text-right">Sisa hari</Th><Th className="text-right">Masuk</Th>
              <Th className="text-right">Keluar</Th><Th className="text-right">Penyesuaian</Th><Th className="text-right">Saldo riwayat</Th>
              <Th className="text-right">Di gudang</Th><Th>Bin</Th><Th>Mutasi terakhir</Th>
            </tr></thead>
            <tbody>{report.batches.map((b) => (
              <tr key={`${b.batch}|${b.expiry ?? ""}`} className="hover:bg-paper">
                <Td className="font-mono font-semibold">{b.batch || "(tanpa batch)"}</Td>
                <Td className="whitespace-nowrap text-xs">{b.expiry ? fmtDate(b.expiry) : "–"}</Td>
                <Td className={cn("text-right tabular", b.days !== null && b.days < 0 && "text-bad", b.days !== null && b.days >= 0 && b.days <= 90 && "text-warn")}>{b.days ?? "–"}</Td>
                <Td className="text-right tabular">{fmtNum(b.received)}</Td>
                <Td className="text-right tabular">{fmtNum(b.shipped)}</Td>
                <Td className="text-right tabular">{b.adjusted > 0 ? "+" : ""}{fmtNum(b.adjusted)}</Td>
                <Td className="text-right font-semibold tabular">{fmtNum(b.left)}</Td>
                <Td className={cn("text-right font-semibold tabular", b.on_hand === 0 && "text-steel-500")}>{fmtNum(b.on_hand)}</Td>
                <Td className="font-mono text-xs">{b.bins.join(", ") || "–"}</Td>
                <Td className="whitespace-nowrap text-xs">{b.last ? jakartaDateTime(b.last) : "–"}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
