-- =====================================================================
-- 0165  Block C: generic floor storage
--
--  28 Nov 2026. The user decided the Block C floor bins are NOT dedicated
--  to one SKU: every Block C bin can receive every SKU, stacked up to the
--  slot's pallet capacity. The SKU-per-slot model of 0147 is dropped.
--
--   1. drop bins.assigned_sku (the dedicated SKU is gone; the column carried
--      it, and with it the is_block_c_sku / assign_block_c_slots functions);
--   2. movements_site_guard: any SKU may enter any Block C slot, up to the
--      slot's stack height (capacity, pallets - a bin attribute set through
--      set_bin_attrs / the Rak & Lokasi bin-change flow); leaving is never
--      refused;
--   3. import_snapshot: no Block C site warning can fire any more - the file
--      is the stock of record and any SKU may sit in any Block C slot.
--
--  Spec: docs/superpowers/specs/2026-11-20-block-c-floor-storage-design.md
--        (decision 2/4 revisited by the user on 28 Nov 2026).
-- =====================================================================

-- 1  The dedicated-SKU column and its helpers are obsolete.
alter table public.bins drop column assigned_sku;

drop function public.is_block_c_sku(text);
drop function public.assign_block_c_slots(text[], text, int, text, text);

-- ---------------------------------------------------------------------
-- 2  The movement guard
-- ---------------------------------------------------------------------
-- Runs before movements_apply (trigger name order: _a_ < _apply), like
-- movements_a_site_guard. Since 0165 Block C is generic floor storage: any SKU
-- may enter any Block C slot, up to the slot's stack height (capacity, pallets,
-- set as a bin attribute). Leaving is never refused: a Block C slot with stock
-- of another SKU is only a matter of moving that stock out first.
create or replace function public.movements_site_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  t public.bins%rowtype; v_sku text; v_upp numeric; v_have numeric;
begin
  if coalesce(current_setting('app.site_guard', true), '') = 'off' then return new; end if;
  if new.to_bin_id is null
     or not (new.type in ('inbound', 'putaway', 'transfer') or (new.type = 'adjustment' and new.quantity > 0)) then
    return new;
  end if;
  select * into t from public.bins where id = new.to_bin_id;
  select sku, upp into v_sku, v_upp from public.items where id = new.item_id;

  if t.site = 'BLOCKC' then
    if t.capacity is not null and coalesce(v_upp, 0) > 0 then
      select coalesce(sum(quantity), 0) into v_have from public.inventory where bin_id = t.id and item_id = new.item_id;
      if ceil((v_have + new.quantity) / v_upp) > t.capacity then
        raise exception 'Slot % penuh: maksimal % palet, jadi % karton akan jadi % palet',
          t.bin_code, t.capacity, new.quantity, ceil((v_have + new.quantity) / v_upp);
      end if;
    end if;
  end if;
  return new;
end $$;

-- 0147 created this trigger; drop first so the recreate is clean.
drop trigger if exists movements_a_site_guard on public.movements;
create trigger movements_a_site_guard before insert on public.movements
  for each row execute function public.movements_site_guard();

-- ---------------------------------------------------------------------
-- 3  Import
-- ---------------------------------------------------------------------
-- 0152's import_snapshot, plus: since 0165 no row can break a Block C rule, so the site_warnings array
-- stays empty and the file is booked as the stock of record like any other row.
create or replace function public.import_snapshot(rows jsonb, full_sync boolean, source_name text, keep_bins text[] default '{}')
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb; v_bin uuid; v_item uuid; v_cur numeric; v_diff numeric; v_exp date; v_batch text;
  n_bins int := 0; n_items int := 0; n_moves int := 0; n_settled int := 0; inv record;
  v_note text := 'IMPORT ' || coalesce(source_name, 'file');
  v_brow public.bins%rowtype; v_skip jsonb := '[]'::jsonb; v_warn jsonb := '[]'::jsonb;
