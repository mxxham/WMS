# AGENTS.md — CKB Warehouse WMS

Warehouse management system for **PT Cipta Krida Bahari · WSM SUB 2 Surabaya** (Shell lubricant
warehouse). One application, one database, one stock ledger.

Bin labels · barcode scanning · 3D stock · FEFO allocation · picklists · waves · putaway ·
cycle count · inventory control · audits.

## What matters most

Two rules decide whether a change is correct. Break either one and the warehouse is wrong, not
just the code:

1. **Stock only changes through the `movements` table.** The `apply_movement` trigger validates and
   mutates `inventory`. `inventory` has *no write policy at all*. Never add one.
2. **FEFO is absolute.** Every other picking rule operates *inside* a single expiry date. No bin with
   a later expiry is ever touched while stock of an earlier one remains.

When a change touches picking, replenishment, or `Sisa`, read `docs/ALLOCATOR.md` first. It is the
specification, not a summary. `lib/allocator/` implements it and nothing else.

## Stack

Next.js 15 (App Router, RSC) · React 19 · TypeScript 5 (`strict`) · Tailwind 3 + shadcn/ui
(`components.json`, `rsc: true`, aliases `@/components`, `@/lib/utils`) · Supabase (PostgreSQL 16)
· Three.js 0.186 · ExcelJS + SheetJS · jsPDF · Node >= 20.

`tsconfig` is `strict`. `noUncheckedIndexedAccess` is **off** — if you want index-safety, assert it;
do not assume the compiler is doing it for you.

## Commands

```bash
npm run dev          # http://localhost:3000
npm run typecheck    # tsc --noEmit
npm run lint         # eslint, next/core-web-vitals
npm run build        # next build
npm test             # whole TypeScript suite, 68 files
```

Phone cameras need HTTPS or localhost. `npx next dev --experimental-https` for device testing.

Other scripts: `npm run allocate:file -- data/file.xlsx --out out --as-of 2026-09-24 [--db] [--pdf]`
(CLI entry into the same engine), `npm run seed:generate`, `scripts/sql-test.sh` (all SQL tests).

### SQL tests

Requires local Postgres. Apply in filename order — never the SQL Editor, never partially:

```bash
psql -f supabase/tests/00_local_auth_stub.sql   # auth schema + role stub
for f in supabase/migrations/*.sql; do psql -f "$f"; done
psql -f supabase/seed.sql
psql -f supabase/tests/01_rls_and_stock_rules.sql
```

`supabase/tests/00`–`22` each print PASS/FAIL per row and **every row must PASS**. Tests `04`–`22`
roll back, so they are safe on local Supabase. `00_local_auth_stub.sql` is a stub, not real Supabase
Auth — passing locally does not prove Auth behaviour.

`supabase db push` applies migrations `0001_schema.sql`–`0110_shipment_assignments.sql`. Two that are
easy to miss: `0005` adds the explicit `authenticated` grants without which *every query fails with
"permission denied"* on new projects, and `0015_realtime.sql` powers the `Live` dot and page refresh
(pages work without it, they just never update).

## Architecture

```
app/(app)/<feature>/     route + client component per page; Indonesian UI
app/api/                 route handlers
components/<area>/       bin, scan, warehouse, app/nav.tsx (nav)
lib/allocator/           FEFO engine — pure functions, zero I/O
lib/*.ts                 feature logic: labels, import, audit, SAP, batch codes
supabase/migrations/     110 files; the real index of what exists
supabase/seed.sql        2,970 bins / 106 SKUs / 1,790 stock rows
tests/*.test.ts          68 standalone tsx files
```

### The allocator engine

`lib/allocator/` was a standalone repo. It is **pure functions with no I/O** — stock in, allocation
out. Keep it that way; adapters are the only place that touches a workbook or a database.

| File | Owns |
|---|---|
| `types.ts`, `config.ts` | domain model; every business rule in one place |
| `binselect.ts` | `selectNextBin` — the FEFO bin-choice rule; the only place *source* bins get ranked |
| `allocator.ts` | outbound allocation + `relocateByWaveOrder` |
| `pickface.ts` | derives each SKU's dedicated pick bin |
| `ledger.ts` | physical-identity ledger (location + SKU + batch + expiry) |
| `picklist.ts`, `pickpath.ts` | task grouping, serpentine travel order, check digit |
| `plan.ts` | allocation → `save_plan` RPC payload |
| `picklist-from-tasks.ts` | rebuilds printable picklists from a saved plan |
| `adapters/`, `browser/`, `cli.ts` | ExcelJS / SheetJS / Supabase / PDF edges |

**One bin-choice rule.** `selectNextBin` in `binselect.ts` ranks source bins for outbound picking,
and it is the only place that ranking exists. Do not re-implement it or copy its ordering — a second
copy is how a feature silently leaves FEFO order.

**Replenishment is not a second pass over stock.** `relocateByWaveOrder` runs *after* allocation,
replays the run's real bin balances in `executionOrder`, and writes each line's `moveQty`/`moveTo`;
`plan.ts:96` turns those into the `REPLENISH` tasks. `docs/ALLOCATOR.md` states the invariant — the
source choice is "literally the same function", so replenishment can never leave FEFO order — but
read it as the rule to hold to, not as a description of the call graph today. A pickface bin is
topped up, never drawn from, even when it holds another SKU.

Quantities are **cartons (CAR)** everywhere — allocator, SAP `Delivery quantity`, WMS `Qty`. `UPP` is
cartons per pallet, read from the WMS row and falling back to `MASTER DATA`.

## Domain invariants

**Stock identity is `bin + SKU + batch + expiry`.** Two expiry dates inside one batch in one bin are
two stock rows. Never collapse them.

