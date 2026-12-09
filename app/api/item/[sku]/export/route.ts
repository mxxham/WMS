import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { checkPage } from "@/lib/auth";
import { loadItemReport } from "@/lib/item-history-data";
import { itemFileName, itemSheets } from "@/lib/item-history";
import { fmtDay, shiftDay, validDay } from "@/lib/movement-view";
import { jakartaDate } from "@/lib/inventory-view";

export const runtime = "nodejs";

type SP = { from?: string; to?: string; jenis?: string; batch?: string; bin?: string; stok?: string; q?: string; all?: string };

/**
 * Riwayat barang as one workbook: the same seven sheets the page draws.
 *
 * The page and this route share `loadItemReport` and `itemSheets`, so the file
 * a principal receives is the screen they were looking at — no second query,
 * no second derivation. The card is capped by the page's own date window (a
 * single item's whole ledger is still bounded by its number of movements).
 */
export async function GET(req: Request, ctx: { params: Promise<{ sku: string }> }) {
  if (!(await checkPage("/item"))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { sku: raw } = await ctx.params;
  const sku = decodeURIComponent(raw).trim();
  const sp = Object.fromEntries(new URL(req.url).searchParams) as SP;

  const today = jakartaDate();
  const all = sp.all === "1";
  const from = all ? undefined : validDay(sp.from) ?? shiftDay(today, 89);
  const to = all ? undefined : validDay(sp.to) ?? today;
  const period = all ? "seluruh riwayat" : `${fmtDay(from)} – ${fmtDay(to)}`;

  let loaded: Awaited<ReturnType<typeof loadItemReport>> = null;
  try {
    loaded = await loadItemReport(sku, { from, to, type: sp.jenis, batch: sp.batch, bin: sp.bin, stock: sp.stok === "1", q: sp.q }, period);
  } catch {
    return NextResponse.json({ error: "Riwayat tidak bisa dibaca" }, { status: 500 });
  }
  if (!loaded) return NextResponse.json({ error: "SKU tidak ditemukan" }, { status: 404 });

  const book = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(itemSheets(loaded.report))) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(rows), name);
  }
  const buf = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${itemFileName(sku)}"`,
    },
  });
}
