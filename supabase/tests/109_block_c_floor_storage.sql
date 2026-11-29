-- Block C floor storage (0147, generic since 0165, no return since 0166): slots, stack heights, the one movement
-- guard and the import.
-- Since 0165 the Block C bins are NOT dedicated to one SKU: every bin can receive every SKU, up to the slot's
-- pallet capacity; since 0166 a slot never sends stock back out to a bin outside Block C. Runs in a transaction
-- and rolls back. Every line prints PASS/FAIL.
\set ON_ERROR_STOP on
\pset tuples_only on
begin;
reset role;
insert into auth.users values
  ('a1091111-1111-1111-1111-111111111111','adm109@x','{"name":"Admin 109"}'),
  ('a1092222-2222-2222-2222-222222222222','sup109@x','{"name":"Sup 109"}'),
  ('a1093333-3333-3333-3333-333333333333','op109@x','{"name":"Op 109"}') on conflict do nothing;
update profiles set role = 'admin' where id = 'a1091111-1111-1111-1111-111111111111';
update profiles set role = 'supervisor' where id = 'a1092222-2222-2222-2222-222222222222';
create or replace function pg_temp.check(label text, ok boolean) returns void language plpgsql as $$
begin raise notice '% %', case when coalesce(ok, false) then 'PASS' else 'FAIL' end, label; end $$;
create or replace function pg_temp.fails(p_sql text, p_like text) returns boolean language plpgsql as $$
begin execute p_sql; return false; exception when others then
  if sqlerrm not like p_like then raise notice 'got: %', sqlerrm; end if;
  return sqlerrm like p_like; end $$;
create or replace function pg_temp.as_user(p uuid) returns void language plpgsql as $$ begin perform set_config('request.jwt.claim.sub', p::text, true); end $$;
create or replace function pg_temp.mv(p_type text, p_sku text, p_qty numeric, p_to text, p_from text default null)
returns void language sql as $$
  insert into movements (type, item_id, batch_lot, quantity, from_bin_id, to_bin_id, expiry_date, note)
  select p_type::movement_type, it.id, 'B109', p_qty, (select id from bins where bin_code = p_from),
         (select id from bins where bin_code = p_to), date '2031-01-01', 'tes 109'
  from items it where it.sku = p_sku $$;
create or replace function pg_temp.at(p_bin text, p_sku text) returns numeric language sql as $$
  select coalesce(sum(i.quantity), 0) from inventory i join bins b on b.id = i.bin_id join items it on it.id = i.item_id
  where b.bin_code = p_bin and it.sku = p_sku $$;
grant execute on function pg_temp.check(text, boolean), pg_temp.fails(text, text), pg_temp.as_user(uuid),
  pg_temp.mv(text, text, numeric, text, text), pg_temp.at(text, text) to authenticated;
create temp table r109 (k text primary key, v jsonb);
grant all on r109 to authenticated;

-- Fixture: three SKUs of 50 cartons per pallet, and one empty active Shell rack bin for the Oso 5 side.
insert into items (sku, description, uom, upp) values
  ('T109A', 'Block C SKU A', 'CAR', 50), ('T109B', 'Block C SKU B', 'CAR', 50), ('T109C', 'Oso 5 SKU C', 'CAR', 50);
select set_config('t109.rack', (select b.bin_code from bins b
  where b.bin_code ~ '^C[A-F]\d{2}[A-E]\d{2}$' and b.status = 'active' and b.owner = 'SHELL'
    and not exists (select 1 from inventory i where i.bin_id = b.id) order by b.bin_code limit 1), true);
select pg_temp.check('fixture: an empty Shell rack bin exists', current_setting('t109.rack') <> '');

set role authenticated;

-- 1  Planning -----------------------------------------------------------------------------------------------------
select pg_temp.as_user('a1092222-2222-2222-2222-222222222222');
select pg_temp.check('a supervisor cannot plan Block C slots',
  pg_temp.fails($q$select plan_block_c_slots(array['FA','FB'], 20, 'slot baru', 'Sup')$q$, '%admin%'));
select pg_temp.as_user('a1091111-1111-1111-1111-111111111111');
select pg_temp.check('a lane must look like FA, a count 1-99, a reason is required',
  pg_temp.fails($q$select plan_block_c_slots(array['CA'], 20, 'x', 'Adm')$q$, 'Jalur%')
  and pg_temp.fails($q$select plan_block_c_slots(array['FA'], 0, 'x', 'Adm')$q$, '%1-99%')
  and pg_temp.fails($q$select plan_block_c_slots(array['FA'], 20, '', 'Adm')$q$, 'Alasan%'));
insert into r109 select 'p', plan_block_c_slots(array['FA','FB'], 20, 'gedung Block C', 'Adm');
select pg_temp.check('40 slots are created, FA-01..FA-20 and FB-01..FB-20',
  (select (v->>'created')::int = 40 from r109 where k = 'p')
  and (select count(*) = 40 from bins where bin_code ~ '^F[AB]-\d{2}$')
  and exists (select 1 from bins where bin_code = 'FA-01') and exists (select 1 from bins where bin_code = 'FB-20'));