begin
  if not public.has_role(array['admin']::public.user_role[]) then
    raise exception 'Only admins can import';
  end if;
  -- Opening balances: the file is the approval; reason OPENING, by the import.
  perform set_config('app.adjust_approved', 'on', true);
  perform set_config('app.adjust_reason', 'OPENING', true);
  perform set_config('app.by_name', 'impor ' || coalesce(source_name, 'file'), true);
  perform set_config('app.site_guard', 'off', true);

  -- Dropped first: a second import in the same transaction (tests, scripts) reuses the name.
  drop table if exists _seen;
  create temp table _seen (bin_id uuid, item_id uuid, batch_lot text, expiry_date date) on commit drop;

  for r in select * from jsonb_array_elements(rows) loop
    insert into public.bins (bin_code, zone, rack, level, position, status)
    values (r->>'bin_code', r->>'zone', r->>'rack', r->>'level', r->>'position',
            coalesce(r->>'status','active')::public.bin_status)
    on conflict (bin_code) do update set zone = excluded.zone, rack = excluded.rack,
      level = excluded.level, position = excluded.position
    returning id into v_bin;
    n_bins := n_bins + 1;

    continue when coalesce(r->>'sku','') = '';

    -- 0132: the WMS file is Shell's. A CKB 3PL rack is not Shell's to book, and stock cannot sit in a
    -- bin that does not exist or is not built yet: the row is skipped and reported, never guessed.
    select * into v_brow from public.bins where id = v_bin;
    if v_brow.owner = 'CKB' or v_brow.block_kind in ('NOT_PRESENT', 'PLANNED') then
      -- Only a row with stock is worth a report line (the sheet lists CKB aisles with Remain Qty 0, 0086).
      if coalesce(nullif(r->>'quantity', '')::numeric, 0) > 0 then
      v_skip := v_skip || jsonb_build_object('bin_code', v_brow.bin_code, 'sku', r->>'sku',
        'quantity', nullif(r->>'quantity', '')::numeric,
        'reason', case when v_brow.owner = 'CKB' then 'CKB' when v_brow.block_kind = 'NOT_PRESENT' then 'TIDAK_ADA' else 'RENCANA' end);
      end if;
      continue;
    end if;

    insert into public.items (sku, description, uom, upp, volume_l)
    values (r->>'sku', coalesce(r->>'description', r->>'sku'), r->>'uom',
            nullif(r->>'upp','')::numeric, nullif(r->>'volume_l','')::numeric)
    on conflict (sku) do update set
      description = coalesce(nullif(excluded.description, ''), public.items.description),
      uom  = coalesce(excluded.uom, public.items.uom),
      upp  = coalesce(excluded.upp, public.items.upp),
      volume_l = coalesce(excluded.volume_l, public.items.volume_l)
    returning id into v_item;
    n_items := n_items + 1;

    v_batch := coalesce(r->>'batch_lot','');
    v_exp := nullif(r->>'expiry_date','')::date;
    v_cur := null;
    select quantity into v_cur from public.inventory
      where bin_id = v_bin and item_id = v_item and batch_lot = v_batch
        and expiry_date is not distinct from v_exp;
    if v_cur is null and v_exp is null then
      -- Same fallback as the trigger: a row without expiry in the file
      -- matches the batch's only row in this bin.
      select quantity, expiry_date into v_cur, v_exp from public.inventory
        where bin_id = v_bin and item_id = v_item and batch_lot = v_batch
          and (select count(*) from public.inventory
               where bin_id = v_bin and item_id = v_item and batch_lot = v_batch) = 1;
    end if;
    insert into _seen values (v_bin, v_item, v_batch, v_exp);
    v_diff := (r->>'quantity')::numeric - coalesce(v_cur, 0);
    if v_diff <> 0 then
      insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, received_date, note)
      values ('adjustment', v_item, v_batch, v_diff, v_bin, v_exp,
              nullif(r->>'received_date','')::date, v_note || ' (not in file)');
      n_moves := n_moves + 1;
    end if;
  end loop;

  -- Full snapshot: the file is the stock. Every stock row the file does not list is zeroed, with a
  -- ledger entry, whoever moved it last (0143). Left alone: bins whose rows validation rejected
  -- (keep_bins: the file is not readable there), CKB 3PL racks and MIA (the file never lists them).
  if full_sync then
    for inv in select i.* from public.inventory i
      join public.bins b on b.id = i.bin_id
      where b.bin_code <> all(keep_bins)
        and b.owner is distinct from 'CKB'
        and b.zone <> 'MIA'
        and not exists (select 1 from _seen s where s.bin_id = i.bin_id and s.item_id = i.item_id
                          and s.batch_lot = i.batch_lot and s.expiry_date is not distinct from i.expiry_date)
    loop
      insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, note)
      values ('adjustment', inv.item_id, inv.batch_lot, -inv.quantity, inv.bin_id, inv.expiry_date,
              v_note || ' (not in file)');
      n_moves := n_moves + 1;
    end loop;

    -- Holds left open by earlier imports (0108) are settled by this file: the stock it lists stays
    -- (KEPT), the rest was just zeroed (ZEROED).
    with c as (
      update public.import_holds h
         set resolution = case when exists (
                 select 1 from public.inventory i
                 where i.bin_id = h.bin_id and i.item_id = h.item_id and i.batch_lot = h.batch_lot
                   and i.expiry_date is not distinct from h.expiry_date and i.quantity > 0) then 'KEPT' else 'ZEROED' end,
             resolved_at = now(), resolved_by = auth.uid()
        from public.bins hb
       where hb.id = h.bin_id and h.resolution is null
         and hb.bin_code <> all(keep_bins) and hb.owner is distinct from 'CKB'
      returning 1)
    select count(*) into n_settled from c;
  end if;

  perform set_config('app.adjust_approved', '', true);
  perform set_config('app.adjust_reason', '', true);
  perform set_config('app.by_name', '', true);
  perform set_config('app.site_guard', '', true);
  return jsonb_build_object('rows', n_bins, 'item_rows', n_items, 'movements', n_moves, 'held', 0, 'settled', n_settled,
                            'skipped', v_skip, 'site_warnings', v_warn);
end $$;

revoke execute on function public.import_snapshot(jsonb, boolean, text, text[]) from public, anon;
grant execute on function public.import_snapshot(jsonb, boolean, text, text[]) to authenticated;
