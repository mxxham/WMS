-- Picking audit On hold (0164): a bin still to count can be held for the inventory team; a count
-- releases it, a manual release records who and why, and the app cannot write the table directly.
-- Runs in a transaction and rolls back. Every line prints PASS/FAIL.
\set ON_ERROR_STOP on
\pset tuples_only on
begin;
reset role;
insert into auth.users values ('11111111-1111-1111-1111-111111111111','op@x','{"name":"Operator"}'),
                              ('22222222-2222-2222-2222-222222222222','sup@x','{"name":"Supervisor"}') on conflict do nothing;
update profiles set role='supervisor' where id='22222222-2222-2222-2222-222222222222';

create or replace function pg_temp.check(label text, ok boolean) returns void language plpgsql as $$
begin raise notice '% %', case when ok then 'PASS' else 'FAIL' end, label; end $$;
-- 0110: an operator posts only the shipments assigned to them; the fixture operator holds the day's shipments.
create or replace function pg_temp.assign_day(p_date date, p_user uuid) returns void language sql security definer as $$
  insert into public.shipment_assignments (planned_date, shipment_number, user_id, assigned_by_name)
  select w.planned_date, s, p_user, 'fixture' from public.waves w, unnest(w.shipment_numbers) s where w.planned_date = p_date
  on conflict do nothing $$;
grant execute on function pg_temp.assign_day(date, uuid) to authenticated;
create or replace function pg_temp.fails(p_sql text, p_like text) returns boolean language plpgsql as $$
begin execute p_sql; return false; exception when others then
  if sqlerrm not like p_like then raise notice 'got: %', sqlerrm; end if;
  return sqlerrm like p_like; end $$;
create or replace function pg_temp.task(p_ship text) returns uuid language sql as $$
  select t.id from pick_tasks t join waves w on w.id = t.wave_id
  where w.planned_date = '2026-10-08' and t.shipment_number = p_ship $$;
create or replace function pg_temp.hold(p_bin text, p_sku text) returns uuid language sql as $$
  select id from pick_audit_hold where planned_date = '2026-10-08' and bin_code = p_bin and sku = p_sku $$;

-- Fixture: A7 x48 in CF38C01 (two lines: RA1 10, RA2 6), C1 x30 in CF37C01 (RA3 5).
delete from inventory where bin_id in (select id from bins where bin_code in ('CF38C01', 'CF37C01'));
insert into movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, note)
select 'adjustment', (select id from items where sku = s), bt, q, (select id from bins where bin_code = b), e::date, 'fixture'
from (values ('CF38C01', '550044709', 'A7', 48, '2031-05-05'), ('CF37C01', '550024919', 'C1', 30, '2031-07-07')) v(b, s, bt, q, e);

set role authenticated;
set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';
select save_plan('2026-10-08', '{
  "waves":[{"wave_no":"1","shipment_numbers":["RA1","RA2","RA3"]}],
  "tasks":[
    {"wave_no":"1","shipment_number":"RA1","task_type":"PICK","sku":"550044709","from_bin":"CF38C01","batch_lot":"A7","expiry_date":"2031-05-05","quantity":10,"seq":1},
    {"wave_no":"1","shipment_number":"RA2","task_type":"PICK","sku":"550044709","from_bin":"CF38C01","batch_lot":"A7","expiry_date":"2031-05-05","quantity":6,"seq":2},
    {"wave_no":"1","shipment_number":"RA3","task_type":"PICK","sku":"550024919","from_bin":"CF37C01","batch_lot":"C1","expiry_date":"2031-07-07","quantity":5,"seq":3}],
  "outbound":[
    {"wave_no":"1","shipment_number":"RA1","sku":"550044709","quantity_requested":10,"quantity_allocated":10},
    {"wave_no":"1","shipment_number":"RA2","sku":"550044709","quantity_requested":6,"quantity_allocated":6},
    {"wave_no":"1","shipment_number":"RA3","sku":"550024919","quantity_requested":5,"quantity_allocated":5}]}'::jsonb);
select pg_temp.assign_day('2026-10-08', '11111111-1111-1111-1111-111111111111');

set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
select post_task_by(pg_temp.task('RA1'), p_by_name => 'Budi Santoso', p_scanned => 'CF38C01');
select post_task_by(pg_temp.task('RA2'), p_by_name => 'Budi Santoso', p_scanned => 'CF38C01');
select post_task_by(pg_temp.task('RA3'), p_by_name => 'Rina', p_scanned => 'CF37C01');

set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';