**Pickable bins.** Rack location `C[A-Z]dd[A-E]dd` (`RACK_BIN_REGEX`, `config/warehouse.ts:11`; aisle
`CG` exists in the data but is missing from the mapping table), status `Aktif`, qty > 0, not blocked,
at least `minRemainingShelfLifeDays` of life left at the run date. `STAGING`, `STAGING_INB` and
`Quarantine` are never picked from.

**Pick order, inside one expiry date:**
1. ≥1 pallet still needed → a sealed full pallet, nearest on the route. Reserve pallets beat the
   pickface's own sealed pallet, which is kept for loose cartons.
2. The loose rest → the pickface, when it covers the rest.
3. One order line, one bin → a single reserve bin covering the rest at no extra pallet cost.
4. Otherwise pickface first, then an already-open pallet (best fit); a sealed pallet opens last
   (`breaksPallet`, *buka palet*). Never break a pallet for 1 carton.

**Shortages carry a reason**, never a false stock-out: `ALREADY_STAGED`, `BLOCKED_SHELF_LIFE`,
`NO_STOCK`.

**`Sisa` is computed by replaying** all lines against real bin balances in one fixed order — NO
waves by *earliest* slot then NO, shipments by slot then number, then printed walking order. That one
order is the print order, the task-numbering order, and the Wave-page reprint order. Change it in
one place or the picklists disagree with each other.

**A pick line's DO is split once** (`lib/allocator/orders.ts`, 0124): demand is one line per
shipment + SKU, but it keeps each Schedule `Order No`'s cartons (`orders`); lines in printed order
fill the DOs in Schedule row order. `save_plan` stores it in `pick_task_orders`, and
`task_do_nos(task)` is the only reader (audit views, `pick_task_detail` reprint; a move follows the
pick at `seq - 1`). K_ONE rows listing several DOs are split by the same rule from the Schedule.
Manual DOs (`shipment_do_no`) are shipment paperwork: header only, never on an item.

**Replenishment runs after allocation**, against stock left after today's orders are reserved, so it
never takes a carton an order needs. **A pickface bin is never a replenishment source** — it is
topped up, never drawn from, even when it holds another SKU.

**Pick path is travel order, not SKU order.** Back-to-back blocks: one aisle code = one block, bays
01–20 left face, 21–40 right face, bay 21 behind bay 01 (`baysPerSide: 20`). Serpentine lanes, no
empty return leg. `baysPerSide: 0` restores the old one-row-per-aisle route.

**Forklift and handpick are separate picklists per shipment** (`-FL` / `-HP`) so nobody switches
equipment mid-run. `splitPalletAndCaseTasks: false` combines them.

## Database rules

- **Stock is validated in the database, not the UI.** The stock row is locked `FOR UPDATE` before
  decrement, so two operators picking the same carton stay safe.
- **`movements` cannot be edited or deleted.** A correction is a *new* movement. This is normal
  warehouse audit practice, not an oversight.
- **The author of a movement is forced to the session account** by the trigger. A `user_id` from the
  client is ignored.
- **Roles live in `profiles`**, checked through a `has_role()` SECURITY DEFINER function so a policy
  never recursively reads the table it protects. RLS *and* a role check, both.
- **Plan tables have no write policy.** Every change goes through a role-checking SECURITY DEFINER RPC
  (`save_plan`, `post_task`, `import_snapshot`).
- **An empty batch is `''`, never NULL.** A unique key on `(bin, SKU, batch)` does not consider two
  NULLs equal.
- **Posting is idempotent and atomic** — unique index on `movements(task_id)`; `Selesaikan wave` runs
  in one transaction.
- **Plans roll forward.** `save_plan` replaces only untouched waves; running waves stay.
- **Reservation, not locking.** Physical stock stays one number; open tasks only reduce it *for
  planning*. Operators cannot manually move reserved stock.
- **A plan is not an execution.** Saving writes `waves`, `pick_tasks`, `outbound`. Stock moves when a
  task is posted.
- **Use `Remain Qty`, not `Qty`** — it already accounts for the day's picks, putaways and transfers.
- **List queries paginate at 1,000 rows.** Supabase's default limit silently truncates 2,970 bins.
- **The Excel reader stops at the last non-empty cell.** The WMS sheet declares a range to row
  1,048,563; reading only what exists cut import from ~21s to ~2s.

Jobs (0109): each account has one of seven jobs in `profiles.job` — `Admin Inbound`, `Admin Outbound`,
`Checker`, `Inventory`, `Operator / Picker`, `Leader`, `Admin`. The role level (`operator` /
`supervisor` / `admin`) is derived from the job by trigger, so every `has_role()` check keeps its
meaning; change a job only through `set_user_job` (admin, `Pengguna`). Pages are gated per job on the
server (`requirePage` / `checkPage`) from the one page table in `components/app/nav-config.ts`; the
job-by-page matrix is in `docs/superpowers/specs/2026-10-26-flowchart-roles-and-assignment-design.md`
— do not copy it elsewhere.

Shipment assignment (0110): an `Operator / Picker` sees and posts only shipments assigned to them
(`shipment_assignments`, keyed on day + shipment number, one operator per shipment). `Inventory`,
`Leader` and `Admin` assign on `Penugasan` (`/assign`) through `assign_shipment` / `unassign_shipment`;
the posting guard is in the database, not the UI.

## Conventions

- **UI strings are Indonesian. Code, comments, and docs are English.** The README quotes on-screen
  names in `backticks` so instructions match the screen. Keep that convention.
- Pages are cards on a phone, tables on a desktop.
- Every action has a confirmation step with a summary sentence — a mis-tap on the floor costs more
  than one extra tap.
- The single page table in `components/app/nav-config.ts` is both the menu and the server gate (`requirePage` / `checkPage`). Hiding a nav item is not authorization; RLS
  is.
- Client components are the default in `app/(app)/`; keep server components server-side and push
  `'use client'` down to the leaf that needs it.
