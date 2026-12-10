"use client";
import { Fragment, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, CheckCircle2, ClipboardCheck } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { ItemScanInput } from "@/components/app/item-scan-input";
import { PersonNameField, usePersonName } from "@/components/app/person-name";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { Table, Td, Th } from "@/components/ui/table";
import { cn, fmtDate, fmtDateTime, fmtNum } from "@/lib/utils";
import { CountBinHero } from "@/components/audit/count-bin-hero";
import { BIN_STATE_LABEL, BIN_STATE_TONE, RACK_STATE_LABEL, RACK_STATE_TONE, type RackBin, type RackSummary } from "./rack-data";
import { DoLine } from "./do-line";

type SaveResult = { result: "OK" | "MISMATCH"; system: number; counted: number; diff: number; lines: number; found_sku: string | null };
const key = (b: RackBin) => `${b.bin_code}|${b.sku}`;
/** Rack number of a bin (CA17C01 -> CA17); anything else is its own group. */
const rackOf = (bin: string) => (/^[A-Z]{2}\d{2}[A-Z]\d{2}$/.test(bin) ? bin.slice(0, 4) : bin);

/**
 * One rack (aisle) on a date: its picked bins in walking order. The checker
 * counts what is left of the SKU in each bin, blind (0025); an OK count goes
 * straight on to the next bin still to count.
 */
type RackRpc = "record_rack_audit" | "record_sheet_rack_audit";

