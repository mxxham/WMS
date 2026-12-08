-- 0167: a koreksi picklist is undone with the row it was booked for (8 Dec NO 109827131).
-- Runs in a transaction and rolls back.
\set ON_ERROR_STOP on
\pset tuples_only on
begin;
reset role;
insert into auth.users values ('11111111-1111-1111-1111-111111111111','op@x','{"name":"Operator"}') on conflict do nothing;
update profiles set role = 'admin' where id = '11111111-1111-1111-1111-111111111111';
create or replace function pg_temp.check(label text, ok boolean) returns void language plpgsql as $$
begin raise notice '% %', case when ok then 'PASS' else 'FAIL' end, label; end $$;
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
create or replace function pg_temp.qty(p_bin text, p_batch text default 'TESTB') returns numeric language sql as $$
  select coalesce(sum(v.quantity), 0) from inventory v join bins b on b.id = v.bin_id where b.bin_code = p_bin and v.batch_lot = p_batch $$;
create or replace function pg_temp.sku_qty(p_sku text) returns numeric language sql as $$
  select coalesce(sum(v.quantity), 0) from inventory v join items i on i.id = v.item_id
  where i.sku = p_sku and v.batch_lot = 'TESTB' $$;
-- CA01A02 holds the pallet; CA01B01 is the bin the wave was planned from; CA01B02 and
-- CA02A01 are empty and stand for the bins the paper names.
select import_snapshot('[
 {"bin_code":"CA01A02","zone":"CA","rack":"01","level":"A","position":"02","sku":"550044709","batch_lot":"TESTB","quantity":48,"expiry_date":"2030-09-14"}]'::jsonb, false, 'uji') \g /dev/null
select save_plan('2026-12-08', '{
  "waves":[{"wave_no":"7","shipment_numbers":["SH7"],"planned_slot":"01:00"},{"wave_no":"9","shipment_numbers":["SH9"],"planned_slot":"03:00"}],
  "tasks":[
   {"wave_no":"7","shipment_number":"SH7","task_type":"PICK","sku":"550044709","from_bin":"CA01B01","batch_lot":"TESTB","expiry_date":"2030-09-14","quantity":48,"pick_type":"CASE","breaks_pallet":true,"seq":1},
   {"wave_no":"9","shipment_number":"SH9","task_type":"PICK","sku":"550044709","from_bin":"CA01B01","batch_lot":"TESTB","expiry_date":"2030-09-14","quantity":10,"pick_type":"CASE","breaks_pallet":true,"seq":1}],
  "outbound":[{"wave_no":"7","shipment_number":"SH7","sku":"550044709","quantity_requested":48,"quantity_allocated":48},
              {"wave_no":"9","shipment_number":"SH9","sku":"550044709","quantity_requested":10,"quantity_allocated":10}]}'::jsonb) \g /dev/null
create or replace function pg_temp.t(p_no text, p_seq int) returns pick_tasks language sql as $$
  select t.* from pick_tasks t join waves w on w.id = t.wave_id where w.planned_date = '2026-12-08' and w.wave_no = p_no and t.seq = p_seq $$;
create or replace function pg_temp.wave(p_no text) returns uuid language sql as $$
  select id from waves where planned_date = '2026-12-08' and wave_no = p_no $$;
create or replace function pg_temp.row(p_pick uuid, p_move uuid, p_sources text, p_to text, p_mq numeric) returns jsonb language sql as $$
  select jsonb_build_object('pick_id', p_pick, 'move_id', p_move, 'sources', p_sources::jsonb, 'move_to', p_to, 'move_qty', p_mq) $$;
create or replace function pg_temp.found(p_bin text) returns uuid language sql as $$
  select m.id from movements m join bins b on b.id = m.to_bin_id
  where b.bin_code = p_bin and m.type = 'adjustment' and m.reason_code = 'FOUND' and m.note like 'Koreksi picklist%' $$;

-- The paper for NO 7 writes 48 taken from CA01B02, which the system has at 0: the sheet books
-- them FOUND so the paper can be posted, and opens a count task on the bin.
select post_wave_sheet(pg_temp.wave('7'), jsonb_build_array(
  pg_temp.row((pg_temp.t('7',1)).id, null, '[{"bin":"CA01B02","batch":"TESTB","expiry":"2030-09-14","qty":48}]', null, null)),
  'Ilham', 'sesuai picklist cetak') \g /dev/null
select pg_temp.check('a bin held 0 for the paper: +48 booked as FOUND "Koreksi picklist" and a count task opened',
  pg_temp.qty('CA01B02') = 0 and pg_temp.found('CA01B02') is not null
  and exists (select 1 from count_tasks c join bins b on b.id = c.bin_id where b.bin_code = 'CA01B02' and c.status = 'OPEN'));