- **Bin codes are shown like the yellow location plates on the rack.**
- Changing a physical assumption (label colours, arrow direction, rack dimensions, shelf life,
  near-expiry days, approval thresholds) belongs in `config/warehouse.ts` or `inventory_policy` —
  README §1 lists all 13 and where each one lives. Never scatter a value.
- Print labels at **100% scale**. Labels are vectors, not PNGs, so 203 dpi stays sharp. Keep the
  3 mm QR/Code 128 quiet zone — scanners need it to find the start and end.
- 3D uses one instanced mesh (one draw call for 2,970 bins) and `frameloop="demand"`. Bin
  coordinates are computed in the database from layout config — change a dimension once.

## Tests

68 standalone files in `tests/`, run by `tsx`. **No jest, no vitest, no test runner.** Each file
declares its own `test()` helper and its own `passed`/`failed` counters on `node:assert`'s `strict`:

```ts
import { strict as assert } from 'node:assert';
import { withConfig } from '../lib/allocator/config';

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}
```

Follow that shape exactly — inline helpers, no shared framework, and the process must exit non-zero
when `failed > 0`. `npm test` chains all 68 files with `&&`, so one failure stops the rest.

Most tests construct `StockBin`/`DemandLine` fixtures inline against `withConfig({ asOf })` and run
the real engine against real workbooks in `data/`. When you add a test for an allocator rule, assert
on quantities, pallet openings and FEFO order — not just "it didn't throw".

8 of the 68 files are prefixed `TZ=Asia/Jakarta` in the `npm test` chain —
`excel-date`, `picklist-sisa-replay`, `b2b-sisa-consistency`, `picklist-stress`,
`picklist-stress-dedicated`, `putaway-sheet`, `sheet-picklist`, `greeting-home`. They assert on dates at day
boundaries (Excel serial parsing, `asOf` comparisons), so they would pass or fail depending on the
machine's timezone. Prefix any new test the same way if it touches a date boundary, and add it to
the chain in `package.json` — a file that is not in the chain never runs.

Regression guards worth knowing: `one-bin-per-line.test.ts` (FEFO at every pick),
`picklist-sisa-replay.test.ts` (`Sisa` and the bin-to-bin move on the real workbooks),
`stock-adapter.test.ts` (database and workbook produce identical stock).

## Environment

`.env.example` → `.env.local`. Six variables:

| Variable | Notes |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | safe for the browser |
| `SUPABASE_SERVICE_ROLE_KEY` | **server only.** Bypasses RLS. Never prefix with `NEXT_PUBLIC_`, never send to the browser. |
| `LOGIN_REQUIRED` | `true` = everyone signs in with their own account; empty = shared account; `true` on ckb-wms-v2 |
| `SITE_ACCOUNT_EMAIL` | shared site account (an admin in Supabase Auth), used while login is not required |
| `SITE_ACCOUNT_PASSWORD` | |

**Accounts (0071, spec `docs/superpowers/specs/2026-10-12-login-and-accounts-design.md`).** Login has been
**required on ckb-wms-v2 since 26 Oct 2026** (`LOGIN_REQUIRED=true`; root-level static files such as
`/ckb-warehouse.webp`, the login photo, bypass the sign-in check in `middleware`). With `LOGIN_REQUIRED`
unset the shared site account is used (ckb-wms-v2 has it set to `true`): every visitor without a session
is signed in as the shared site account (as before), and `/login` is optional — anyone can sign in as their own
account; `Keluar` returns to the shared one. Until the switch is on, personal accounts protect
nothing: anyone can be the shared admin. With `LOGIN_REQUIRED=true` every page needs a sign-in.

- People sign in with a **username** and password; admins manage accounts on `Pengguna`
  (`/admin/users`). Public sign-up stays disabled. Sign-in resolves the username to the account's
  auth email on the server (`account_email`, service role); new accounts get
  `<username>@pengguna.internal`, the shared account keeps its own email and is `gudang`.
- Roles change only through `set_user_job` / `set_user_active` (never on yourself, always one active
  admin; no write policy on `profiles`). A deactivated account is refused before every API request
  (`check_request`, PostgREST pre-request) and by every read/insert policy (`is_active()`), even with
  a live token. Accounts are never deleted. **A new table's policies must include
  `(select public.is_active())`.**
- Sign-in is limited per username + client IP (5 wrong = 15 min) and per username across IPs (30),
  in `login_failures`; a failed limit check refuses the sign-in.
- "Nama Anda" fields start as the account's name on a personal account; on the shared account they
  keep the typed, device-remembered name.

`.env.local`, `.env.ckb-wms-v2.local`, `.env.local.bak-allocator`, and `backups/` exist in the working
tree — **never read, print, or commit them.**

## Git

Branch `integrate-bin-system`. Conventional Commits with a scope: `feat(waves):`, `fix(allocator):`,
`docs(readme):`, `test(sql):`, `feat(allocate):`, `style:`, `feat(inventory):`. Imperative mood, no
emoji.

Migration and test numbers are named in the message when relevant — several migration headers record
the real floor incident that motivated them, and that context is the point.

## CKB 3PL (`/ckb`)

Second app behind the same login; spec `docs/CKB_3PL.md` — read it before touching anything under
`app/ckb`, `lib/ckb`, `components/ckb` or migrations `0099`–`0107`.

- **Housekeeping (0157-0158, `/ckb/housekeeping`, `lib/ckb/housekeeping.ts`, spec `docs/superpowers/specs/2026-11-24-ckb-housekeeping-design.md`,
  `docs/CKB_3PL.md` §12)**: a PIC (CKB employee, personal account) photographs their rack **before and after** every working day
  (Monday-Friday); submitted counts as done, a supervisor may reject. Areas are racks (seeded from the CKB racks) or manual locations; late
  entries within 3 working days; on-behalf entries by a lead. **A customer never sees a person's name**: no customer policy on any `ckb_hk_*`
  table, only the `ckb_hk_customer_*` / `ckb_hk_compliance` / `ckb_hk_photo_open` functions, and photos are in `ckb_hk_photos` (no name column),
  not `ckb_evidence`. Never add a name column to what a customer reads. SQL tests 117-118.
