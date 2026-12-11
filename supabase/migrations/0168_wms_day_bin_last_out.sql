-- =====================================================================
-- 0168  Laporan WMS harian: every bin, and the last item of an empty bin
--
-- 11 Dec 2026: the manager wants the WMS sheet to list every rack bin, not
-- only the ones holding stock, and an empty bin to show what was last in it.
-- This adds one read-only function:
--
--   * wms_day_bin_last_out(): one row per bin with its master state and the
--     most recent movement that took stock OUT of it.
--       out  = picking / transfer on from_bin_id
--              + an adjustment reduction. Adjustments are always posted on
--                to_bin_id with a signed quantity (0002 apply_movement), so
--                a reduction is to_bin_id set and quantity < 0.
--       why  = PICK / Bin to bin / Impor nol (note starts IMPORT) / Adjust.
--       same_ts = how many rows left at that same instant ("+N lain").
--     The generator (lib/wms-day-workbook.ts) decides which bins to print:
--     active or blocked Shell rack bins with no stock today, plus any bin
--     that only an import/adjust zeroed. Floor locations are not added.
--
--   * wms_day_report (0055) is unchanged: four other pages read it.
-- =====================================================================

create or replace function public.wms_day_bin_last_out()
returns table (
  bin_code text, is_rack boolean, is_shell boolean, state text,
  last_sku text, last_description text, last_uom text, last_batch text,
  last_expiry date, last_qty numeric, last_out_at timestamptz,
  last_out_reason text, same_ts int
) language sql stable security invoker set search_path = public as $$
  with out_mv as (
    select m.from_bin_id as bin_id, m.item_id, m.batch_lot, m.expiry_date,
           m.quantity as qty, m.type, m.created_at, m.note
    from public.movements m
    where m.from_bin_id is not null and m.type in ('picking', 'transfer')
    union all
    select m.to_bin_id, m.item_id, m.batch_lot, m.expiry_date,
           -m.quantity, m.type, m.created_at, m.note
    from public.movements m
    where m.to_bin_id is not null and m.type = 'adjustment' and m.quantity < 0
  ),
  last as (
    select distinct on (o.bin_id)
      o.bin_id, o.item_id, o.batch_lot, o.expiry_date, o.qty, o.type, o.created_at, o.note
    from out_mv o
    order by o.bin_id, o.created_at desc, o.item_id, o.batch_lot
  ),
  same as (
    select o.bin_id, count(*)::int as same_ts
    from out_mv o
    join last l on l.bin_id = o.bin_id and l.created_at = o.created_at
    group by o.bin_id
  )
  select b.bin_code,
         b.rack is not null as is_rack,
         (b.owner = 'SHELL' or b.owner is null) as is_shell,
         public.bin_state(b.status, b.block_kind) as state,
         it.sku, it.description, it.uom, l.batch_lot, l.expiry_date, l.qty, l.created_at,
         case
           when l.type is null then null
           when l.type = 'picking' then 'PICK'
           when l.type = 'transfer' then 'Bin to bin'
           else case when l.note ilike 'IMPORT%' then 'Impor nol' else 'Adjust' end
         end,
         coalesce(s.same_ts, 0)
  from public.bins b
  left join last l on l.bin_id = b.id
  left join same s on s.bin_id = b.id
  left join public.items it on it.id = l.item_id
  order by b.bin_code;
$$;
revoke execute on function public.wms_day_bin_last_out() from public, anon;
grant execute on function public.wms_day_bin_last_out() to authenticated;
