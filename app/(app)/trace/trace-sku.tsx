"use client";
import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Check, ClipboardCopy, Download, FileUp, ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/input";
import { Table, Td, Th } from "@/components/ui/table";
import { fetchAll } from "@/lib/fetch-all";
import { parsePolicy } from "@/lib/inventory-control";
import { jakartaDate } from "@/lib/inventory-view";
import { summaryTotal, type SummaryRow } from "@/lib/near-expired";
import { createClient } from "@/lib/supabase/client";
import {
  buildSkuReport, parseSkuRequest, skuReplyTsv, skuReportSheets, skuReportTotals, skuSummaryRows,
  type SkuItem, type SkuReportRow, type SkuStock,
} from "@/lib/trace-sku";
import { cn, fmtDate, fmtNum } from "@/lib/utils";
import { traceHref } from "./trace-client";

const MAX_SKUS = 500;
const signed = (v: number) => `${v > 0 ? "+" : ""}${fmtNum(v)}`;
const rowKey = (r: SummaryRow) => `${r.item}|${r.Batch}|${r["Expired Date"]}|${r["GR date"]}`;

/**
 * Daftar batch per SKU: paste a request (an e-mail table, rows from Excel, or
 * a plain list of material numbers) or upload it as a file, and get the same
 * "summary near expired" the Shell workbook prints: item, description, batch,
 * expiry, GR date, both aging columns and the stock, with a Grand Total.
 * Reads only; nothing is posted.
 */
