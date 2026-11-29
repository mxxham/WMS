-- =====================================================================
-- 0166  Block C: no return from the floor slots
--
--  29 Nov 2026. The user decided the shape of the generic Block C storage:
--
--     * every Block C bin can receive every SKU, stacked up to the slot's
--       pallet capacity (0165 did the generic part);
--     * but once an SKU is in Block C, it never goes back into the warehouse:
--       a Bin To Bin out of a Block C slot into any bin outside Block C
--       (an Oso 5 rack, staging, quarantine, ...) is refused. Block C -> Block C
--       stays the only move between slots.
--
--  The recreated movements_site_guard keeps the 0165 capacity rule and adds
--  the return rule; movements_a_bin_guard (0132) still owns the bin-existence
--  and owner rules in front of it.
-- =====================================================================

create or replace function public.movements_site_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  t public.bins%rowtype;
  v_sku text;
  v_upp numeric;
  v_have numeric;
  v_from public.bins%rowtype;
  v_to public.bins%rowtype;
begin
  if coalesce(current_setting('app.site_guard', true), '') = 'off' then return new; end if;

  -- 0166: stock that sits in a Block C slot is Block C stock. A Bin To Bin out of a
  -- Block C slot into any bin outside Block C is refused, so a SKU that is in Block C
  -- can never go back into the Oso 5 warehouse / racking / any other bin. Block C -> Block C
  -- (between slots) stays allowed; picking (consumption) has no destination and is untouched.
  if new.from_bin_id is not null and new.to_bin_id is not null and new.from_bin_id <> new.to_bin_id then
    select * into v_from from public.bins where id = new.from_bin_id;
    if v_from.site = 'BLOCKC' then
      select * into v_to from public.bins where id = new.to_bin_id;
      if v_to.site <> 'BLOCKC' then
        raise exception 'Stok dari Block C (%) tidak bisa pindah ke bin luar Block C (%)',
          v_from.bin_code, v_to.bin_code;
      end if;
    end if;
  end if;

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
