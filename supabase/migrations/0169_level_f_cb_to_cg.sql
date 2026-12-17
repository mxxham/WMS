-- =====================================================================
-- 0169  Level F for aisles CB..CG (and the functions that list rack levels)
--
-- 17 Dec 2026: the owner wants a sixth level (F) on every rack from CB
-- through CG. Level F mirrors the level E position above it for the same
-- zone / rack / position: status, block_kind, block_reason, owner, site,
-- capacity and abc_class follow the E bin. That adds 476 bins (80 CB,
-- 76 CC, 80 CD, 80 CE, 80 CF, 80 CG), including the four CE pillars
-- (CE33F01/02, CE32F02, CE34F01) as NOT_PRESENT so the CE grid stays
-- complete. CG's blocked Shell / CKB rows stay blocked / CKB.
--
-- No stock moves: F bins start empty. Recompute positions so F sits one
-- level_height_m above E (bins_normalize and movement guards are
-- level-agnostic). Log one CREATED change set for the new bins.
--
-- The rack-level validation is widened in the four functions that spelled
-- out A..E: mia_find and staging_to_rack accept F rack codes; plan_racks_preview
-- accepts a contiguous prefix of A..F; dashboard_summary reports a level-F
-- column and zone cells.
-- =====================================================================

-- 1. Level-F bins, mirroring each level-E bin in CB..CG.
with v_set as (select gen_random_uuid() as id),
ins as (
  insert into public.bins (bin_code, zone, rack, level, position, abc_class, capacity,
                           status, block_kind, block_reason, owner, site)
  select substr(b.bin_code, 1, 4) || 'F' || substr(b.bin_code, 6, 2),
         b.zone, b.rack, 'F', b.position, b.abc_class, b.capacity,
         b.status, b.block_kind, b.block_reason, b.owner, b.site
  from public.bins b
  where b.zone in ('CB', 'CC', 'CD', 'CE', 'CF', 'CG')
    and b.level = 'E'
    and b.rack is not null
    and b.bin_code ~ '^C[A-Z][0-9]{2}E[0-9]{2}$'
  on conflict (bin_code) do nothing
  returning bin_code
)
insert into public.bin_changes (change_set, bin_code, field, old_value, new_value, reason, changed_by_name)
select (select id from v_set), bin_code, 'CREATED', null, 'Level F (migrasi 0169)', 'level F CB-CG (0169)', 'migrasi 0169'
from ins;