export function SkuBatchReport() {
  const [text, setText] = useState("");
  const [rows, setRows] = useState<SkuReportRow[] | null>(null);
  const [asOf, setAsOf] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const today = jakartaDate();
  const requests = useMemo(() => parseSkuRequest(text), [text]);
  const quoted = requests.filter((r) => r.sap !== null).length;

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try {
      let content: string;
      if (/\.(xlsx|xlsm|xls)$/i.test(file.name)) {
        // Loaded on use: the Excel library (~140 kB) is not part of the page.
        const XLSX = await import("xlsx");
        const book = XLSX.read(await file.arrayBuffer(), { type: "array" });
        // Raw values: a material number or a stock figure must not arrive as "5.5E+08" or "3,474.00".
        content = book.SheetNames.map((n) => XLSX.utils.sheet_to_csv(book.Sheets[n], { FS: "\t", rawNumbers: true })).join("\n");
      } else {
        content = await file.text();
      }
      if (parseSkuRequest(content).length === 0) { setError(`Tidak ada nomor material (9 angka) di ${file.name}.`); return; }
      setText(content); setFileName(file.name); setRows(null);
    } catch (err) { setError(`File tidak bisa dibaca: ${(err as Error).message}`); }
  }

  async function run() {
    if (requests.length === 0) return;
    if (requests.length > MAX_SKUS) { setError(`Terlalu banyak material (${fmtNum(requests.length)}). Paling banyak ${MAX_SKUS} sekali cek.`); return; }
    setBusy(true); setError(null);
    try {
      const db = createClient();
      const skus = requests.map((r) => r.sku);
      // .in() goes into the URL: ask in groups so a long list stays within its length.
      const groups: string[][] = [];
      for (let i = 0; i < skus.length; i += 100) groups.push(skus.slice(i, i + 100));
      const [stock, items, policyRes] = await Promise.all([
        Promise.all(groups.map((g) => fetchAll<SkuStock>((a, b) => db.from("inventory_detail")
          .select("bin_code, zone, sku, description, uom, batch_lot, quantity, expiry_date, received_date, days_remaining, held")
          .in("sku", g).gt("quantity", 0).order("id").range(a, b)))).then((x) => x.flat()),
        Promise.all(groups.map((g) => fetchAll<SkuItem>((a, b) => db.from("items")
          .select("sku, description, uom, shelf_life_months").in("sku", g).order("sku").range(a, b)))).then((x) => x.flat()),
        db.rpc("inventory_policy"),
      ]);
      setRows(buildSkuReport(requests, stock, items, parsePolicy(policyRes.data).default_shelf_life_months));
      setAsOf(new Date().toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }));
    } catch (err) { setError(`Stok tidak bisa dibaca: ${(err as Error).message}`); }
    finally { setBusy(false); }
  }

  async function excel() {
    if (!rows) return;
    const { downloadSummaryWorkbook } = await import("@/lib/summary-workbook");
    const sheets = skuReportSheets(rows, today);
    await downloadSummaryWorkbook(sheets.summary, `summary_near_expired_${today}.xlsx`, sheets.extra);
  }
  async function copy() {
    if (!rows) return;
    try { await navigator.clipboard.writeText(skuReplyTsv(rows, today)); setCopied(true); setTimeout(() => setCopied(false), 2500); }
    catch { setError("Tidak bisa menyalin ke clipboard di perangkat ini. Pakai Unduh Excel."); }
  }

  const totals = rows ? skuReportTotals(rows) : null;
  const summary = useMemo(() => (rows ? skuSummaryRows(rows, today) : []), [rows, today]);
  const diffBySku = useMemo(() => new Map((rows ?? []).map((r) => [r.sku, r.diff])), [rows]);
  // A filtered view: keep the lines of the materials whose stock differs from the request.
  const shown = onlyDiff
    ? summary.filter((r) => { const d = diffBySku.get(r.item); return d !== null && d !== undefined && d !== 0; })
    : summary;
  const shownTotal = summaryTotal(shown);
  const byItem = new Map<string, SummaryRow[]>();
  for (const r of shown) (byItem.get(r.item) ?? byItem.set(r.item, []).get(r.item)!).push(r);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-steel-100 bg-white p-4">
        <Label htmlFor="sku-req">Tempel permintaan (isi e-mail, baris dari Excel, atau daftar nomor material)</Label>
        <textarea id="sku-req" value={text} onChange={(e) => { setText(e.target.value); setFileName(null); setRows(null); }}
          rows={7} spellCheck={false} placeholder={"550058593\tAdv4TAX515W40SLMA2_12*0.8L_A04W\tAdvance\t3,474\n550058592\tAdv4TAX515W40SLMA2_12*1L_A04W\tAdvance\t3,595\n…"}
          className="block w-full rounded-md border border-steel-300 bg-white px-3 py-2 font-mono text-xs placeholder:text-steel-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ckb" />
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button onClick={() => void run()} disabled={busy || requests.length === 0}>
            <ListChecks className="h-4 w-4" />{busy ? "Membaca stok…" : "Buat daftar batch"}
          </Button>
          <input ref={fileRef} type="file" accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt" className="hidden" onChange={(e) => void onFile(e)} />
          <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}><FileUp className="h-4 w-4" />Unggah file</Button>
          {text && <Button type="button" variant="ghost" onClick={() => { setText(""); setRows(null); setFileName(null); setError(null); }}>Kosongkan</Button>}
          <span className="text-sm text-steel-500" aria-live="polite">
            {requests.length === 0
              ? (text.trim() ? "Belum ada nomor material (9 angka) yang terbaca." : "Tidak perlu membuat file: tempel saja isi e-mailnya.")
              : <>Terbaca <b className="text-steel">{fmtNum(requests.length)} material</b>{quoted > 0 ? `, ${fmtNum(quoted)} dengan angka stok` : ", tanpa angka stok"}{fileName ? ` dari ${fileName}` : ""}.</>}
          </span>
        </div>
        <p className="mt-2 text-xs text-steel-500">Yang dibaca: nomor material 9 angka, nama produk di sebelahnya, dan angka stok pertama sesudahnya (mis. kolom Stock I003). Baris lain diabaikan.</p>
      </div>

      {error && <p role="alert" className="rounded-lg border border-bad/40 bg-bad/5 p-3 text-sm text-bad">{error}</p>}

      {rows && totals && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Tile label="Material diminta" value={fmtNum(totals.skus)} sub={totals.unknown ? `${fmtNum(totals.unknown)} tidak ada di master item` : "semua dikenal"} tone={totals.unknown ? "warn" : undefined} />
            <Tile label="Ada stok" value={fmtNum(totals.withStock)} sub={`${fmtNum(totals.skus - totals.withStock)} tanpa stok`} />
            <Tile label="Batch" value={fmtNum(totals.batches)} sub="batch + expired + GR" />
            <Tile label="Stok WMS" value={fmtNum(totals.wms)} sub={`per ${asOf}`} />
            <Tile label="Stok di permintaan" value={totals.sap === null ? "–" : fmtNum(totals.sap)} sub={totals.sap === null ? "permintaan tanpa angka stok" : "jumlah yang dikutip"} />
            <Tile label="Selisih (WMS − permintaan)" value={totals.diff === null ? "–" : signed(totals.diff)}
              sub={totals.diff === null ? "tidak dibandingkan" : totals.differing ? `${fmtNum(totals.differing)} material berbeda` : "semua cocok"}
              tone={totals.differing ? "warn" : undefined} />
          </div>

          <div className="rounded-lg border border-steel-100 bg-white p-4">
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <h2 className="font-cond text-lg font-semibold">Summary near expired · batch, tanggal dan umur stok</h2>
              {totals.sap !== null && (
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />Hanya yang berbeda dari permintaan</label>
              )}
              <div className="ml-auto flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => void copy()}>{copied ? <Check className="h-4 w-4 text-ok" /> : <ClipboardCopy className="h-4 w-4" />}{copied ? "Tersalin" : "Salin tabel"}</Button>
                <Button variant="accent" onClick={() => void excel()}><Download className="h-4 w-4" />Unduh Excel</Button>
              </div>
            </div>

            {shown.length === 0 ? <p className="text-sm text-steel-500">{onlyDiff ? "Tidak ada material yang berbeda dari permintaan." : "Tidak ada stok di gudang untuk material yang diminta."}</p> : (
              <>
                <div className="space-y-3 md:hidden">
                  {[...byItem.entries()].map(([item, lines]) => (
                    <div key={item} className="rounded-lg border border-steel-100">
                      <div className="flex items-start justify-between gap-2 border-b border-steel-100 bg-paper p-3">
                        <div><div className="font-semibold">{item}</div><div className="text-xs text-steel-500">{lines[0].Description || "–"}</div></div>
                        <div className="text-right font-cond text-xl font-semibold tabular">{fmtNum(lines.reduce((s, l) => s + l.Total, 0))}</div>
                      </div>
                      {lines.map((r) => (
                        <div key={rowKey(r)} className="border-b border-steel-100 p-3 text-sm last:border-b-0">
                          <div className="flex items-start justify-between gap-2">
                            <span className="font-mono font-semibold text-ckb">{r.Batch ? <Link className="underline" href={traceHref(r.Batch, item)}>{r.Batch}</Link> : "(tanpa batch)"}</span>
                            <span className="font-semibold tabular">{fmtNum(r.Total)}</span>
                          </div>
                          <div className="mt-1 text-xs">Expired <b>{fmtDate(r["Expired Date"])}</b> · GR <b>{fmtDate(r["GR date"])}</b></div>
                          <div className="mt-0.5 text-xs text-steel-500">Aging Expired: {r["Aging Expired"] || "–"} · Aging day: {r["Aging day"] || "–"}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                  <div className="flex items-center justify-between rounded-lg border border-steel-100 bg-paper p-3 font-semibold">
                    <span>Grand Total</span><span className="tabular">{fmtNum(shownTotal)}</span>
                  </div>
                </div>

                <div className="hidden md:block">
                  <Table sticky>
                    <thead><tr>
                      <Th>item</Th><Th>Description</Th><Th>Batch</Th><Th>Expired Date</Th><Th>GR date</Th>
                      <Th>Aging Expired</Th><Th>Aging day</Th><Th className="text-right">Total</Th>
                    </tr></thead>
                    <tbody>{shown.map((r) => (
                      <tr key={rowKey(r)} className="hover:bg-paper">
                        <Td className="font-semibold tabular">{r.item}</Td>
                        <Td className="max-w-64 text-xs">{r.Description}</Td>
                        <Td className="font-mono text-xs">{r.Batch ? <Link className="font-semibold text-ckb underline" href={traceHref(r.Batch, r.item)} title="Lacak batch ini">{r.Batch}</Link> : <span className="text-steel-500">(tanpa batch)</span>}</Td>
                        <Td className="whitespace-nowrap text-xs">{fmtDate(r["Expired Date"])}</Td>
                        <Td className="whitespace-nowrap text-xs">{fmtDate(r["GR date"])}</Td>
                        <Td className="whitespace-nowrap text-xs">{r["Aging Expired"] || "–"}</Td>
                        <Td className="whitespace-nowrap text-xs">{r["Aging day"] || "–"}</Td>
                        <Td className="text-right tabular">{fmtNum(r.Total)}</Td>
                      </tr>
                    ))}</tbody>
                    <tfoot><tr className="border-t-2 border-steel-100 bg-paper font-semibold">
                      <Td colSpan={7}>Grand Total</Td>
                      <Td className="text-right tabular">{fmtNum(shownTotal)}</Td>
                    </tr></tfoot>
                  </Table>
                </div>
              </>
            )}
            <p className="mt-3 text-xs text-steel-500">
              Kolom dan umur mengikuti file <span className="font-mono">summary near expired</span>: Aging Expired = hari ini sampai expired, Aging day = GR date sampai hari ini.
              Stok WMS mencakup semua lokasi (rak, staging, karantina). Excel berisi sheet yang sama, lalu ringkasan per material dan rincian per bin.
            </p>
          </div>
        </>
      )}
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "warn" }) {
  return (
    <div className={cn("rounded-lg border bg-white p-3", tone === "warn" ? "border-warn/60" : "border-steel-100")}>
      <div className="text-xs text-steel-500">{label}</div>
      <div className="mt-1 font-cond text-2xl font-semibold tabular">{value}</div>
      <div className="mt-0.5 text-xs text-steel-500">{sub}</div>
    </div>
  );
}