/** `rpc`: the count against the system (0025) or against the WMS file (0030). */
export function RackAudit({ zone, date, bins, summary, rpc = "record_rack_audit", backHref = `/audit/picking?date=${date}`, canCorrect = false, groupByRack = false }: {
  zone: string; date: string; bins: RackBin[]; summary: RackSummary; rpc?: RackRpc; backHref?: string;
  /** supervisor / admin: a counted bin can be counted again (Ubah, 0032) */
  canCorrect?: boolean;
  /** bins come sorted by code: put a header row above each rack number (CA17, CA18 …) */
  groupByRack?: boolean;
}) {
  const router = useRouter();
  const [checker, setChecker] = usePersonName();
  const [open, setOpen] = useState<{ bin: RackBin; flash?: string; correct?: boolean } | null>(null);
  const [saved, setSaved] = useState<Set<string>>(new Set());
  // The bin the count walk is standing on: the table marks it and reopening
  // "Hitung satu per satu" resumes there instead of restarting at the first.
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  // Salah opens the count; nothing is recorded until the count is saved. A dialog closed before
  // that leaves the row saying so, instead of looking as if Salah had stuck.
  const [unsaved, setUnsaved] = useState<Set<string>>(new Set());
  // 0164: a bin the checker cannot count now is put On hold for the inventory team; the walk skips it.
  const [holdFor, setHoldFor] = useState<RackBin | null>(null);
  const [releaseFor, setReleaseFor] = useState<RackBin | null>(null);
  const todo = bins.filter((b) => b.countable && b.state !== "HOLD" && !saved.has(key(b)));
  /** Position of a bin in the still-to-count list, "Bin i dari N" — null when it is not part of a walk (already counted, or a Ubah dialog). */
  const walkProgress = (b: RackBin) => {
    const i = todo.findIndex((x) => key(x) === key(b));
    return i < 0 ? null : `Bin ${fmtNum(i + 1)} dari ${fmtNum(todo.length)}`;
  };

  /** ✓ Sesuai: what is left in the bin matches the system, so every line of the bin passes. */
  async function confirm(b: RackBin) {
    const k = key(b);
    if (checker.trim().length < 2) return setRowError((e) => ({ ...e, [k]: "Isi nama checker di atas dulu." }));
    setBusy(k); setRowError((e) => ({ ...e, [k]: "" }));
    const { data, error } = await createClient().rpc(rpc, {
      p_date: date, p_bin: b.bin_code, p_sku: b.sku, p_checker_name: checker, p_counted: b.bin_qty ?? 0, p_note: null,
    });
    setBusy(null);
    if (error) {
      // The system moved since the page loaded: count it in the form instead.
      const msg = error.message.startsWith("Catatan wajib") ? "Sisa di sistem berubah: pakai Salah / hitung." : error.message;
      return setRowError((e) => ({ ...e, [k]: msg }));
    }
    if ((data as SaveResult).result === "OK") setSaved((s) => new Set(s).add(k));
    router.refresh();
  }

  /** Marks `from` as counted and returns the next bin to count after it (wrapping round), if any. */
  function next(from: RackBin): { bin: RackBin; left: number } | null {
    const skip = new Set(saved).add(key(from));
    setSaved(skip);
    const rest = bins.filter((b) => b.countable && b.state !== "HOLD" && !skip.has(key(b)));
    const i = bins.findIndex((b) => key(b) === key(from));
    const bin = bins.slice(i + 1).find((b) => b.countable && b.state !== "HOLD" && !skip.has(key(b))) ?? rest[0];
    return bin ? { bin, left: rest.length } : null;
  }

  return (
    <div className="space-y-4">
      <Link href={backHref} className="inline-flex items-center gap-1 text-sm underline"><ArrowLeft className="h-4 w-4" />Semua rak</Link>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 className="font-cond text-2xl font-semibold">Rak {zone}</h2>
              <span className={cn("rounded px-2 py-0.5 text-xs font-semibold", RACK_STATE_TONE[summary.state])}>{RACK_STATE_LABEL[summary.state]}</span>
            </div>
            <p className="text-sm text-steel-500">{fmtDate(date)} · {fmtNum(summary.bins)} bin dipick · {fmtNum(summary.lines)} baris</p>
            <p className="text-sm">{fmtNum(summary.done)}/{fmtNum(summary.bins)} bin sudah dihitung
              {summary.mismatch > 0 && <span className="text-bad"> · {fmtNum(summary.mismatch)} selisih</span>}
              {!!summary.hold && <span className="text-warn"> · {fmtNum(summary.hold)} on hold</span>}</p>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <PersonNameField value={checker} onChange={setChecker} label="Nama checker (bukan picker)" id="rack-checker" />
            {todo.length > 0 && (
              <Button size="lg" variant="outline" onClick={() => {
                // Resume from the walk cursor when that bin is still to count.
                const bin = todo.find((t) => key(t) === cursor) ?? todo[0];
                setCursor(key(bin)); setOpen({ bin });
              }}><ClipboardCheck className="h-5 w-5" />Hitung satu per satu ({fmtNum(todo.length)})</Button>
            )}
          </div>
        </CardContent>
      </Card>
      <p className="text-sm text-steel-500">Cek <b>sisa</b> SKU di tiap bin (semua batch). Sama dengan sisa {rpc === "record_sheet_rack_audit" ? "di file" : "di sistem"}: tekan <b>✓ Sesuai</b> (kanan). Beda: <b>✗ Salah</b> (kiri) lalu isi hitungan.
        {rpc === "record_rack_audit" && <> Belum bisa dihitung sekarang: <b>On hold</b>, tim inventory kembali ke bin ini nanti.</>}</p>

      <Card>
        <CardContent>
          <Table sticky>
            <thead><tr><Th>Bin</Th><Th>SKU</Th><Th>Shipment</Th><Th>Picker</Th><Th>Baris</Th><Th>Sisa di bin</Th><Th>Status</Th><Th>Hitung terakhir</Th><Th /></tr></thead>
            <tbody>{bins.map((b, i) => { const active = cursor === key(b);
                return (
                <Fragment key={key(b)}>
              {groupByRack && rackOf(b.bin_code) !== rackOf(bins[i - 1]?.bin_code ?? "") && (
                <tr className="bg-steel-100"><td colSpan={9} className="px-3 py-1.5 font-cond text-base font-semibold">
                  {rackOf(b.bin_code)} · {bins.filter((x) => rackOf(x.bin_code) === rackOf(b.bin_code)).length} bin</td></tr>
              )}
              <tr className={cn(b.state === "MISMATCH" && "bg-bad/5", b.state === "HOLD" && "bg-warn/5", active && "bg-ckb-tint/40")}>
                <Td className="font-cond text-xl font-semibold">
                  <span className="flex items-center gap-1.5">{b.bin_code}
                    {active && <span className="rounded bg-ckb px-1.5 py-0.5 text-xs font-semibold text-white">dihitung sekarang</span>}
                  </span>
                </Td>
                <Td><span className="font-semibold">{b.sku}</span><br /><span className="text-xs text-steel-500">{b.description}</span></Td>
                <Td className="text-xs">{b.shipments.join(", ")}<DoLine dos={b.do_nos} /></Td>
                <Td className="text-xs">{b.pickers.join(", ") || "(tidak tercatat)"}</Td>
                <Td className="tabular">{fmtNum(b.lines)}</Td>
                <Td className="text-lg tabular font-bold">{b.bin_qty === null ? "–" : `${fmtNum(b.bin_qty)} ${b.uom ?? ""}`}</Td>
                <Td>
                  <span className={cn("rounded px-2 py-0.5 text-xs font-semibold", BIN_STATE_TONE[b.state])}>{BIN_STATE_LABEL[b.state]}</span>
                  {b.hold && (
                    <div className="mt-1 max-w-56 text-xs text-steel-600">{b.hold.note}<br />
                      <span className="text-steel-500">{b.hold.by} · {fmtDateTime(b.hold.at)}</span></div>
                  )}
                </Td>
                <Td className="text-xs">{b.last
                  ? <>sisa {fmtNum(b.last.counted ?? 0)} · {rpc === "record_rack_audit" ? "sistem" : "file"} {fmtNum(b.last.system ?? 0)} {b.uom ?? ""}<br />
                      <span className="text-steel-500">{b.last.checker} · {fmtDateTime(b.last.at)}</span></>
                  : b.state === "TODO" ? "–" : <span className="text-steel-500">diaudit di staging</span>}</Td>
                <Td className="text-right">
                  {b.countable && !saved.has(key(b)) && (b.state === "MISMATCH" ? (
                    // Counted and wrong: the Salah stays recorded; the bin is only open to a recount.
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      <span className="text-xs font-semibold text-bad">✗ Salah tercatat</span>
                      <Button size="sm" variant="outline" onClick={() => { setCursor(key(b)); setOpen({ bin: b }); }}>Hitung ulang</Button>
                    </div>
                  ) : b.state === "HOLD" ? (
                    // On hold: the bin is still open, for whoever comes back to it.
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      <Button size="sm" variant="outline" onClick={() => { setCursor(key(b)); setOpen({ bin: b }); }}>Hitung</Button>
                      <Button size="sm" disabled={busy === key(b)} onClick={() => confirm(b)}>{busy === key(b) ? "…" : "✓ Sesuai"}</Button>
                      <Button size="sm" variant="ghost" className="underline" onClick={() => setReleaseFor(b)}>Lepas hold</Button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap justify-end gap-1">
                      <Button size="sm" variant="outline" className="border-bad text-bad" onClick={() => { setCursor(key(b)); setOpen({ bin: b }); }}>✗ Salah</Button>
                      {rpc === "record_rack_audit" && <Button size="sm" variant="outline" className="border-warn text-warn" onClick={() => setHoldFor(b)}>On hold</Button>}
                      <Button size="sm" disabled={busy === key(b)} onClick={() => confirm(b)}>{busy === key(b) ? "…" : "✓ Sesuai"}</Button>
                    </div>
                  ))}
                  {unsaved.has(key(b)) && !saved.has(key(b)) && (
                    <p role="alert" className="mt-1 text-xs text-bad">Belum tersimpan: isi sisa di bin lalu Simpan.</p>
                  )}
                  {rowError[key(b)] && <p role="alert" className="mt-1 text-xs text-bad">{rowError[key(b)]}</p>}
                  {saved.has(key(b)) && <span className="text-xs font-semibold text-ok">✓ tersimpan</span>}
                  {canCorrect && (b.correctable || saved.has(key(b))) && (!b.countable || saved.has(key(b))) && (
                    <Button size="sm" variant="ghost" className="ml-1 underline" onClick={() => setOpen({ bin: b, correct: true })}>Ubah</Button>
                  )}
                </Td>
              </tr>
              </Fragment>
                );
              })}</tbody>
          </Table>
        </CardContent>
      </Card>
      {open && <CountDialog key={`${key(open.bin)}|${open.correct ? "ubah" : ""}`} bin={open.bin} date={date} rpc={rpc} flash={open.flash}
        correct={!!open.correct} next={open.correct ? () => null : next}
        progressText={open.correct ? null : walkProgress(open.bin)}
        onOpen={(bin, flash) => { setCursor(key(bin)); setOpen({ bin, flash }); }}
        onFinish={open.correct ? undefined : () => setCursor(null)}
        onClose={() => {
          const k = key(open.bin);
          if (!open.correct && !saved.has(k)) setUnsaved((u) => new Set(u).add(k));
          setOpen(null);
        }} />
      }
      {holdFor && <HoldDialog bin={holdFor} date={date} onClose={() => setHoldFor(null)} />}
      {releaseFor && <ReleaseDialog bin={releaseFor} onClose={() => setReleaseFor(null)} />}
    </div>
  );
}