-- 2. Functions that validate or report rack levels.
-- dashboard_summary: level F joins the occupancy levels list.
create or replace function public.dashboard_summary(
  p_today date default current_date,
  p_near_expiry_days int default 90,
  p_cal_years int default 2,
  p_risky_limit int default 25,
  p_shelf_keys text[] default array['expired','d90','d180','d365','y2','y3','more','none'],
  p_shelf_max numeric[] default array[-1,90,180,365,730,1095]::numeric[]
) returns jsonb
language sql stable security invoker set search_path = public as $$
with bins as materialized (
  select zone, rack, level, total_qty, status, block_kind, owner from public.bin_summary
), inv as materialized (
  select id, bin_code, zone, sku, description, uom, upp, item_abc, batch_lot, quantity,
         expiry_date, received_date, days_remaining
  from public.inventory_detail
),
-- ---- occupancy ------------------------------------------------------------
rack_bins as materialized (
  select zone, level, total_qty > 0 as occupied
  from bins
  -- 0132: positions Shell can use (active, owned by Shell); CKB 3PL, blocked, missing and planned are counted apart.
  where rack is not null and rack <> '' and status = 'active' and owner = 'SHELL'
),
bin_tally as (
  select count(*)::int as total,
         (count(*) filter (where total_qty > 0))::int as occupied,
         (count(*) filter (where block_kind = 'BLOCKED'))::int as blocked,  -- 0132: pillars and plans counted apart
         (count(*) filter (where owner = 'CKB'))::int as ckb,
         (count(*) filter (where block_kind = 'NOT_PRESENT'))::int as not_present,
         (count(*) filter (where block_kind = 'PLANNED'))::int as planned
  from bins
),
rack_tally as (
  select count(*)::int as total, (count(*) filter (where occupied))::int as occ from rack_bins
),
levels as (
  select l.level, l.ord from unnest(array['A','B','C','D','E','F']) with ordinality as l(level, ord)
),
zone_tally as (
  select zone, count(*)::int as total, (count(*) filter (where occupied))::int as occ
  from rack_bins group by zone
),
cell_tally as (
  select zone, level, count(*)::int as total, (count(*) filter (where occupied))::int as occ
  from rack_bins where level in (select level from levels) group by zone, level
),
level_tally as (
  select level, count(*)::int as total, (count(*) filter (where occupied))::int as occ
  from rack_bins where level in (select level from levels) group by level
),
-- ---- stock by ABC class ---------------------------------------------------
abc_tally as (
  select coalesce(item_abc, '–') as k, coalesce(sum(quantity), 0) as qty, count(distinct sku)::int as skus
  from inv group by 1
),
-- ---- near expiry ----------------------------------------------------------
risky_rows as materialized (
  select id, bin_code, sku, description, uom, batch_lot, quantity, expiry_date, days_remaining
  from inv where days_remaining is not null and days_remaining <= p_near_expiry_days
),
risky_tally as (
  select count(*)::int as cnt,
         coalesce(sum(quantity), 0) as qty,
         (count(*) filter (where days_remaining < 0))::int as expired_cnt,
         coalesce(sum(quantity) filter (where days_remaining < 0), 0) as expired_qty,
         (count(*) filter (where days_remaining >= 0))::int as near_cnt,
         coalesce(sum(quantity) filter (where days_remaining >= 0), 0) as near_qty,
         (count(distinct sku) filter (where days_remaining >= 0))::int as near_skus,
         min(days_remaining) filter (where days_remaining >= 0) as near_min_days
  from risky_rows
),
nodate_tally as (
  select count(*)::int as cnt, coalesce(sum(quantity), 0) as qty from inv where expiry_date is null
),
-- ---- staging (dock-to-stock stand-in) -------------------------------------
staging_tally as (
  select count(*)::int as cnt,
         coalesce(sum(quantity), 0) as qty,
         min(received_date) as oldest,
         coalesce(sum(quantity) filter (where received_date is not null and p_today - received_date <= 0), 0) as lt1,
         coalesce(sum(quantity) filter (where received_date is not null and p_today - received_date between 1 and 2), 0) as d12,
         coalesce(sum(quantity) filter (where received_date is not null and p_today - received_date > 2), 0) as d3p
  from inv where zone = 'STAGING'
),
-- ---- shelf life: every stock row in its horizon bucket ---------------------
shelf_bucket as (
  select v.quantity, v.sku,
    case
      when v.days_remaining is null then p_shelf_keys[array_length(p_shelf_keys, 1)]
      else coalesce(
        (select p_shelf_keys[k.i]
           from generate_subscripts(p_shelf_max, 1) as k(i)
          where v.days_remaining <= p_shelf_max[k.i]
          order by k.i limit 1),
        p_shelf_keys[greatest(array_length(p_shelf_keys, 1) - 1, 1)])
    end as key
  from inv v
),
shelf_tally as (
  select key, count(*)::int as cnt, coalesce(sum(quantity), 0) as qty, count(distinct sku)::int as skus
  from shelf_bucket group by key
),
-- ---- expiry calendar -------------------------------------------------------
cal_tagged as (
  select v.quantity, v.sku, v.expiry_date,
    case when p_cal_years > 2
      then to_char(date_trunc('quarter', v.expiry_date::timestamp), 'YYYY-"Q"Q')
      else to_char(v.expiry_date, 'YYYY-MM') end as ym
  from inv v where v.expiry_date is not null
),
cal_buckets as (
  select g.i as ord,
    case when p_cal_years > 2
      then to_char(date_trunc('quarter', p_today::timestamp) + make_interval(months => g.i * 3), 'YYYY-"Q"Q')
      else to_char(date_trunc('month', p_today::timestamp) + make_interval(months => g.i), 'YYYY-MM') end as ym
  from generate_series(0, case when p_cal_years > 2 then p_cal_years * 4 else p_cal_years * 12 end - 1) as g(i)
),
cal_tally as (
  select b.ym, b.ord, coalesce(sum(t.quantity), 0) as qty, count(distinct t.sku)::int as skus
  from cal_buckets b left join cal_tagged t on t.ym = b.ym
  group by b.ym, b.ord
),
expired_tally as (
  select coalesce(sum(quantity), 0) as qty from cal_tagged where expiry_date < p_today
),
later_tally as (
  select coalesce(sum(t.quantity), 0) as qty
  from cal_tagged t
  where t.expiry_date >= p_today
    and not exists (select 1 from cal_buckets b where b.ym = t.ym)
),
-- ---- top SKUs by stock -----------------------------------------------------
sku_tally as (
  select v.sku,
         (array_agg(v.description order by v.id))[1] as description,
         (array_agg(v.uom order by v.id))[1] as uom,
         sum(v.quantity) as qty,
         sum(case when v.upp is not null and v.upp <> 0 then v.quantity / v.upp else 0 end) as pallets,
         count(distinct v.bin_code)::int as bins,
         (array_agg(v.id order by v.id))[1] as first_id
  from inv v group by v.sku
),
top_skus as (
  select * from sku_tally order by qty desc, first_id limit 10
)
select jsonb_build_object(
  'bins', jsonb_build_object(
    'total', b.total, 'occupied', b.occupied, 'blocked', b.blocked,
    'ckb', b.ckb, 'not_present', b.not_present, 'planned', b.planned,
    'rack_total', rb.total, 'rack_occupied', rb.occ),
  'planned', (
    select coalesce(jsonb_agg(jsonb_build_object('zone', p.zone, 'owner', p.owner, 'positions', p.n) order by p.zone collate "C", p.owner), '[]'::jsonb)
    from (select zone, owner, count(*)::int as n from bins where block_kind = 'PLANNED' group by zone, owner) p),
  'levels', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'level', l.level, 'total', coalesce(t.total, 0), 'occ', coalesce(t.occ, 0)) order by l.ord), '[]'::jsonb)
    from levels l left join level_tally t on t.level = l.level),
  'zones', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'zone', z.zone, 'total', z.total, 'occ', z.occ,
             'cells', (
               select coalesce(jsonb_agg(jsonb_build_object(
                        'level', l.level, 'total', coalesce(c.total, 0), 'occ', coalesce(c.occ, 0)) order by l.ord), '[]'::jsonb)
               from levels l left join cell_tally c on c.zone = z.zone and c.level = l.level)) order by z.zone collate "C"), '[]'::jsonb)
    from zone_tally z),
  'abc', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'k', k.k, 'qty', coalesce(t.qty, 0), 'skus', coalesce(t.skus, 0)) order by k.ord), '[]'::jsonb)
    from (select a.k, a.ord from unnest(array['A','B','C','–']) with ordinality as a(k, ord)) k
    left join abc_tally t on t.k = k.k),
  'stock', jsonb_build_object('no_date_rows', n.cnt, 'no_date_qty', n.qty),
  'risky', jsonb_build_object(
    'count', r.cnt, 'qty', r.qty,
    'expired_count', r.expired_cnt, 'expired_qty', r.expired_qty,
    'near_count', r.near_cnt, 'near_qty', r.near_qty,
    'near_skus', r.near_skus, 'near_min_days', r.near_min_days,
    'rows', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'bin_code', x.bin_code, 'sku', x.sku, 'description', x.description, 'uom', x.uom,
               'batch_lot', x.batch_lot, 'quantity', x.quantity, 'expiry_date', x.expiry_date,
               'days_remaining', x.days_remaining) order by x.days_remaining, x.id), '[]'::jsonb)
      from (select * from risky_rows order by days_remaining, id limit greatest(p_risky_limit, 0)) x)),
  'staging', jsonb_build_object(
    'rows', s.cnt, 'qty', s.qty, 'oldest_received_date', s.oldest,
    'aging', jsonb_build_object('lt1', s.lt1, 'd1_2', s.d12, 'd3p', s.d3p)),
  'shelf', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'key', k.key, 'qty', coalesce(t.qty, 0), 'rows', coalesce(t.cnt, 0), 'skus', coalesce(t.skus, 0)) order by k.ord), '[]'::jsonb)
    from unnest(p_shelf_keys) with ordinality as k(key, ord)
    left join shelf_tally t on t.key = k.key),
  'expiry', jsonb_build_object(
    'expired_qty', e.qty, 'later_qty', l.qty,
    'buckets', (
      select coalesce(jsonb_agg(jsonb_build_object('ym', cb.ym, 'qty', cb.qty, 'skus', cb.skus) order by cb.ord), '[]'::jsonb)
      from cal_tally cb)),
  'top_skus', (
    select coalesce(jsonb_agg(jsonb_build_object(
             'sku', t.sku, 'description', t.description, 'uom', t.uom,
             'qty', t.qty, 'pallets', t.pallets, 'bins', t.bins) order by t.qty desc, t.first_id), '[]'::jsonb)
    from top_skus t)
)
from bin_tally b, rack_tally rb, risky_tally r, nodate_tally n, staging_tally s,
     expired_tally e, later_tally l