select pg_temp.check('slots are Block C floor bins: no rack, no owner, planned, no stack height yet',
  (select bool_and(site = 'BLOCKC' and rack is null and owner is null and block_kind = 'PLANNED' and capacity is null)
     from bins where bin_code ~ '^F[AB]-\d{2}$'));
select pg_temp.check('every other bin stays Oso 5', (select bool_and(site = 'OSO5') from bins where bin_code !~ '^F[AB]-\d{2}$'));
select pg_temp.check('planning is logged in bin_changes (CREATED)',
  (select count(*) = 40 from bin_changes where field = 'CREATED' and new_value = 'PLANNED BLOCKC'));
select pg_temp.check('planning the same slots again is refused',
  pg_temp.fails($q$select plan_block_c_slots(array['FA','FB'], 20, 'lagi', 'Adm')$q$, 'Semua % slot itu sudah ada'));
select pg_temp.check('planning a wider lane only adds the new slots',
  (select (plan_block_c_slots(array['FA'], 22, 'tambah', 'Adm')->>'created')::int = 2));
select pg_temp.check('stock cannot enter a slot that is only planned',
  pg_temp.fails($q$select pg_temp.mv('inbound', 'T109A', 50, 'FA-01')$q$, '%belum dibangun%'));

select pg_temp.as_user('a1091111-1111-1111-1111-111111111111');
select pg_temp.check('admin activates the slots that are marked on the floor',
  (select (activate_planned(array['FA-01','FA-02','FA-03','FB-01'], 'garis cat selesai', 'Adm')->>'changed')::int = 4));

-- 2  Stack heights and the generic guard ---------------------------------------------------
-- 0165: a Block C slot takes ANY SKU, up to its stack height (capacity, pallets).
select pg_temp.check('a stack height is set on a slot through the bin attributes',
  (select (set_bin_attrs(array['FA-01'], null, 3, 'Tes 109', 'Sup')->>'changed')::int = 1)
  and (select (set_bin_attrs(array['FB-01'], null, 2, 'Tes 109', 'Sup')->>'changed')::int = 1));
select pg_temp.mv('inbound', 'T109B', 50, 'FA-01');
select pg_temp.check('another SKU may enter a Block C slot that is not its own any more', pg_temp.at('FA-01', 'T109B') = 50);
select pg_temp.mv('inbound', 'T109A', 100, 'FA-01');
select pg_temp.check('inbound of 100 cartons into a 3-pallet slot works (2 pallets)', pg_temp.at('FA-01', 'T109A') = 100);
select pg_temp.check('the 4th pallet is refused and nothing is booked',
  pg_temp.fails($q$select pg_temp.mv('inbound', 'T109A', 100, 'FA-01')$q$, 'Slot FA-01 penuh%')
  and pg_temp.at('FA-01', 'T109A') = 100);

-- 3  Bin To Bin ---------------------------------------------------------------------------
select pg_temp.mv('transfer', 'T109A', 50, 'FB-01', 'FA-01');
select pg_temp.check('between Block C slots a transfer of any SKU is allowed within capacity',
  pg_temp.at('FB-01', 'T109A') = 50 and pg_temp.at('FA-01', 'T109A') = 50);
-- 0166: a Block C slot never sends stock back into the warehouse (an Oso 5 bin is outside Block C).
select pg_temp.fails($q$select pg_temp.mv('transfer', 'T109A', 10, current_setting('t109.rack'), 'FA-01')$q$, '%Block C%');
select pg_temp.check('no stock leaves Block C for an Oso 5 bin', pg_temp.at('FA-01', 'T109A') = 50 and pg_temp.at(current_setting('t109.rack'), 'T109A') = 0);

-- 4  Import: the file is physical truth, the goods are booked, no Block C warning can fire ----------------
insert into r109 select 'imp', import_snapshot(jsonb_build_array(
  jsonb_build_object('bin_code', current_setting('t109.rack'), 'zone', 'CA', 'rack', '01', 'level', 'A', 'position', '01',
    'sku', 'T109B', 'batch_lot', 'B109', 'quantity', 5, 'expiry_date', '2031-01-01'),
  jsonb_build_object('bin_code', 'FA-01', 'zone', 'FA', 'position', '01',
    'sku', 'T109C', 'batch_lot', 'B109', 'quantity', 7, 'expiry_date', '2031-01-01'),
  jsonb_build_object('bin_code', 'FB-01', 'zone', 'FB', 'position', '01',
    'sku', 'T109C', 'batch_lot', 'B109', 'quantity', 9, 'expiry_date', '2031-01-01')), false, 'test-109');
select pg_temp.check('the import books rows of any SKU into any bin and reports no site warning',
  (select jsonb_array_length(v->'site_warnings') = 0 from r109 where k = 'imp')
  and pg_temp.at('FA-01', 'T109C') = 7 and pg_temp.at('FB-01', 'T109C') = 9);

rollback;