-- ---- Guards --------------------------------------------------------------
select pg_temp.check('a hold needs a reason',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF38C01', '550044709', 'Sari', null)$$, 'Catatan wajib%'));
select pg_temp.check('a hold needs the checker name',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF38C01', '550044709', '', 'palet')$$, 'Nama checker wajib diisi'));
select pg_temp.check('unknown bin refused',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF99X99', '550044709', 'Sari', 'palet')$$, 'Bin atau SKU tidak ditemukan'));
select pg_temp.check('the picker cannot hold their own bin',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF38C01', '550044709', 'budi  santoso', 'palet')$$, 'Checker tidak boleh picker%'));
select pg_temp.check('a bin with nothing to audit cannot be held',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF38C02', '550044709', 'Sari', 'palet')$$, 'Tidak ada baris%'));

-- ---- On hold -------------------------------------------------------------
select pg_temp.check('valid hold on a bin still to count',
  hold_rack_bin('2026-10-08', 'CF38C01', '550044709', 'Sari', 'palet perlu forklift')
    @> '{"bin":"CF38C01","sku":"550044709","by":"Sari"}');
select pg_temp.check('the active hold is listed once with its reason and who',
  (select count(*) from pick_audit_hold where planned_date = '2026-10-08' and bin_code = 'CF38C01' and sku = '550044709') = 1
  and (select note = 'palet perlu forklift' and held_by_name = 'Sari' from pick_audit_hold
       where planned_date = '2026-10-08' and bin_code = 'CF38C01'));
select pg_temp.check('a second hold on the same bin + SKU is refused',
  pg_temp.fails($$select hold_rack_bin('2026-10-08', 'CF38C01', '550044709', 'Sari', 'lagi')$$, '%sudah On hold'));
select pg_temp.check('a hold does not move stock',
  (select sum(quantity) from inventory i join bins b on b.id = i.bin_id where b.bin_code = 'CF38C01') = 32);
select pg_temp.check('a held bin stays in the rack list (still open)',
  exists (select 1 from pick_audit_rack where planned_date = '2026-10-08' and bin_code = 'CF38C01'));

-- ---- Counting the bin releases the hold ----------------------------------
select pg_temp.check('48 - 10 - 6 = 32 expected, 30 left: mismatch',
  record_rack_audit('2026-10-08', 'CF38C01', '550044709', 'Sari', 30, 'kurang 2 di rak')
    @> '{"result":"MISMATCH","system":32,"diff":-2,"lines":2}');
select pg_temp.check('the active hold is gone after the count',
  not exists (select 1 from pick_audit_hold where planned_date = '2026-10-08' and bin_code = 'CF38C01'));
select pg_temp.check('the released hold keeps who counted it and what was left',
  (select released_at is not null and released_by_name = 'Sari' and release_note = 'Dihitung: sisa 30'
   from pick_audit_holds where planned_date = '2026-10-08'
     and bin_id = (select id from bins where bin_code = 'CF38C01')
     and item_id = (select id from items where sku = '550044709')));

-- ---- Manual release -------------------------------------------------------
select pg_temp.check('hold on the second bin',
  hold_rack_bin('2026-10-08', 'CF37C01', '550024919', 'Sari', 'menunggu tim inventory') @> '{"bin":"CF37C01"}');
select pg_temp.check('a manual release needs a reason',
  pg_temp.fails($$select release_rack_bin_hold(pg_temp.hold('CF37C01', '550024919'), 'Sari', null)$$, 'Catatan wajib%'));
select pg_temp.check('a manual release needs a name',
  pg_temp.fails($$select release_rack_bin_hold(pg_temp.hold('CF37C01', '550024919'), '', 'x')$$, 'Nama wajib diisi'));
select pg_temp.check('release records who and why',
  release_rack_bin_hold(pg_temp.hold('CF37C01', '550024919'), 'Rina', 'sudah dicek ulang') @> '{"released_by":"Rina"}');
select pg_temp.check('a released hold is no longer active but stays in history',
  not exists (select 1 from pick_audit_hold where planned_date = '2026-10-08' and bin_code = 'CF37C01')
  and (select released_by_name = 'Rina' and release_note = 'sudah dicek ulang' from pick_audit_holds
       where planned_date = '2026-10-08' and bin_id = (select id from bins where bin_code = 'CF37C01')));
select pg_temp.check('releasing twice is refused',
  pg_temp.fails($$select release_rack_bin_hold((select id from pick_audit_holds
      where planned_date = '2026-10-08' and bin_id = (select id from bins where bin_code = 'CF37C01')), 'Rina', 'x')$$,
    'Hold ini sudah dilepas'));
select pg_temp.check('the bin can still be counted after a manual release',
  record_rack_audit('2026-10-08', 'CF37C01', '550024919', 'Sari', 25) @> '{"result":"OK","diff":0}');

-- ---- Direct writes --------------------------------------------------------
select pg_temp.check('the browser cannot insert a hold directly',
  pg_temp.fails($$insert into pick_audit_holds (planned_date, bin_id, item_id, note, held_by_name)
    values ('2026-10-08', (select id from bins where bin_code = 'CF38C01'),
            (select id from items where sku = '550044709'), 'x', 'Sari')$$, '%'));

rollback;