$$;

-- plan_racks_preview: levels may now run A..F.
create or replace function public.plan_racks_preview(p_aisle text, p_bays int, p_levels text[], p_owner text)
returns table (bin_code text, rack text, level text, "position" text, "exists" boolean)
language plpgsql stable security definer set search_path = public as $$
declare v_aisle text := upper(trim(coalesce(p_aisle, ''))); v_levels text[];
begin
  if v_aisle !~ '^C[A-Z]$' then raise exception 'Kode aisle harus seperti CI (C + satu huruf)'; end if;
  if p_bays is null or p_bays not between 1 and 20 then raise exception 'Jumlah bay per sisi harus 1-20'; end if;
  select array_agg(distinct upper(trim(l)) order by upper(trim(l))) into v_levels from unnest(p_levels) l;
  if v_levels is null or not (v_levels <@ array['A','B','C','D','E','F'])
     or v_levels <> (array['A','B','C','D','E','F'])[1:cardinality(v_levels)] then
    raise exception 'Level harus mulai dari A dan berurutan (A, A-B, ... A-F)';
  end if;
  if p_owner not in ('SHELL', 'CKB') then raise exception 'Pemilik % tidak dikenal', p_owner; end if;
  return query
    select v_aisle || to_char(r, 'FM00') || l || to_char(p, 'FM00'), to_char(r, 'FM00'), l, to_char(p, 'FM00'),
           exists (select 1 from public.bins b where b.bin_code = v_aisle || to_char(r, 'FM00') || l || to_char(p, 'FM00'))
    from (select generate_series(1, p_bays) as r union all select generate_series(21, 20 + p_bays)) rr,
         unnest(v_levels) l, generate_series(1, 2) p
    order by 2, 3, 4;