- **App access, CKB role and customer scope are three things** (`profiles.apps`, `ckb_user_roles`,
  `ckb_customer_members`). A Shell role grants nothing in CKB; `has_role()` (Shell) now also needs
  the `shell_wms` app, and `is_active()` refuses customer-only accounts (0105).
- **CKB code never touches Shell stock tables or RPCs** (`tests/ckb-isolation.test.ts` enforces it).
  The one exception is the pre-existing rebagging module, which posts to `movements` on aisles CG/CH
  — an open decision, not a pattern to copy.
- **Pages gate with `requireCkb(path)`, routes with `checkCkb(roles)`**; RLS and the RPCs are the
  real authorization. CKB policies use `(select public.account_active())`, not `is_active()`.
- Counts, snapshots, export lines, audit events and evidence are append-only by trigger. A
  correction is a new row (recount, re-export, withdraw), never an edit.
- SAP import mapping and SAP export format are **unverified** until real CKB files exist: keep the
  warnings, never mark them verified in code.

## Gotchas

- **Working tree is dirty.** `lib/allocator/config.ts` (phantom-rack `blockedBins`: full CE33 row,
  CE32 position 02, CE34 position 01 — pillars on the floor; since 0132 they are `NOT_PRESENT` bins in the
  database and the list is only the offline CLI fallback) and `tests/stock-adapter.test.ts` have
  uncommitted edits. `.vercel.bak-allocator/` and `.vercel.bak-ckb-warehouse/` are untracked. Do not
  revert or overwrite them.
- **`npm` `xlsx@0.18.5` has advisories** (prototype pollution / ReDoS) fixed in the official CDN build:
  `npm i https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`. Outstanding before production.
- **Direct thermal printers are black-only.** Label colour mode needs pre-printed labels, a colour
  printer, or the B/W mode in the Label menu.
- **The Alokasi page also takes the raw "Planning Outbound" workbook** (one sheet per day, e.g.
  `1 Oktober 2026`, header on row 4, `TOTAL` rows between shipments, no `WMS`/`MASTER DATA`).
  `pickScheduleSheet` (`browser-input.ts`) picks the run date's sheet (name, else the date cell);
  demand `upp` stays 0 there and is filled from database stock — never default it to 1, the
  allocator would treat every carton as a full pallet. Stock source must be the database.
  `tests/planning-outbound.test.ts`.
- **SheetJS time cells (`cellDates`) are local clock time with Jakarta's 1899 offset (+7:07:12)** —
  read them with `sheetTimeHHMM` (`excel-date.ts`), never `toISOString()` (08:00 became `00:52`
  on the page until 1 Nov 2026). ExcelJS (CLI) returns UTC instead.
- **`Penerimaan` lists one day** (`?date=`): a planned receipt on its `plan_date`, a manual one on its Jakarta creation
  day; unfinished receipts of other days are only counted in a notice. On a planned check, batch / production date /
  expiry are typed once per SKU and copied to its pallets (`lib/inbound/lot.ts`). Production date only for
  drum / pail / IBC / fluidbag (`packOf` != Carton); cartons never carry one.
- **Auto putaway groups by SKU, never by rack name** (`planPutaway`): a rack already holding the SKU first, then a rack
  with no other SKU, then any; ties by distance, free room, then a hash. A rack still never belongs to one SKU.
  Outbound overflow, Bin To Bin and the Putaway upload do not yet respect bins a checked receipt reserved.
- **ABC is a monthly run with history** (0126, `/abc`, `lib/abc.ts`): `abc_ensure_monthly()` computes and applies the
  previous Jakarta month on the first Dashboard or `Kelas ABC` visit of a month (idempotent; a month without picking is
  skipped). Basis = picking lines; the SKU crossing a limit stays in the class below (`classify` mirrors
  `abc_compute`). `abc_runs`/`abc_run_items` are append-only; a run is only ever marked applied. Limits
  `abc_a_pct`/`abc_b_pct` live in `inventory_policy`. `recompute_abc` (0002) is no longer called from the UI.
- **SQL test 82 fails in the full `scripts/sql-test.sh` run** (passes alone, also on 4161365): tests 02/03 do not roll
  back and leave stock in CF21A01/CF39A01, which re-running 0120 refuses. Pre-existing, not a regression.
- **Login and Home are the "floor" screens** (`components/floor`, `.floor-*` in globals.css): navy photo, one yellow
  floor line (`floor` #F5C518 = "the way in" only: the line and its one button; the banner cyan was tried on 1 Nov and
  the user preferred the yellow. Keep it apart from `warn` amber, which means "warning"). Sign-in (Shell WMS, no `next`)
  now lands on `/home`, not `/scan`/`/dashboard`: the login line exits right (`floor-exit`) and the Masuk button folds
  flat into it (`.floor-door`; on a phone it just folds away), then Home's line enters from the left.
  Home's loading skeleton must not draw the line (it would run twice). Module blurbs live in `nav-config.ts`.
- **A Tailwind theme change (`tailwind.config.ts`) needs a dev-server restart AND a recompile of `app/globals.css`**
  (`touch app/globals.css`, or `rm -rf .next/cache`): the webpack cache in `.next` keeps the old compiled CSS across
  restarts (1 Nov: cyan stayed after switching back to yellow and restarting).
- **Never run a second `next dev` in this folder** while the user's is running: both write `.next` and break each
  other (sign-in failed mid-test, 1 Nov). Test from a copy (rsync without `.env*`, symlinked `node_modules`).
