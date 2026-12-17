/**
 * Every business rule the allocator obeys lives here. Change a value, change
 * the behaviour — no rule is hardcoded inside the engine.
 */
export interface AllocatorConfig {
  /** Date the allocation is run for (shelf-life and aging are measured from this). */
  asOf: Date;

  // ---- FEFO / shelf life -------------------------------------------------
  /** Refuse stock with fewer than this many days of life left at asOf. */
  minRemainingShelfLifeDays: number;
  /** Per-SKU override of minRemainingShelfLifeDays (item master, min_dispatch_days). */
  minRemainingShelfLifeDaysBySku: Record<string, number>;
  /** Flag (but still pick) stock below this many days. */
  nearExpiryWarningDays: number;
  /** Warn when one demand line ends up spanning more than one expiry date. */
  warnOnMixedExpiryPerLine: boolean;

  // ---- Pallet handling ---------------------------------------------------
  /**
   * For the loose remainder (qty % upp), pick from an already-opened bin
   * before breaking a sealed pallet. Applied inside the earliest-expiry group
   * only, so FEFO is never violated.
   */
  preferOpenPalletForRemainder: boolean;
  /**
   * Best-fit: among open bins of the earliest expiry, take the smallest one
   * that can still cover the need — clears fragments out of the rack.
   */
  bestFitOpenPallets: boolean;

  // ---- Location eligibility ---------------------------------------------
  /** Only locations matching this are pickable (rack bins). */
  rackLocationPattern: RegExp;
  /**
   * Block C floor slots (0147, FA-01..FB-20): pickable like a rack bin, but a slot is a STACK of pallets of one
   * SKU, not one pallet, and it has no pickface, no replenishment and no Bin To Bin (the SKU can never go to Oso 5).
   * They are picked on their own picklist per shipment and walked in `blockCLanes` order.
   */
  blockCLocationPattern: RegExp;
  /** Walking order of the Block C lanes: down the first lane, back up the second (serpentine). */
  blockCLanes: string[];
  /** Locations excluded even if they match the pattern. */
  excludedLocations: string[];
  /**
   * Outbound staging — stock here is already out of the rack. It covers what
   * the rack bins cannot (see allocator.ts), as a hand pick.
   */
  stagingLocations: string[];
  /** Floor staging lanes (STG_01..), treated like stagingLocations. */
  stagingLanePattern: RegExp;
  /** Bin statuses that are pickable. */
  pickableStatuses: string[];
  /** Specific bins on hold (cycle count, damage, blocked). */
  blockedBins: string[];

  // ---- Pick path ---------------------------------------------------------
  /** Walking order of aisles. */
  aisleSequence: string[];
  /**
   * Bays per face of a back-to-back rack block (WSM SUB 2: 20). Bay 21 is
   * directly behind bay 01. 0 = each aisle is one single-sided row.
   */
  baysPerSide: number;
  /** Reverse bay direction on every second aisle (no empty walk back). */
  serpentine: boolean;
  /** Ground level first within a bay. */
  levelSequence: string[];

  // ---- Task shaping ------------------------------------------------------
  /** Emit forklift (pallet) and handpick (case) work as separate picklists. */
  splitPalletAndCaseTasks: boolean;
  /** Split a picklist that exceeds this many lines (0 = never). */
  maxLinesPerPicklist: number;
  /** Order shipments by slot time, then shipment number. */
  sequenceShipmentsBySlot: boolean;

  // ---- Pickface replenishment ---------------------------------------------
  /**
   * Which rack levels are eligible for pickface assignment.
   * Only bins with a level in this list will be auto-derived as pickfaces.
   * Default: ['A'] — only ground floor (Level A) bins are pickfaces.
   * Levels B-F are always bulk/reserve stock.
   */
  pickfaceLevels: string[];
  /**
   * Bins reserved as a SKU's dedicated outbound pickface don't get auto-derived
   * or drawn from as a replenishment source. Keyed by SKU when set by an admin.
   */
  pickfaceOverrides: Record<string, string>;
  /**
   * Top a pickface up to this many cartons (a full pallet's worth by default —
   * pass a number to override every SKU, or leave 'upp' to use each SKU's own
   * pallet size).
   */
  pickfaceTargetQty: number | 'upp';

  // ---- Relocation event ordering -------------------------------------------
  /**
   * Determines the order in which pallet-break / relocation-to-pickface events
   * are assigned when a bulk bin is split across multiple waves.
   *
   * - 'picklistNumber' (default): the lowest-numbered picklist/wave owns the
   *   break event, matching the order pickers actually work in.
   * - 'allocationOrder': the allocator's internal demand-processing order
   *   determines which wave owns the break (legacy behaviour).
   */
  relocationOrderBasis: 'picklistNumber' | 'allocationOrder';
}

