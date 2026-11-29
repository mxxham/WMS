"use client";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { PersonNameField, usePersonName } from "@/components/app/person-name";
import { BLOCK_C_LANES, BLOCK_C_SLOTS_PER_LANE } from "@/config/warehouse";
import { codeRangeText, STATE_LABEL } from "@/lib/racks";
import { cn, fmtNum } from "@/lib/utils";
import type { Role } from "@/lib/types";
import { PlannedDialog } from "./add-racks";
import { AttrDialog } from "./change-dialog";
import type { BlockCSlot } from "./racks-data";

/**
 * Block C (0147 / 0165): the second building's floor slots, FA-01..FA-20 facing FB-01..FB-20. Since 0165 the
 * slots are generic floor storage: every Block C bin can receive every SKU, stacked up to the slot's pallet
 * capacity (a bin attribute, set with the "Kelas ABC & kapasitas" dialog). No slot is dedicated to one SKU.
 */
export function BlockCPanel({ slots, role }: { slots: BlockCSlot[]; role: Role }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const admin = role === "admin", can = admin || role === "supervisor";
  const lanes = useMemo(() => {
    const names = [...new Set(slots.map((s) => s.bin_code.slice(0, 2)))].sort();
    const rows = Math.max(0, ...slots.map((s) => Number(s.bin_code.slice(3))));
    return { names, rows };
  }, [slots]);
  const by = useMemo(() => new Map(slots.map((s) => [s.bin_code, s])), [slots]);
  const sel = slots.filter((s) => selected.has(s.bin_code));
  const clear = () => setSelected(new Set());
  const toggle = (code: string) => setSelected((s) => { const n = new Set(s); if (n.has(code)) n.delete(code); else n.add(code); return n; });
  const planned = sel.filter((s) => s.state === "PLANNED").map((s) => s.bin_code);
  const codes = sel.map((s) => s.bin_code);
  const totals = {
    slots: slots.length,
    active: slots.filter((s) => s.state === "ACTIVE").length,
    pallets: slots.reduce((n, s) => n + s.pallets, 0),
    room: slots.reduce((n, s) => n + (s.capacity ?? 0), 0),
    cartons: slots.reduce((n, s) => n + s.qty, 0),
  };

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-steel-500">
          {slots.length === 0
            ? "Block C belum punya slot. Rencanakan slotnya dulu, lalu aktifkan saat garis lantainya sudah dibuat."
            : `${fmtNum(totals.slots)} slot · ${fmtNum(totals.active)} aktif · ${fmtNum(totals.pallets)} dari ${fmtNum(totals.room)} palet terisi (${fmtNum(totals.cartons)} karton). Slot Block C menerima semua SKU; tiap slot punya kapasitas tumpukan (palet).`}
        </p>
        {admin && <div className="ml-auto"><PlanSlots /></div>}
      </div>

      {slots.length > 0 && (
        <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(lanes.names.length, 1)}, minmax(0, 1fr))` }}>
          {lanes.names.map((lane) => (
            <div key={lane} className="space-y-1">
              <p className="font-cond text-lg font-bold text-ckb">Jalur {lane}</p>
              {Array.from({ length: lanes.rows }, (_, i) => {
                const code = `${lane}-${String(i + 1).padStart(2, "0")}`, s = by.get(code);
                if (!s) return <div key={code} className="h-12 rounded-md border border-dashed border-steel-100" />;
                const on = selected.has(code);
                return (
                  <button key={code} onClick={() => toggle(code)} aria-pressed={on}
                    className={cn("flex h-12 w-full items-center gap-2 rounded-md border px-2 text-left text-sm",
                      on ? "border-ckb bg-ckb/10" : "border-steel-100 bg-paper hover:border-steel-300",
                      s.state !== "ACTIVE" && "border-dashed text-steel-500")}><span className="w-14 font-mono font-semibold">{code}</span>
                    <span className="min-w-0 flex-1 truncate">{s.qty > 0 ? `${fmtNum(s.qty)} karton` : <span className="text-steel-500">kosong</span>}</span>
                    {s.state !== "ACTIVE" && <span className="text-xs">{STATE_LABEL[s.state]}</span>}
                    {s.capacity !== null && <span className="tabular text-xs">{s.pallets}/{s.capacity} palet</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {sel.length > 0 && (
        <div className="sticky bottom-3 flex flex-wrap items-center gap-2 rounded-lg bg-ckb p-3 text-white">
          <span className="text-sm font-semibold">{fmtNum(sel.length)} slot dipilih ({codeRangeText(codes).replace(/ \(\d+ bin\)$/, "")})</span>
          <div className="ml-auto flex flex-wrap gap-2">
            {admin && planned.length > 0 && <PlannedDialog codes={planned} mode="activate" onDone={clear} />}
            {admin && planned.length > 0 && <PlannedDialog codes={planned} mode="cancel" onDone={clear} />}
            {can && <AttrDialog codes={codes} onDone={clear} />}
            <Button size="sm" variant="outline" className="border-white/30 bg-white/10 text-white hover:bg-white/20" onClick={clear}>Batal pilih</Button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Plan the 40 slots (or more) as Rencana (plan_block_c_slots). */
function PlanSlots() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [slotsPerLane, setSlotsPerLane] = useState(BLOCK_C_SLOTS_PER_LANE);
  const [reason, setReason] = useState("");
  const [person, setPerson] = usePersonName();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    if (reason.trim().length < 3) return setError("Tulis alasannya (minimal 3 huruf).");
    if (person.trim().length < 2) return setError("Isi nama Anda dulu.");
    setBusy(true); setError(null);
    const { error } = await createClient().rpc("plan_block_c_slots", { p_lanes: [...BLOCK_C_LANES], p_slots: slotsPerLane, p_reason: reason, p_by_name: person });
    setBusy(false);
    if (error) return setError(error.message);
    setOpen(false); setReason(""); router.refresh();
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); setError(null); }}>
      <DialogTrigger asChild><Button variant="accent" size="sm">Rencanakan slot</Button></DialogTrigger>
      <DialogContent title="Rencanakan slot Block C" description="Slot baru dicatat sebagai Rencana: belum bisa dipakai sampai diaktifkan.">
        <div className="space-y-4">
          <p className="rounded-md bg-plate/30 p-3 text-base">
            Buat jalur {BLOCK_C_LANES.join(" dan ")}, masing-masing {fmtNum(slotsPerLane)} slot ({BLOCK_C_LANES[0]}-01 … {BLOCK_C_LANES[1]}-{String(slotsPerLane).padStart(2, "0")}). Slot yang sudah ada tidak diubah.
          </p>
          <div><Label htmlFor="pb-n">Slot per jalur</Label>
            <Input id="pb-n" type="number" min={1} max={99} value={slotsPerLane} onChange={(e) => setSlotsPerLane(Math.max(1, Math.min(99, Number(e.target.value) || 1)))} /></div>
          <div><Label htmlFor="pb-reason">Alasan</Label><Input id="pb-reason" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
          <PersonNameField id="pb-name" value={person} onChange={setPerson} label="Nama Anda" />
          {error && <p role="alert" className="text-sm text-bad">{error}</p>}
          <div className="grid grid-cols-2 gap-2">
            <Button variant="outline" size="lg" onClick={() => setOpen(false)}>Batal</Button>
            <Button size="lg" onClick={run} disabled={busy}>{busy ? "Memproses…" : "Rencanakan slot"}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