end $$;

-- staging_to_rack: a level-F rack bin is a valid destination.
create or replace function public.staging_to_rack(p_from_bin text, p_sku text, p_batch text, p_expiry date,
  p_qty numeric, p_to_bin text, p_by_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_from public.bins%rowtype; v_to text := upper(trim(coalesce(p_to_bin, ''))); v_to_id uuid; v_item uuid;
  v_batch text := coalesce(p_batch, ''); v_inv public.inventory%rowtype; v_reserved numeric; v_waves text; v_mov uuid;
begin
  if not (public.is_active() and public.has_job(array['inventory','admin_inbound','leader','admin'])) then
    raise exception 'Akses ditolak';
  end if;
  select * into v_from from public.bins where bin_code = upper(trim(coalesce(p_from_bin, '')));
  if v_from.id is null or v_from.zone is distinct from 'STAGING' then
    raise exception 'Bukan lokasi staging: %', p_from_bin;
  end if;
  if v_to !~ '^C[A-Z][0-9]{2}[A-F][0-9]{2}$' then raise exception 'Tujuan harus lokasi rak: %', p_to_bin; end if;
  select id into v_to_id from public.bins where bin_code = v_to;
  if v_to_id is null then raise exception 'Lokasi rak tidak ditemukan: %', v_to; end if;
  select id into v_item from public.items where sku = trim(coalesce(p_sku, ''));

  select * into v_inv from public.inventory
  where bin_id = v_from.id and item_id = v_item and batch_lot = v_batch and expiry_date is not distinct from p_expiry
  for update;
  if p_qty is null or p_qty <= 0 or p_qty > coalesce(v_inv.quantity, 0) then
    raise exception 'Jumlah melebihi stok di staging (% tersedia)', coalesce(v_inv.quantity, 0);
  end if;

  select coalesce(sum(t.quantity), 0), string_agg(distinct w.wave_no || ' (' || w.planned_date || ')', ', ')
    into v_reserved, v_waves
  from public.open_pick_tasks t join public.waves w on w.id = t.wave_id
  where t.from_bin_id = v_from.id and t.item_id = v_item and t.batch_lot = v_batch
    and t.expiry_date is not distinct from p_expiry;
  if v_inv.quantity - p_qty < v_reserved then
    raise exception 'Stok ini dipesan % unit untuk wave %. Kerjakan lewat halaman Wave.', v_reserved, v_waves;
  end if;

  insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, to_bin_id, expiry_date, received_date, note, by_name)
  values ('transfer', v_item, v_batch, p_qty, v_from.id, v_to_id, p_expiry, v_inv.received_date, 'Dari staging',
          nullif(trim(coalesce(p_by_name, '')), ''))
  returning id into v_mov;
  return v_mov;
