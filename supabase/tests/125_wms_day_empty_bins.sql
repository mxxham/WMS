-- Laporan WMS harian: every bin, and the last item of an empty bin (0168).
-- wms_day_bin_last_out() returns one row per bin: its master state and the latest movement that took
-- stock OUT — picking / transfer on from_bin_id, an adjustment reduction on to_bin_id (negative qty),
-- why it left, and how many rows left at that same instant. Runs in a transaction and rolls back.
\set ON_ERROR_STOP on
\pset tuples_only on
begin;
reset role;
insert into auth.users values ('11111111-1111-1111-1111-111111111111','op@x','{"name":"Operator"}') on conflict do nothing;
update profiles set role = 'admin' where id = '11111111-1111-1111-1111-111111111111';
create or replace function pg_temp.check(label text, ok boolean) returns void language plpgsql as $$
begin raise notice '% %', case when coalesce(ok, false) then 'PASS' else 'FAIL' end, label; end $$;

-- Fixture: five test bins on the Shell side, one CKB rack, one pillar. The check constraint keeps
-- status / block_kind and rack / owner paired (0132).
insert into public.bins (bin_code, zone, rack, level, position, status, block_kind, owner) values
  ('CZ99A01','CZ','99','A','01','active',  null,         'SHELL'),  -- pick
  ('CZ99A02','CZ','99','A','02','active',  null,         'SHELL'),  -- transfer
  ('CZ99A03','CZ','99','A','03','blocked', 'BLOCKED',    'SHELL'),  -- import zero, blocked
  ('CZ99A04','CZ','99','A','04','active',  null,         'CKB'),    -- the 3PL's rack
  ('CZ99A05','CZ','99','A','05','blocked', 'NOT_PRESENT','SHELL'),  -- pillar on the floor
  ('CZ99A06','CZ','99','A','06','active',  null,         'SHELL'),  -- manual Adjust
  ('CZ99A07','CZ','99','A','07','active',  null,         'SHELL');  -- two rows at one instant
create temp table f125 as select (select id from public.items where sku = '550044709') as item_id;
grant select on f125 to authenticated;

-- Opening stock (adjustments are always posted on to_bin_id; a gain is positive).
select set_config('app.adjust_approved', 'on', true);
insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, by_name)
select 'adjustment', item_id, 'T125', q.quantity, (select id from public.bins where bin_code = q.bin_code), '2031-01-01', 'FOUND', 'uji 125', 'Uji'
from f125, (values ('CZ99A01', 44), ('CZ99A02', 20), ('CZ99A03', 7), ('CZ99A06', 20), ('CZ99A07', 20)) as q(bin_code, quantity);

-- The out-movements.
insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, expiry_date, note)
select 'picking', item_id, 'T125', 10, (select id from public.bins where bin_code = 'CZ99A01'), '2031-01-01', 'uji 125' from f125;
insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, to_bin_id, expiry_date, note)
select 'transfer', item_id, 'T125', 5, (select id from public.bins where bin_code = 'CZ99A02'),
       (select id from public.bins where bin_code = 'CZ99A01'), '2031-01-01', 'uji 125' from f125;
-- The morning import zeroes the blocked bin; its note is the signature the report reads.
insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, by_name)
select 'adjustment', item_id, 'T125', -7, (select id from public.bins where bin_code = 'CZ99A03'), '2031-01-01', 'OPENING', 'IMPORT uji (not in file)', 'impor uji' from f125;
-- An older pick and a newer manual correction: the newer one is the last out.
insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, expiry_date, note, created_at)
select 'picking', item_id, 'T125', 2, (select id from public.bins where bin_code = 'CZ99A06'), '2031-01-01', 'uji 125', now() - interval '2 days' from f125;
insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, by_name)
select 'adjustment', item_id, 'T125', -3, (select id from public.bins where bin_code = 'CZ99A06'), '2031-01-01', 'DATA_ENTRY', 'koreksi uji 125', 'Uji' from f125;
-- Two rows left in the same instant: same_ts = 2.
insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, expiry_date, note, created_at)
select 'picking', item_id, 'T125', q.quantity, (select id from public.bins where bin_code = 'CZ99A07'), '2031-01-01', 'uji 125', timestamptz '2026-01-01 10:00+07'
from f125, (values (3), (4)) as q(quantity);
select set_config('app.adjust_approved', '', true);

set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

select pg_temp.check('a pick out of the bin is PICK, with the item, batch, qty and time',
  (select last_out_reason = 'PICK' and last_sku = '550044709' and last_batch = 'T125' and last_qty = 10
          and last_out_at is not null and state = 'ACTIVE' and is_rack and is_shell
   from wms_day_bin_last_out() where bin_code = 'CZ99A01'));
select pg_temp.check('a Bin To Bin out of the bin is Bin to bin',
  (select last_out_reason = 'Bin to bin' and last_qty = 5 from wms_day_bin_last_out() where bin_code = 'CZ99A02'));
select pg_temp.check('an import zero (adjustment on to_bin_id, negative qty, note IMPORT) is Impor nol',
  (select last_out_reason = 'Impor nol' and last_qty = 7 and state = 'BLOCKED'
   from wms_day_bin_last_out() where bin_code = 'CZ99A03'));
select pg_temp.check('a manual reduction is Adjust, and the newer movement wins over the older pick',
  (select last_out_reason = 'Adjust' and last_qty = 3 from wms_day_bin_last_out() where bin_code = 'CZ99A06'));
select pg_temp.check('two rows out at the same instant are counted (same_ts = 2)',
  (select same_ts = 2 and last_qty in (3, 4) from wms_day_bin_last_out() where bin_code = 'CZ99A07'));
select pg_temp.check('a bin that never had an out-movement has no last item, no reason, same_ts 0',
  (select last_sku is null and last_out_reason is null and coalesce(same_ts, 0) = 0
   from wms_day_bin_last_out() where bin_code = 'CZ99A05'));
select pg_temp.check('the CKB rack and the pillar are flagged, so the report can leave them out',
  (select not is_shell and state = 'ACTIVE' from wms_day_bin_last_out() where bin_code = 'CZ99A04')
  and (select state = 'NOT_PRESENT' from wms_day_bin_last_out() where bin_code = 'CZ99A05'));
select pg_temp.check('every bin of the master is returned, stock or not',
  (select count(*) from wms_day_bin_last_out()) = (select count(*) from public.bins)
  and (select count(*) from wms_day_bin_last_out() where bin_code = 'CZ99A01') = 1);

reset role;
rollback;
