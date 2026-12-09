/**
 * A search box that takes more than one SKU: a list pasted from a SAP reconciliation (one per line, or
 * separated by comma, semicolon, tab or space). Pure — no I/O — so the page, the client and the tests
 * read the same list.
 */

/**
 * At most this many SKUs are searched in one go: the box, a shared URL and a PostgREST `in (...)` all
 * stay small, and a pasted workbook cell with the whole SKU column is still one search.
 */
export const MAX_SEARCH_SKUS = 100;

/**
 * The search box as a list: split on whitespace, comma or semicolon, trimmed, upper-cased (a bin code
 * and a SKU are upper-case), without duplicates and in the order given. Quotes around a pasted cell
 * are dropped. At most `MAX_SEARCH_SKUS`.
 */
export function parseSkuList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const t = raw.trim().replace(/^["'`]+|["'`]+$/g, "").toUpperCase();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_SEARCH_SKUS) break;
  }
  return out;
}

/**
 * Which of the terms can be a SKU: one the item master knows, or a number of at least four digits — a
 * SKU SAP still has and WMS does not (the "hanya di SAP" line of a reconciliation). A bin code or a
 * word is left to the rack filter, which reads the same list.
 */
export function skuTermsOf(terms: string[], known: (sku: string) => boolean): string[] {
  return terms.filter((t) => known(t) || /^\d{4,}$/.test(t)).slice(0, MAX_SEARCH_SKUS);
}