select pg_temp.check('picklist_corrections: NO 7 #1 CA01B02 +48, sistem 0, kertas 48, nothing withdrawn, count open',
  exists (select 1 from picklist_corrections where planned_date = '2026-12-08' and wave_no = '7' and seq = 1
          and bin_code = 'CA01B02' and added = 48 and withdrawn = 0 and had = 0 and paper = 48 and count_status = 'OPEN'));

-- The row was entered from the wrong bin. Entering it again with CA01A02 undoes the first posting:
-- the 48 come back into CA01B02 and the correction booked for them goes with them.
select post_wave_sheet(pg_temp.wave('7'), jsonb_build_array(
  pg_temp.row((pg_temp.t('7',1)).id, null, '[{"bin":"CA01A02","batch":"TESTB","expiry":"2030-09-14","qty":48}]', null, null)),
  'Ilham', 'salah bin: CA01A02') \g /dev/null
select pg_temp.check('the undone row takes its correction back: CA01B02 0 again, withdrawn 48, added 0',
  pg_temp.qty('CA01B02') = 0
  and exists (select 1 from picklist_corrections where planned_date = '2026-12-08' and wave_no = '7' and seq = 1
              and bin_code = 'CA01B02' and added = 0 and withdrawn = 48));
select pg_temp.check('the withdrawal is its own adjustment: DATA_ENTRY −48 on CA01B02, ref_id the correction it cancels',
  exists (select 1 from movements r join bins b on b.id = r.to_bin_id
          where r.type = 'adjustment' and r.reason_code = 'DATA_ENTRY' and r.quantity = -48
            and b.bin_code = 'CA01B02' and r.from_bin_id is null and r.ref_id = pg_temp.found('CA01B02')
            and r.note like 'Batalkan koreksi picklist%'));
select pg_temp.check('the re-entered row reads the real bin: 48 from CA01A02, both bins 0, no stock left over',
  (pg_temp.t('7',1)).status = 'COMPLETED' and pg_temp.qty('CA01A02') = 0 and pg_temp.qty('CA01B02') = 0
  and pg_temp.sku_qty('550044709') = 0);
select pg_temp.check('the count task stays open: the floor still confirms the bin (now with no variance)',
  exists (select 1 from count_tasks c join bins b on b.id = c.bin_id where b.bin_code = 'CA01B02' and c.status = 'OPEN'));

-- What the bin really holds is not the correction's to take. NO 9 books +10 in the empty CA02A01;
-- 4 cartons are then found there for real; undoing the row takes back 10, never the 4.
select post_wave_sheet(pg_temp.wave('9'), jsonb_build_array(
  pg_temp.row((pg_temp.t('9',1)).id, null, '[{"bin":"CA02A01","batch":"TESTB","expiry":"2030-09-14","qty":10}]', null, null)),
  'Ilham', 'sesuai picklist cetak') \g /dev/null
reset role;
insert into movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, by_name)
select 'adjustment', id, 'TESTB', 4, (select id from bins where bin_code = 'CA02A01'), '2030-09-14', 'FOUND', 'stok nyata tim inventory', 'Budi'
from items where sku = '550044709';
set role authenticated;
select unpost_task((pg_temp.t('9',1)).id, 'Ilham', 'salah posting') \g /dev/null
select pg_temp.check('the cap: 10 withdrawn, the 4 cartons really found in the bin stay (10 + 4 − 10 = 4)',
  pg_temp.qty('CA02A01') = 4
  and exists (select 1 from picklist_corrections where planned_date = '2026-12-08' and wave_no = '9' and seq = 1
              and bin_code = 'CA02A01' and added = 0 and withdrawn = 10));

-- Posting the row again books only what is missing (10 − 4 = 6) and undoing it withdraws the 6,
-- not the 10 the first correction already gave back: one withdrawal per correction, never two.
select post_wave_sheet(pg_temp.wave('9'), jsonb_build_array(
  pg_temp.row((pg_temp.t('9',1)).id, null, '[{"bin":"CA02A01","batch":"TESTB","expiry":"2030-09-14","qty":10}]', null, null)),
  'Ilham', 'posting ulang') \g /dev/null
select pg_temp.check('the second posting books only the shortfall: +6 on top of the 4 already in the bin',
  exists (select 1 from movements m join bins b on b.id = m.to_bin_id where b.bin_code = 'CA02A01'
          and m.reason_code = 'FOUND' and m.quantity = 6 and m.note like 'Koreksi picklist% (sistem 4, kertas 10)'));
select unpost_task((pg_temp.t('9',1)).id, 'Ilham', 'batal lagi') \g /dev/null
select pg_temp.check('the second undo withdraws the 6, and no correction is withdrawn twice',
  pg_temp.qty('CA02A01') = 4
  and (select sum(withdrawn) from picklist_corrections where planned_date = '2026-12-08' and wave_no = '9') = 16
  and not exists (select 1 from movements r where r.note like 'Batalkan koreksi picklist%'
                  group by r.ref_id having count(*) > 1));
rollback;