- **Putaway is posted the morning after it happens**, so `Tanggal barang datang` defaults to yesterday. Anything
  counting inflow per day (dashboard/home `Karton masuk`, `volume_in_daily`, Buku stok) books a putaway on
  `putaway_arrival_moves.arrival_date`, not `created_at` — use `lib/inbound-day.ts` (0125).
- **Putaway also takes the raw "Rekap inbound <yyyymm>" workbook** (sheets `01`..`31`, plus
  `Pallet ID`). The day sheet sets the arrival date; distinct Pallet IDs into one bin are summed
  into one line (`pallet_lines`); a Pallet ID with no `BIN Location` is still in staging and only
  counted. A pallet row with blank Shipment No. and blank Item Code continues the shipment above it: Item Code,
  Batch No, Expired Date are copied from the shipment's last row with an Item Code (`filled_from`; an empty row or a
  new Shipment No. ends it). Admins type `2-Nov-30`, which Excel stores as **1930**: the page's expiry-vs-batch
  warning catches it, and (0135) when the bin already holds the SKU + batch at the batch-code expiry the row matches
  that line instead of being `bin_occupied`; the date itself is fixed on `Kualitas data`. SQL test 99. The WMS `data putaway` sheet keeps its old rules. `tests/putaway-rekap.test.ts`.
- **Investigasi selisih (0129, `recon/investigate.tsx`, `lib/recon-investigate.ts`)** corrects today's on hand from a
  `Rekonsiliasi SAP` line: `recon_suspect_bins` scores every bin the SKU is in / was ever in (balances walked back from
  today's stock), `recon_check_bin` records a look (append-only), `recon_fix_plan` nets per batch + expiry into Bin To
  Bin + residual FOUND/LOST, `recon_apply_fix` posts it (above the limit: not by a checker). Preview and apply share
  `recon_fix_plan`. A check is stale when the bin's system lines differ from its snapshot (not by timestamps: one
  transaction has one `now()`). The line keeps the day's numbers; `wms_fix` holds what was posted. SQL test 90.
  Since 0139 every gap shown (Selisih, chart, filters, accuracy, `stock_recon_summary`) is what is *left*: the day's gap
  plus `wms_fix` (`openGap` in `lib/sap-compare.ts` = `recon_line_open` in SQL, free first then blocked); `dayGapTotal`
  is the untouched day's gap. A timing gap is closed with `GI otomatis`, never with a stock correction. SQL test 103.
- **Perubahan lokasi (0130, `Audit picking` tab `lokasi`, `lib/location-changes.ts`)**: a trigger on `pick_tasks` writes
  one append-only `pick_location_changes` row whenever a task's effective location (actual-or-planned bin + batch + expiry,
  or a Bin To Bin destination) changes, so a new path that moves a pick is caught without editing it. Copied data, no FK:
  the history outlives a re-planned wave. Who/why come from the `execution_events` sentence of the same transaction
  (joined on `now()` in `pick_location_change_list`), so keep logging that sentence in any new path. Changes before 0130
  were read back from those sentences (source `LOG`); Isi dari picklist ones before 0130 are not recoverable. SQL test 91.
- **On hold at the rack (0164, `Audit picking` per bin, `rack-data.ts` / `rack-audit.tsx`)**: a bin still to count
  (`line_state = 'TODO'`) can be put **On hold** instead of Sesuai / Salah; the inventory team comes back to it at another
  hour. `pick_audit_holds` is append-only, keyed on date + bin + SKU with one active hold (partial unique index);
  `hold_rack_bin` / `release_rack_bin_hold` are the only writers, `pick_audit_hold` lists the active ones, and
  `record_rack_audit` releases the hold in the same transaction as the count. A held bin stays open (`todo`, not `done`)
  and is skipped by the "Hitung satu per satu" walk; it does **not** touch stock, planning or loading. The checker cannot
  hold a bin they picked. SQL test 123, `tests/rack-moves.test.ts`.
- **A koreksi picklist goes with the row it was booked for (0167, `unpost_task`, `picklist_corrections.withdrawn`)**: `Isi dari
  picklist` books the difference as FOUND when the paper takes more than the system has (0057). Undoing that row — `Batalkan
  posting pick`, or entering the same row again with another bin — puts the cartons back and now also withdraws what was only booked
  to make the row possible: a `DATA_ENTRY` adjustment of the same bin + batch + expiry, `ref_id` the FOUND movement, never an edit.
  It is capped by `sheet_have`, so a bin that no longer holds them (they left through another pick) keeps its count task to settle,
  and the correction the undo books for itself ("batalkan Bin To Bin") is never withdrawn. `picklist_corrections.added` is the net,
  `withdrawn` the part taken back, and the Wave page writes `dicabut`; the count task stays OPEN (with no variance left to find).
  8 Dec 2026: after NO 109827131 was re-entered, two cancelled rows left 96 cartons in CC10D01/CC10D02 and SKU 550044709 read
  "WMS lebih 392" instead of 179. SQL test 124.