end $$;
revoke execute on function public.staging_to_rack(text, text, text, date, numeric, text, text) from public, anon;
grant execute on function public.staging_to_rack(text, text, text, date, numeric, text, text) to authenticated;

-- mia_find: one-SKU-per-bin guard also covers level-F rack bins.
create or replace function public.mia_find(p_to_bin text, p_sku text, p_batch text, p_expiry date, p_qty numeric,
                                           p_note text, p_by_name text, p_line_id uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text := public.person_name(p_by_name); v_to public.bins%rowtype; v_mia uuid; v_item uuid;
  v_batch text := coalesce(p_batch, ''); v_have numeric; v_ev uuid := gen_random_uuid(); v_gap numeric; v_other text;
begin
  perform public.mia_require_actor();
  if p_qty is null or p_qty <= 0 or p_qty <> trunc(p_qty) then raise exception 'Jumlah karton harus bilangan bulat lebih dari 0'; end if;
  if nullif(trim(p_note), '') is null then raise exception 'Keterangan wajib diisi'; end if;
  select * into v_to from public.bins where bin_code = upper(trim(p_to_bin));
  if v_to.id is null then raise exception 'Bin % tidak ada', p_to_bin; end if;
  if v_to.zone = 'MIA' then raise exception 'Pilih bin tujuan di luar MIA'; end if;
  if not public.bin_usable(v_to.id) then raise exception 'Bin % tidak bisa dipakai (diblokir, tidak ada, atau bukan milik Shell)', v_to.bin_code; end if;
  select id into v_item from public.items where sku = trim(p_sku);
  if v_item is null then raise exception 'SKU % tidak ada di master item', p_sku; end if;
  select id into v_mia from public.bins where zone = 'MIA' order by bin_code limit 1;

  -- A rack bin holds one SKU: refuse a bin that has another one.
  if v_to.bin_code ~ '^C[A-Z][0-9]{2}[A-F][0-9]{2}$' then
    select string_agg(distinct it.sku, ', ') into v_other from public.inventory i join public.items it on it.id = i.item_id
     where i.bin_id = v_to.id and i.item_id <> v_item and i.quantity > 0;
    if v_other is not null then raise exception 'Bin % sudah berisi SKU lain (%): satu bin satu SKU', v_to.bin_code, v_other; end if;
  end if;

  select quantity into v_have from public.inventory
   where bin_id = v_mia and item_id = v_item and batch_lot = v_batch and expiry_date is not distinct from p_expiry for update;
  if v_have is null or p_qty > v_have then
    raise exception 'Di MIA hanya ada % karton SKU % batch % untuk expired ini', coalesce(v_have, 0), trim(p_sku), coalesce(nullif(v_batch, ''), '–');
  end if;

  perform set_config('app.mia_movement', 'on', true);
  insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, to_bin_id, expiry_date, note, by_name, ref_id)
  values ('transfer', v_item, v_batch, p_qty, v_mia, v_to.id, p_expiry, 'MIA ditemukan: ' || trim(p_note), v_name, v_ev);
  perform set_config('app.mia_movement', '', true);

  insert into public.mia_events (id, kind, item_id, batch_lot, expiry_date, quantity, bin_id, line_id, note, by_name, created_by)
  values (v_ev, 'FIND', v_item, v_batch, p_expiry, p_qty, v_to.id, p_line_id, trim(p_note), v_name, auth.uid());
  if p_line_id is not null then
    v_gap := public.mia_touch_line(p_line_id, p_qty, 'MIA -' || p_qty || ' ditemukan di ' || v_to.bin_code, v_name);
  end if;
  return jsonb_build_object('event_id', v_ev, 'quantity', p_qty, 'gap_after', v_gap);
end $$;

-- 3. Positions (pos_y = level offset) and PostgREST schema cache.
select public.recompute_bin_positions();
notify pgrst, 'reload schema';