export const DEFAULT_CONFIG: AllocatorConfig = {
  asOf: new Date(),

  minRemainingShelfLifeDays: 0,
  minRemainingShelfLifeDaysBySku: {},
  nearExpiryWarningDays: 365,
  warnOnMixedExpiryPerLine: true,

  preferOpenPalletForRemainder: true,
  bestFitOpenPallets: true,

  // CA01A01 → aisle CA, bay 01, level A, position 01. CA–CF are the Shell
  // aisles; CG/CH physically exist as the CKB 3PL area (0086) and are
  // deliberately excluded from Shell picking: the FEFO route never goes there.
  // 0132: any aisle C? may hold Shell racks (new aisles are added on Rak & Lokasi); which bins Shell may
  // use comes from the database (state + owner), passed in as blockedBins / bin_status.
  rackLocationPattern: /^C[A-Z]\d{2}[A-F]\d{2}$/,
  blockCLocationPattern: /^F[A-Z]-\d{2}$/,
  blockCLanes: ['FA', 'FB'],
  excludedLocations: ['STAGING', 'STAGING_INB', 'STAGING_OUT', 'Quarantine', 'QUARANTINE'],
  stagingLocations: ['STAGING', 'STAGING_OUT'],
  stagingLanePattern: /^STG_\d{2}$/,
  pickableStatuses: ['Aktif', 'AKTIF', 'ACTIVE'],
  /**
   * Offline fallback only. Since 0132 the database is the source of truth: the pillars (CE33, CE32
   * position 02, CE34 position 01) are NOT_PRESENT bins there, and the app passes every bin Shell may
   * not use into this list for each run (lib/racks.ts shellBinRules). Kept for a CLI run on a workbook
   * that never sees the database.
   */
  blockedBins: [
    'CE33A01', 'CE33A02', 'CE33B01', 'CE33B02', 'CE33C01',
    'CE33C02', 'CE33D01', 'CE33D02', 'CE33E01', 'CE33E02', 'CE33F01', 'CE33F02',
    'CE32A02', 'CE32B02', 'CE32C02', 'CE32D02', 'CE32E02', 'CE32F02',
    'CE34A01', 'CE34B01', 'CE34C01', 'CE34D01', 'CE34E01', 'CE34F01',
    // Level A of CF21-CF40 holds the CKB 3PL's goods (29 Oct 2026, migration 0120 blocks them in the DB).
    ...Array.from({ length: 20 }, (_, i) => [`CF${21 + i}A01`, `CF${21 + i}A02`]).flat(),
  ],

  aisleSequence: ['CA', 'CB', 'CC', 'CD', 'CE', 'CF', 'CG'],
  baysPerSide: 20,
  serpentine: true,
  levelSequence: ['A', 'B', 'C', 'D', 'E', 'F'],

  splitPalletAndCaseTasks: true,
  maxLinesPerPicklist: 0,
  sequenceShipmentsBySlot: true,

  pickfaceLevels: ['A'],
  pickfaceOverrides: {},
  pickfaceTargetQty: 'upp',

  relocationOrderBasis: 'picklistNumber',
};

export function withConfig(overrides: Partial<AllocatorConfig> = {}): AllocatorConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

export const MS_PER_DAY = 86_400_000;

export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / MS_PER_DAY);
}

export function isStagingLocation(location: string, config: AllocatorConfig): boolean {
  const loc = location.trim().toUpperCase();
  return config.stagingLocations.some((x) => loc === x.toUpperCase()) || config.stagingLanePattern.test(loc);
}

/** A Block C floor slot (FA-01), the location of a stack of pallets of one SKU. */
export function isBlockCLocation(location: string, config: Pick<AllocatorConfig, 'blockCLocationPattern'>): boolean {
  return config.blockCLocationPattern.test(location.trim().toUpperCase());
}

/**
 * Stand-in expiry for staging stock the WMS sheet lists without one. It sorts
 * after every real date and prints as "-" (expiryText).
 */
export const NO_EXPIRY = new Date(Date.UTC(9999, 11, 31));

/** Minimum days of life left for a SKU to be dispatched. */
export function minShelfLifeDays(sku: string, config: AllocatorConfig): number {
  return config.minRemainingShelfLifeDaysBySku?.[sku] ?? config.minRemainingShelfLifeDays;
}

export function hasExpiry(d: Date): boolean {
  return d.getTime() !== NO_EXPIRY.getTime();
}

/** 'YYYY-MM-DD', or '-' for NO_EXPIRY. */
export function expiryText(d: Date): string {
  return hasExpiry(d) ? d.toISOString().slice(0, 10) : '-';
}
