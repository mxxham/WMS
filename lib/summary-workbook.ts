/**
 * The workbook behind the "summary near expired" sheet: the eight columns of
 * the Shell file, dates as real date cells in the file's mm-dd-yy display, and
 * a Grand Total row. ExcelJS, not SheetJS: the dates and the frozen header have
 * to survive the trip.
 *
 * Not pure (it builds a workbook); lib/near-expired.ts owns the rows.
 */
import ExcelJS from "exceljs";
import { SUMMARY_HEADERS, summaryTotal, type SummaryRow } from "./near-expired";

export const SUMMARY_SHEET = "summary near expired";

/** Any further sheet of the download (Ringkasan, Per bin) written as plain rows. */
export type ExtraSheet = { name: string; rows: Record<string, string | number | null>[] };

const FONT = { name: "Calibri", size: 11 };
const HEAD_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFD9D9D9" } };
const WIDTHS = [12, 40, 16, 14, 14, 26, 22, 10];
/** The workbook's own date display (numFmt of the Expired Date / GR date cells). */
const DATE = "mm-dd-yy";

const excelDate = (iso: string) => (iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`) : null);
/** The file stores `item` as a number; keep leading-zero codes as text. */
const itemCell = (item: string) => (/^\d+$/.test(item) && !item.startsWith("0") ? Number(item) : item);

function plainSheet(wb: ExcelJS.Workbook, name: string, rows: Record<string, string | number | null>[]) {
  const ws = wb.addWorksheet(name);
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const head = ws.addRow(headers);
  head.font = { ...FONT, bold: true };
  for (const r of rows) ws.addRow(headers.map((h) => r[h] ?? ""));
  for (let i = 1; i <= headers.length; i++) {
    const longest = rows.reduce((n, r) => Math.max(n, String(r[headers[i - 1]] ?? "").length), headers[i - 1].length);
    ws.getColumn(i).width = Math.min(Math.max(longest + 2, 10), 48);
  }
  ws.views = [{ state: "frozen", ySplit: 1 }];
  return ws;
}

/** The whole download: the summary first, then any further sheet. */
export function buildSummaryWorkbook(rows: SummaryRow[], extra: ExtraSheet[] = []): ExcelJS.Workbook {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(SUMMARY_SHEET);
  ws.columns = WIDTHS.map((width) => ({ width }));

  const head = ws.addRow([...SUMMARY_HEADERS]);
  head.font = { ...FONT, bold: true };
  head.height = 20;
  head.eachCell((cell) => {
    cell.fill = HEAD_FILL;
    cell.alignment = { vertical: "middle" };
    cell.border = { bottom: { style: "thin", color: { argb: "FF7F7F7F" } } };
  });

  for (const r of rows) {
    const row = ws.addRow([
      itemCell(r.item), r.Description, r.Batch, excelDate(r["Expired Date"]), excelDate(r["GR date"]),
      r["Aging Expired"], r["Aging day"], r.Total,
    ]);
    row.getCell(1).alignment = { horizontal: "left" };
    row.getCell(4).numFmt = DATE;
    row.getCell(5).numFmt = DATE;
    row.getCell(8).numFmt = "#,##0";
  }

  if (rows.length > 0) {
    const total = ws.addRow(["Grand Total", null, null, null, null, null, null, summaryTotal(rows)]);
    total.font = { ...FONT, bold: true };
    total.getCell(8).numFmt = "#,##0";
    total.eachCell((cell) => {
      cell.border = { top: { style: "double", color: { argb: "FF7F7F7F" } } };
    });
  }

  ws.views = [{ state: "frozen", ySplit: 1, activeCell: "A2" }];
  ws.pageSetup = { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:1" };

  for (const sheet of extra) plainSheet(wb, sheet.name, sheet.rows);
  return wb;
}

/** Saves the workbook as a file in the browser. */
export async function downloadSummaryWorkbook(rows: SummaryRow[], filename: string, extra: ExtraSheet[] = []): Promise<void> {
  const buf = await buildSummaryWorkbook(rows, extra).xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