/** On hold (0164): the bin cannot be counted now, so the inventory team comes back to it later. */
function HoldDialog({ bin, date, onClose }: { bin: RackBin; date: string; onClose: () => void }) {
  const router = useRouter();
  const [checker, setChecker] = usePersonName();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLInputElement>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (checker.trim().length < 2) return setError("Isi nama checker di atas dulu.");
    if (!note.trim()) { noteRef.current?.focus(); return setError("Isi alasan bin di-hold."); }
    setBusy(true); setError(null);
    const { error } = await createClient().rpc("hold_rack_bin", {
      p_date: date, p_bin: bin.bin_code, p_sku: bin.sku, p_checker_name: checker, p_note: note,
    });
    setBusy(false);
    if (error) return setError(error.message);
    router.refresh();
    onClose();
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="On hold" description={`${bin.bin_code} · ${bin.sku}`}>
        <form onSubmit={save} className="space-y-4">
          <CountBinHero binCode={bin.bin_code} compact>
            <div className="font-semibold">{bin.sku}</div>
            <p className="text-xs text-steel-700">{bin.description} · SH {bin.shipments.join(", ")}</p>
            <DoLine dos={bin.do_nos} />
          </CountBinHero>
          <p className="rounded-md bg-warn/10 p-2 text-sm">
            Bin ini <b>belum dihitung</b>. Status <b>On hold</b> sampai tim inventory menghitungnya lagi nanti;
            bin lain di rak ini tetap bisa dihitung sekarang. Stock tidak berubah.
          </p>
          <PersonNameField value={checker} onChange={setChecker} label="Nama checker (bukan picker)" id="hold-checker" />
          <div>
            <Label htmlFor="hold-note">Alasan hold (wajib)</Label>
            <Input id="hold-note" ref={noteRef} value={note} onChange={(e) => setNote(e.target.value)} autoFocus
              placeholder="mis. palet belum dibuka, perlu forklift" />
          </div>
          {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
          <div className="flex gap-2">
            <Button type="button" size="lg" variant="outline" className="flex-1" onClick={onClose}>Batal</Button>
            <Button type="submit" size="lg" className="flex-1" disabled={busy}>{busy ? "Menyimpan…" : "On hold"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Takes an On hold off without counting the bin; the reason is recorded. */
function ReleaseDialog({ bin, onClose }: { bin: RackBin; onClose: () => void }) {
  const router = useRouter();
  const [checker, setChecker] = usePersonName();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<HTMLInputElement>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!bin.hold) return onClose();
    if (checker.trim().length < 2) return setError("Isi nama di atas dulu.");
    if (!note.trim()) { noteRef.current?.focus(); return setError("Isi alasan lepas hold."); }
    setBusy(true); setError(null);
    const { error } = await createClient().rpc("release_rack_bin_hold", {
      p_id: bin.hold.id, p_by_name: checker, p_note: note,
    });
    setBusy(false);
    if (error) return setError(error.message);
    router.refresh();
    onClose();
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Lepas hold" description={`${bin.bin_code} · ${bin.sku}`}>
        <form onSubmit={save} className="space-y-4">
          <p className="rounded-md bg-warn/10 p-2 text-sm">
            Lepas hold <b>{bin.bin_code}</b> untuk <b>{bin.sku}</b> tanpa menghitungnya? Bin kembali
            <b> Belum dihitung</b> dan hold tetap tercatat sebagai riwayat.
            {bin.hold && <> Di-hold {bin.hold.by} · {fmtDateTime(bin.hold.at)}: {bin.hold.note}</>}
          </p>
          <PersonNameField value={checker} onChange={setChecker} label="Nama" id="release-checker" />
          <div>
            <Label htmlFor="release-note">Alasan lepas hold (wajib)</Label>
            <Input id="release-note" ref={noteRef} value={note} onChange={(e) => setNote(e.target.value)} autoFocus
              placeholder="mis. sudah dicek ulang, bin kosong" />
          </div>
          {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
          <div className="flex gap-2">
            <Button type="button" size="lg" variant="outline" className="flex-1" onClick={onClose}>Batal</Button>
            <Button type="submit" size="lg" className="flex-1" disabled={busy}>{busy ? "Menyimpan…" : "Lepas hold"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CountDialog({ bin, date, rpc, flash, correct, next, onOpen, onClose, progressText, onFinish }: {
  bin: RackBin; date: string; rpc: RackRpc; flash?: string;
  /** Ubah: count a bin that was already counted again, with a reason */
  correct: boolean;
  next: (from: RackBin) => { bin: RackBin; left: number } | null;
  onOpen: (bin: RackBin, flash: string) => void; onClose: () => void;
  /** "Bin i dari N" while this bin is part of a walk; null on Ubah / counted views */
  progressText?: string | null;
  /** The walk finished: no bin follows and the checker closes from the result screen */
  onFinish?: () => void;
}) {
  const router = useRouter();
  const [checker, setChecker] = usePersonName();
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SaveResult | null>(null);
  const [upNext, setUpNext] = useState<{ bin: RackBin; left: number } | null>(null);
  // Another SKU in the bin than the one picked from it (0031).
  const [wrongItem, setWrongItem] = useState(false);
  const [skuInput, setSkuInput] = useState("");
  const [found, setFound] = useState<{ code: string; sku: string } | null>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const n = Number(counted);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (checker.trim().length < 2 || counted.trim() === "" || !Number.isFinite(n) || n < 0) {
      return setError("Isi nama checker dan jumlah sisa di bin.");
    }
    if (correct && !note.trim()) { noteRef.current?.focus(); return setError("Isi alasan ubah di catatan."); }
    if (!note.trim() && (wrongItem || (bin.bin_qty !== null && n !== bin.bin_qty))) {
      noteRef.current?.focus(); return setError("Sisa tidak sesuai: isi catatan dulu, lalu Simpan.");
    }
    if (wrongItem && !found) return setError("Scan karton / ketik SKU barang yang ada di bin.");
    if (wrongItem && found?.sku === bin.sku) return setError(`Itu ${bin.sku}, barang yang benar: hapus centang barang salah.`);
    setBusy(true); setError(null);
    const { data, error } = await createClient().rpc(rpc, {
      p_date: date, p_bin: bin.bin_code, p_sku: bin.sku, p_checker_name: checker, p_counted: n, p_note: note,
      p_found_sku: wrongItem ? found!.code : null, p_correct: correct,
    });
    setBusy(false);
    if (error) {
      if (error.message.startsWith("Catatan wajib")) noteRef.current?.focus();
      return setError(error.message);
    }
    const r = data as SaveResult;
    const following = next(bin);
    router.refresh();
    if (r.result === "OK" && following) {
      return onOpen(following.bin, `${bin.bin_code} ${bin.sku} sesuai · ${following.left} bin lagi`);
    }
    setUpNext(following);
    setSaved(r);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={correct ? "Ubah hitungan" : "Hitung bin"} description={`${bin.sku} · ${bin.description}`}>
        {saved ? (
          <div className="space-y-4">
            <CountBinHero binCode={bin.bin_code} compact>
              <p className="text-xs font-semibold">{bin.sku}</p>
            </CountBinHero>
            <p className={cn("rounded-md p-3 text-base font-semibold", saved.result === "OK" ? "bg-ok/10 text-ok" : "bg-bad/10 text-bad")}>
              {saved.result === "OK" ? "Sesuai. Semua baris di bin ini lolos." : saved.found_sku
                ? `Barang salah di bin: ada ${saved.found_sku}, seharusnya ${bin.sku}.` : saved.diff > 0
                ? `Sisa lebih ${fmtNum(saved.diff)}: picker mengambil kurang dari yang dicatat.`
                : `Sisa kurang ${fmtNum(-saved.diff)}: picker mengambil lebih dari yang dicatat.`}
            </p>
            <p className="text-sm">Dihitung {fmtNum(saved.counted)} · {rpc === "record_rack_audit" ? "sistem" : "file"} {fmtNum(saved.system)} {bin.uom ?? ""}</p>
            {saved.found_sku && (
              <p className="text-sm">Cek karton di palet: kalau picker mengambil {saved.found_sku}, tukar dengan {bin.sku}.
                Laporkan bin ini ke supervisor supaya isi bin dibetulkan, lalu hitung ulang.</p>
            )}
            {saved.result === "MISMATCH" && !saved.found_sku && (
              <p className="text-sm">{saved.diff > 0
                ? `Ambil karton yang kurang ke palet, lalu hitung ulang bin ini.${rpc === "record_rack_audit" ? " Atau supervisor menerima kurang di halaman shipment." : ""}`
                : "Kembalikan karton lebih dari palet ke bin ini, lalu hitung ulang."}</p>
            )}
            {upNext && <Button size="lg" className="w-full" onClick={() => onOpen(upNext.bin, "")}>Lanjut: {upNext.bin.bin_code} {upNext.bin.sku}</Button>}
            <Button size="lg" variant={upNext ? "outline" : "default"} className="w-full" onClick={() => { if (upNext === null && onFinish) onFinish(); onClose(); }}>Tutup</Button>
          </div>
        ) : (
          <form onSubmit={save} className="space-y-4">
            <CountBinHero binCode={bin.bin_code} progressText={progressText}
              amount={{ label: rpc === "record_rack_audit" ? "Sisa di sistem" : "Sisa di file", value: fmtNum(bin.bin_qty ?? 0), unit: bin.uom }}>
              <div className="font-semibold">{bin.sku}</div>
              <p className="text-xs text-steel-700">{bin.description} · SH {bin.shipments.join(", ")}</p>
              <DoLine dos={bin.do_nos} />
            </CountBinHero>
            {flash && <p role="status" className="flex items-center gap-1 rounded-md bg-ok/10 p-2 text-sm font-semibold text-ok"><CheckCircle2 className="h-4 w-4" />{flash}</p>}
            {correct && (
              <p className="rounded-md bg-warn/10 p-2 text-sm">Hitungan sebelumnya tetap tersimpan sebagai riwayat. Isi hitungan yang benar dan alasan ubah.
                {bin.last && <> Terakhir: sisa {fmtNum(bin.last.counted ?? 0)} oleh {bin.last.checker}.</>}</p>
            )}
            <PersonNameField value={checker} onChange={setChecker} label="Nama checker (bukan picker)" id="checker" />
            <label className="flex items-center gap-2 rounded-md border border-steel-200 p-2 text-sm">
              <input type="checkbox" checked={wrongItem} onChange={(e) => { setWrongItem(e.target.checked); if (!e.target.checked) { setFound(null); setSkuInput(""); } }} />
              Barang di bin salah (bukan {bin.sku})
            </label>
            {wrongItem && (
              <div>
                <Label htmlFor="found-sku">Scan karton / ketik SKU yang ada di {bin.bin_code}</Label>
                <ItemScanInput id="found-sku" value={skuInput} autoFocus
                  onChange={(v) => { setSkuInput(v); if (found && v !== found.sku && v !== found.code) setFound(null); }}
                  onItem={(it, code) => setFound(it ? { code, sku: it.sku } : null)} />
                {found && <p className="mt-1 text-xs font-semibold text-bad">Terbaca: {found.sku}{found.sku === bin.sku ? " (ini barang yang benar)" : ""}</p>}
              </div>
            )}
            <div>
              <Label htmlFor="left">{wrongItem ? `Sisa ${bin.sku} yang benar di bin (0 bila tidak ada)` : "Sisa di bin (semua batch)"}</Label>
              <Input id="left" type="number" inputMode="numeric" min={0} step="any" autoFocus value={counted}
                onChange={(e) => setCounted(e.target.value)} className="h-12 text-lg" required />
            </div>
            <div>
              <Label htmlFor="rnote">{correct ? "Alasan ubah (wajib)" : "Catatan (wajib bila tidak sesuai / barang salah)"}</Label>
              <Input id="rnote" ref={noteRef} value={note} onChange={(e) => setNote(e.target.value)} placeholder="mis. sisa 2 karton lebih" />
            </div>
            {error && <p role="alert" className="rounded-md bg-bad/10 p-2 text-sm text-bad">{error}</p>}
            <Button type="submit" size="lg" className="w-full" disabled={busy}>{busy ? "Menyimpan…" : "Simpan"}</Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
