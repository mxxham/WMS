"use client";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Print the page as it stands. The layout is the print sheet: A4, header repeated. */
export function PrintButton({ label = "Cetak" }: { label?: string }) {
  return (
    <Button type="button" variant="outline" onClick={() => window.print()}>
      <Printer className="h-4 w-4" />{label}
    </Button>
  );
}