- **Volume keluar counts a pick on its wave's day** (`volume_out_daily`, 0131): a posted task's litres go to
  `waves.planned_date`, not the posting day (yesterday's wave posted today stayed on today until 8 Nov). Only a picking
  movement without a task falls back to its posting day. Buku stok still books stock on the posting day. SQL test 92.
- **Rak & Lokasi (0132, `/racks`, `lib/racks.ts`, spec `docs/superpowers/specs/2026-11-08-racks-and-locations-design.md`)**:
  every rack bin has a state (`status` + `block_kind`: Aktif / `BLOCKED` / `NOT_PRESENT` pillar / `PLANNED` not built) and
  an owner (`SHELL` / `CKB`; floor locations have none and are shared). "May Shell use this bin" is `bin_usable()` in SQL and
  `usableForShell` in TS — never a zone list or regex again. Changes only through `apply_bin_change` / `set_bin_attrs` /
  `plan_racks` / `activate_planned` / `cancel_planned` (preview twins, reason, `bin_changes` history); `bins` has no write
  policy. `movements_a_bin_guard` refuses stock into NOT_PRESENT/PLANNED bins and any movement on the other side's rack
  (CKB side = `app.ckb_movement` on, or a rebagging job's `ref_id`). The import skips + reports CKB / missing / planned rows
  (`skipped`) and full_sync never zeroes CKB racks. The app passes the database's unusable bins to the engine per run
  (`loadShellBinRules`); `rackLocationPattern` is `C[A-Z]`. SQL tests that use CG / CF21-40A as Shell bins declare
  `owner = 'SHELL'` at their top. SQL tests 93-96, `tests/racks*.test.ts`.
- **CKB blind count (0133, `/ckb/count`, `/ckb/stock-take/[id]/assign`, `lib/ckb/count-rules.ts`)**: lines are assigned to
  counters per location; the `operator` CKB role never reads SAP quantities, adjustments, counts or notes (RLS +
  `ckb_stocktake_tasks`); photo rules per round are enforced by triggers on `ckb_counts` / `ckb_evidence` /
  `ckb_count_tasks` (only sessions with `photo_rules`, i.e. created after 0133). CKB SQL tests that pin 0101 behaviour set
  `photo_rules = false` on their session. `docs/CKB_3PL.md` §5.4b, SQL test 97.
- **Dynamic release (Truk datang) was removed (0146, user decision 18 Nov 2026)**: locking a wave until its truck arrived
  (0141) got in the way because every picklist is printed at once. Waves are never locked; `0141` stays as history and
  `0146` unlocks any locked wave and drops `lock_waves`, `release_waves` and the posting guard. `waves.locked_at` /
  `released_at` stay as inert columns; do not bring the lock back.
- **A full import replaces the stock (0143, user decision 17 Nov 2026)**: `Ganti seluruh stok` zeroes every stock row
  the file does not list, whoever moved it last. 0108's hold (stock the app moved last was kept for an admin) is gone
  from `import_snapshot`: on 16 Nov the file booked another SKU into 26 bins next to a held one, and one bin showed two
  SKUs (rule: one bin, one SKU). So a move recorded only in the app is undone by the next full import — the Excel is
  the stock of record on an import day; do not bring the hold back. Open holds are settled by the next full import
  (`KEPT` when the file lists the stock, else `ZEROED`). Still untouched: bins with rows validation rejected
  (`keep_bins`) and CKB racks; `import_holds` / `resolve_import_holds` remain for those and for history. SQL test 70.
- **Stock Opname Rak, formerly Cek stok rak (0144, `/stockopname`, `lib/stockcheck*.ts`, user request 17 Nov 2026)**: one aisle bin by bin (bay 01 on top,
  40 at the bottom, then level A-E, then position), NOT blind: the system's quantity, batch and expiry are inputs filled
  with what it holds. Typed changes go to `apply_rack_check` in ONE save, all or none: quantity = one adjustment of the
  difference; batch / expiry = the stock moves to its new identity (-q old, +q new, merging when the bin has it; refused
  while an open wave task points at the old identity); `add` = stock found that the system lacks (expiry required).
  Every line carries `expected_qty` (what the page showed): a pick posted meanwhile makes it refuse, never overwrite.
  A save that makes a bin hold a second SKU is refused (one bin, one SKU; a bin that already had two can still be fixed).
  Like 0140 it posts without a second person at any quantity (supervisor / admin, reason, name; no `approved_by_name`).
  A quantity left below what open waves promised is booked and returned as a warning (the wave shows stok kurang).
  The Excel list for the rack (`stockcheck-workbook.ts`, one sheet per aisle, A4 landscape, header repeated) has blank
  columns to write the physical count. SQL test 107, `tests/stockcheck.test.ts`.
  The SKU on a line is an input: typing the physical SKU is a swap, sent as two lines of the same save (the system SKU to 0,
  the physical SKU `add`), so the movement notes read as stock found, not as a swap. **Laporan tab (0145, user request
  18 Nov 2026):** every save writes one append-only `rack_check_reports` row in the same transaction (aisle totals measured
  by the database; the page's summary and system-vs-shelf lines stored as sent). No edit, delete or truncate, even for the
  owner. SQL test 108.
  **Multi-SKU search (9 Dec 2026):** the search box takes a list of SKUs — pasted from a Rekonsiliasi SAP column
  (one per line, or comma / semicolon / space) — and Enter or `Cari semua rak` shows the bins of all of them across
  every rack at once (`lib/sku-search.ts`, max 100; `loadSkus`, `groupSkuStock` in `lib/stockcheck*.ts`): per SKU every
  bin with batch, expiry, quantity, reserved and hold, the totals, MIA beside the stock (never in it), and an SKU with
  no stock kept on the list — the only-in-SAP line. A rack is still checked and saved on its own: the result opens the
  rack with that SKU filtered (`?sku=`), the search follows to the next rack, and Rekonsiliasi SAP's bulk bar links the
  selected SKUs into the same search. `tests/stockcheck-sku-search.test.ts`.
- **Staging (0134, `/staging`, `lib/staging.ts`, spec `docs/superpowers/specs/2026-11-08-staging-handling-design.md`)**:
  a Rekap inbound `STAGE-IN` row (`stagingCode`: any code starting `STAG`) is the `STAGING` bin; a blank `BIN Location`
  is "belum diisi", never staging. `putaway_import_arrival` posts rows into the `STAGING` bin (only that one; floor
  spots `STG_xx` keep `putaway_import`'s checks) additively, and per arrival day + SKU + batch + expiry against what
  that day already booked (`staging_receipts`, append-only): more posts the difference, the same posts nothing, less
  is `staging_less` and posts nothing (a day's sheet is filled in over several passes). The Putaway page re-checks
  before posting when the arrival date changed after the check. Staging stays pickable as the allocator's last resort.
  `staging_to_rack` (Inventory, Admin Inbound, Leader, Admin) is one transfer and checks reserved stock itself, for
  every job: `guard_reserved_stock` lets supervisor-level jobs (Inventory) through. Page age = `received_date`, the
  dashboard tally's rule. SQL test 98, `tests/staging.test.ts`.
- **Block C (0147, generic since 0165, `Rak & Lokasi` tab `Block C`, spec `docs/superpowers/specs/2026-11-20-block-c-floor-storage-design.md`)**:
  a second building with 40 floor slots `FA-01..20` / `FB-01..20` (`bins.site = 'BLOCKC'`, set by `bins_normalize` from the
  code). **Since 0165 the slots are generic: every Block C bin receives every SKU** — the slot holds a stack of up to
  `bins.capacity` pallets (positions x stack height, set via `set_bin_attrs` / the bin-change flow; `PALLETS_PER_SLOT` in
  `config/warehouse.ts` is the one table, `Drum` 3, carton / IBC / fluid bag / the rest 2). The 0147 dedicated-SKU model
  is gone (`bins.assigned_sku` dropped, `is_block_c_sku` / `assign_block_c_slots` dropped). `movements_a_site_guard` is
  the one rule: stock enters a Block C slot when the stack fits, any SKU; and since 0166 a Block C slot never sends
  stock back out — a Bin To Bin from a Block C slot into any bin outside Block C (an Oso 5 rack, staging, ...) is
  refused, Block C -> Block C being the only move between slots. **Picking (phase 2):** FEFO stays global,
  `selectNextBin` is untouched. A slot is a STACK (up to 3 pallets, one batch and expiry): `toLedgers` (binselect.ts)
  splits it into one sealed ledger per full pallet plus one open ledger for the loose part, and `palletKind`
  (allocator.ts) applies the same rule in the replay (full pallets = floor(qty / upp), loose = qty % upp). No pickface,
  no replenishment, no Bin To Bin, no double-pick report for `FA`/`FB`; two whole pallets of one stack stay two forklift
  rows (`mergeSameBinRows`). Each shipment gets a separate Block C picklist `PL-<shipment>-BC` (`site: 'BLOCKC'`,
  forklift and handpick together, after its Oso 5 list in the one fixed order, route FA down / FB up:
  `blockCSequenceKey`), also on the Wave-page reprint (`picklistsFromTasks`). SQL test 110, `tests/block-c-allocator.test.ts`.
  `import_snapshot` turns the guard off and books the file as the stock of record (since 0165 no Block C row can break a
  rule, so the returned `site_warnings` array stays empty) — the goods are on the floor. STAGING / QUARANTINE count as Oso 5.
  SQL test 109-111, `tests/block-c.test.ts`.
  **3D (0148):** `layout.block_c` (origin, slot_pitch_m, lane_gap_m, pallet_height_m, lanes) places the slots in their own
  area (`recompute_bin_positions`; the generic floor row excludes `site = 'BLOCKC'`, so STAGING / QUARANTINE do not move).
  `saveLayoutAction` must keep `block_c` when it rewrites the layout. The scene draws slots with their own instanced mesh
  (`BlockCSlots`, box height = stacked pallets via `lib/block-c-view.ts`); do not draw them with the rack pallet mesh.
- **MIA, Missing In Action (0152-0154, `Inventory` tab `MIA`, `lib/mia.ts`, `Investigasi selisih` Step 4)**: the bin `MIA`
  (zone `MIA`) holds stock nobody can find; it is **not stock on the shelves**. It stays out of the SAP comparison
  (`wms_stock_by_sku`, `_at`, `_day`), out of `inventory_detail` / `bin_summary` (so Stok, FEFO, dashboard, 3D, Wave page),
  out of the daily WMS report and the Buku stok book, and out of the 3D floor row; `inventory_detail_all` keeps it
  (Lacak batch reads that one, as location `MIA`). `/bin/MIA` redirects to the tab. Never read MIA stock as a bin of the
  floor, never add it to a total. A full import never zeroes it; Excel files cannot list it (not in `FLOOR_LOCATIONS`).
  Stock enters or leaves only through `mia_move_in` (rack -> MIA), `mia_book` (nothing -> MIA, SAP expects it),
  `mia_find` (MIA -> rack, one SKU per rack bin) and `mia_clear` (written off, SAP document in the note);
  `movements_a_mia_guard` refuses every other movement unless `app.mia_movement` is on. Jobs `inventory` and `admin`
  only (`mia_require_actor`), **no second person at any quantity** (user decision 24 Nov 2026; the movements carry no
  `approved_by_name`, so "nobody approved" stays visible), but a move still cannot cut into stock an open wave
  reserved or a hold keeps. Every call is one append-only `mia_events` row; from Investigasi it also moves the line's
  `wms_fix` (move in: minus, find: plus; book: unchanged) with cause `MIA`. A case older than 7 days (`MIA_ALERT_DAYS`)
  is flagged. Step 1 of Investigasi now ranks bins by gap sign and UPP (`lib/recon-suspect-plan.ts`: plus >= 1 pallet =
  every bin holding the SKU, plus < 1 pallet = pickface / level A; minus = the picklist of a chosen wave day, plus
  pickface / level A when < 1 pallet; fallback = every pickface bin; exactly one pallet counts as a pallet).
  SQL tests 112-114, `tests/mia.test.ts`, `tests/recon-suspect-plan.test.ts`.
- **Laporan gudang (0137, `recon/manager-report.tsx`)**: the `Cocok` filter of a `Rekonsiliasi SAP` shows the manager's
  report instead of the list: SAP vs WMS accuracy and a per-SKU sheet from that reconciliation, plus rack occupancy *now*
  from `rack_occupancy()` (locations = rack bins `bin_usable` for Shell; bays wholly lent to CKB are left off; litres =
  qty x `items.volume_l`, target `inventory_policy.target_volume_l`). `RETN` (0136) is a returns floor location, zone
  `RETURN`, never picked. SQL tests 100, 101; `scripts/sql-test.sh` now also runs three-digit test numbers.
- **Inventory → `Stok` adjusts without a second person (0140, user decision 16 Nov 2026)**: its `Adjust` button
  (`AdjustLineButton direct`) posts above `adjust_approval_qty` through `adjust_stock_line` (existing stock line only,
  supervisor / admin, reason + name; the movement has no `approved_by_name`). The limit still holds everywhere else,
  including the same button on `Koreksi picklist`. The tab also lists empty Shell rack bins with quantity 0 (`emptyRack`:
  in `Per lokasi` after the stock, under `Per SKU` only when the search finds them; no adjust buttons). SQL test 104.
- **Lacak batch (`/trace`, `lib/trace.ts`, `tests/trace.test.ts`)**: one search box. An exact batch code opens the
  trace; anything else (part of a code, a SKU, a bin, a word of the description) lists the matching batches
  (`buildCandidates`). Everything on the screen and in the Excel download is derived in `lib/trace.ts` from four reads
  (stock, movements, open wave tasks, holds), so the two cannot disagree: add a column in both `positionRows` /
  `historyRows` and the table. `Posisi sekarang` is the first tab: one card per expiry date with its bins, then a row per
  bin + SKU + expiry (never merged) with reserved / held / available as on Inventory → `Stok`. Times use
  `jakartaDateTime` (explicit time zone, same text on server and browser). `Saldo batch` is by the movements alone; a
  gap against on hand is reported as info, not an error (identity corrections move history to another batch code).
- **Lacak batch → `Daftar batch per SKU` (`/trace?mode=sku`, `lib/trace-sku.ts`, `trace-sku.tsx`, `tests/trace-sku.test.ts`)**:
  answers a principal's "send batch number, production and expiry date of these materials". The request is pasted as it
  is (e-mail table, Excel rows, bare list) or uploaded; `parseSkuRequest` reads 9-digit material numbers, the first
  text after each as its name and the first number as its quoted stock (later numbers, e.g. a phone number in the
  signature, are ignored). One line per material + batch + expiry; production date from the batch code, else expiry
  minus the item's shelf life and labelled as an estimate. Read-only, queried from the browser in groups of 100 SKUs.
  WMS stock here is every location (rack, staging, quarantine), compared with the quoted figure as WMS minus request.
- **Riwayat barang (`/item/[sku]`, `lib/item-history.ts`, `lib/item-history-data.ts`, `tests/item-history.test.ts`)**:
  one item's whole transaction record — the traceability sheet a principal or an auditor asks for, and the mass balance
  they check first: opening + received − shipped ± adjustments = on hand, with any gap printed as a number, never
  smoothed. It is a report over `movements`, not a second ledger: `loadItemReport` reads the ledger once and the page and
  `/api/item/[sku]/export` both derive from `itemSheets`, so screen and .xlsx cannot disagree. The filters (date window,
  type, batch, bin, free text) narrow the **stock card only**; the summary, one-up (receipts + transporter), one-down
  (shipment + DO + planned vs loaded truck), the batch ladder and the exceptions are always all-time. `movements.ref_id` is
  polymorphic and is read as a receipt id **only** on `type = 'inbound'`; a picking row still carries no SKU of its own, so
  one-down keys on shipment alone. On hand is `inventory_detail_all` (MIA included, so the identity holds) and MIA is
  surfaced as an exception instead. `pageAllowed` maps `/item` → `/trace` the way `/bin` maps to `/scan`: hiding the link
  is not authorization, RLS is. Entry points are the SKU cell on Inventory → `Per SKU` and on `Mutasi`.
- **`npm test` chain had `&&&&`** from 1d1c966 to 9 Nov (the whole chain failed with a shell syntax error, so nothing
  ran). After editing the chain, run `npm test` once and check it gets past the first file.
- **WMS sheet `on hand` = `Qty` + `putaway`** (morning stock incl. yesterday's putaway, the app's inbounds and the day's
  `Selisih hitung`; excludes `PICK` / `b out` / `b in'`). `Remain Qty` subtracts the day's picks. To rebase stock on a
  mid-day file without losing the day's work: target = file on hand + picking/transfer movements since the last import,
  booked through `import_snapshot` (done 9 Nov with `STAGING` kept, see memory `production-supabase`). The Import page's
  replace mode would wipe the day's posted picks.
- **Data issues are real, not hypothetical** — `docs/DATA_ISSUES.md`: bin CC01C01 holds `#VALUE!`,
  CE08A01 expired in 1930, batches CD39C01/C02 that Excel read as dates, 129 bins with qty 0, 57
  duplicate `Lokasi` rows. Column mapping is `docs/DATA_MAPPING.md`. Import
  reports these; it does not reject them, and neither should you — the goods are physically there.
- **11 go-live assumptions in README §1 are still assumptions.** Rack 3D dimensions, ABC classes, racks CC19/CC20/CE33, and the 90-day near-expiry threshold all need field confirmation. Do not treat them as settled. (Aisle CG/CH left this list on 21 Oct 2026 — physically confirmed as the CKB 3PL area, `0086_reopen_aisle_cg_ch.sql`.)
- **Docs:** `README.md` (features, setup, phase-by-phase, design decisions) · `docs/ALLOCATOR.md`
  (FEFO spec) · `docs/INVENTORY_CONTROL.md` · `docs/DATA_ISSUES.md` · `docs/DATA_MAPPING.md` ·
  `docs/archive/allocator/` is **obsolete** — it describes code that has been replaced.