-- =====================================================================
-- 0164  Picking audit: a bin can be put On hold instead of counted now
--
--  At the rack, a checker sometimes cannot count a bin at that moment:
--  the pallet is still wrapped, a forklift is needed, the bin is behind
--  another pallet. The bin is then marked On hold for that date, bin and
--  SKU, and the inventory team comes back to it at another hour.
--
--  A hold is about the AUDIT, not about stock: it does not freeze
--  inventory, does not change planning and does not stop a shipment from
--  loading. It only keeps the bin open (not done) with a reason, who
--  held it and when, so the next checker can find it again.
--
--    hold_rack_bin            place a hold on a bin + SKU still to count
--    release_rack_bin_hold    take it off again, with a reason
--    record_rack_audit        releases it when the bin is counted
--
--  Only bins with a line still TODO can be held: a bin already counted
--  is Sesuai / Salah, not On hold. The checker cannot hold a bin they
--  picked themselves (the same rule as counting it).
--
--  Holds are append-only: a release writes who, when and why; nothing is
--  deleted or edited. pick_audit_hold shows the active ones.
-- =====================================================================

create table public.pick_audit_holds (
  id               uuid primary key default gen_random_uuid(),
  planned_date     date not null,
  bin_id           uuid not null references public.bins(id),
  item_id          uuid not null references public.items(id),
  note             text not null,
  held_by_name     text not null,
  created_by       uuid references public.profiles(id),
  created_at       timestamptz not null default now(),
  released_at      timestamptz,
  released_by_name text,
  release_note     text,
  constraint pick_audit_holds_note check (nullif(trim(note), '') is not null),
  constraint pick_audit_holds_holder check (nullif(trim(held_by_name), '') is not null),
  constraint pick_audit_holds_release check (
    released_at is null
    or (released_by_name is not null and nullif(trim(release_note), '') is not null))
);
create index pick_audit_holds_date_idx on public.pick_audit_holds (planned_date);
create index pick_audit_holds_bin_idx on public.pick_audit_holds (bin_id, item_id, planned_date);
-- One active hold per date + bin + SKU: pressing the button twice does not create two.
create unique index pick_audit_holds_active_idx on public.pick_audit_holds (planned_date, bin_id, item_id)
  where released_at is null;

-- Append-only, like movements. The release RPC updates only the release
-- fields, once; everything else is fixed and no row is deleted.
create or replace function public.pick_audit_holds_forbid_change() returns trigger language plpgsql as $$
begin
  if tg_op = 'TRUNCATE' then raise exception 'Hold audit tidak bisa dihapus'; end if;
  if tg_op = 'DELETE' then raise exception 'Hold audit tidak bisa dihapus: lepas hold, jangan hapus'; end if;
  if old.released_at is not null then raise exception 'Hold audit ini sudah dilepas'; end if;
  if new.released_at is null then raise exception 'Hold audit hanya bisa dilepas, bukan diubah'; end if;
  if new.id is distinct from old.id or new.planned_date is distinct from old.planned_date
     or new.bin_id is distinct from old.bin_id or new.item_id is distinct from old.item_id
     or new.note is distinct from old.note or new.held_by_name is distinct from old.held_by_name
     or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at then
    raise exception 'Hold audit hanya bisa dilepas: isinya tidak bisa diubah';
  end if;
  return new;
end $$;
create trigger pick_audit_holds_forbid_change before update or delete on public.pick_audit_holds
  for each row execute function public.pick_audit_holds_forbid_change();
create trigger pick_audit_holds_forbid_truncate before truncate on public.pick_audit_holds
  for each statement execute function public.pick_audit_holds_forbid_change();

-- The active holds, with the bin and SKU the page shows.
create or replace view public.pick_audit_hold with (security_invoker = true) as
select h.id, h.planned_date, b.bin_code, b.zone, i.sku, i.description, i.uom,
       h.note, h.held_by_name, h.created_at
from public.pick_audit_holds h
join public.bins b on b.id = h.bin_id
join public.items i on i.id = h.item_id
where h.released_at is null;

-- ---------------------------------------------------------------------
-- Place a hold
-- ---------------------------------------------------------------------
create or replace function public.hold_rack_bin(
  p_date date, p_bin text, p_sku text, p_checker_name text, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_holder text := public.person_name(p_checker_name, 'Nama checker');
  v_bin text := upper(trim(p_bin)); v_sku text := trim(p_sku); v_note text := nullif(trim(p_note), '');
  v_bin_id uuid; v_item_id uuid; v_picker text; v_id uuid;
begin
  if not public.has_role(array['operator','supervisor','admin']::public.user_role[]) then
    raise exception 'Sesi situs tidak tersedia';
  end if;
  if v_note is null then raise exception 'Catatan wajib diisi: alasan bin di-hold'; end if;
  select id into v_bin_id from public.bins where bin_code = v_bin;
  select id into v_item_id from public.items where sku = v_sku;
  if v_bin_id is null or v_item_id is null then raise exception 'Bin atau SKU tidak ditemukan'; end if;

  -- A hold is for a bin still to count; a counted bin is Sesuai / Salah.
  if not exists (
    select 1 from public.pick_audit_line l
    where l.planned_date = p_date and l.from_bin = v_bin and l.sku = v_sku
      and l.line_state = 'TODO' and not l.loaded and l.wave_status <> 'CANCELLED'
  ) then
    raise exception 'Tidak ada baris yang perlu di-hold di % untuk SKU %', v_bin, v_sku;
  end if;
  select l.picked_by_name into v_picker
  from public.pick_audit_line l
  where l.planned_date = p_date and l.from_bin = v_bin and l.sku = v_sku
    and l.line_state = 'TODO' and not l.loaded and l.wave_status <> 'CANCELLED'
    and public.same_person(v_holder, l.picked_by_name)
  limit 1;
  if v_picker is not null then
    raise exception 'Checker tidak boleh picker baris di bin ini (%)', v_picker;
  end if;

  if exists (select 1 from public.pick_audit_holds
             where planned_date = p_date and bin_id = v_bin_id and item_id = v_item_id and released_at is null) then
    raise exception 'Bin % untuk SKU % sudah On hold', v_bin, v_sku;
  end if;

  begin
    insert into public.pick_audit_holds (planned_date, bin_id, item_id, note, held_by_name, created_by)
    values (p_date, v_bin_id, v_item_id, v_note, v_holder, auth.uid())
    returning id into v_id;
  exception when unique_violation then
    raise exception 'Bin % untuk SKU % sudah On hold', v_bin, v_sku;
  end;

  return jsonb_build_object('id', v_id, 'bin', v_bin, 'sku', v_sku, 'note', v_note,
    'by', v_holder, 'at', now());
end $$;

-- ---------------------------------------------------------------------
-- Release a hold by hand (a count releases it automatically, below)
-- ---------------------------------------------------------------------
create or replace function public.release_rack_bin_hold(
  p_id uuid, p_by_name text, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_by text := public.person_name(p_by_name, 'Nama');
  v_note text := nullif(trim(p_note), '');
  h public.pick_audit_holds%rowtype;
begin
  if not public.has_role(array['operator','supervisor','admin']::public.user_role[]) then
    raise exception 'Sesi situs tidak tersedia';
  end if;
  if v_note is null then raise exception 'Catatan wajib diisi: alasan lepas hold'; end if;
  select * into h from public.pick_audit_holds where id = p_id for update;
  if h.id is null then raise exception 'Hold tidak ditemukan'; end if;
  if h.released_at is not null then raise exception 'Hold ini sudah dilepas'; end if;
  update public.pick_audit_holds
     set released_at = now(), released_by_name = v_by, release_note = v_note
   where id = p_id;
  return jsonb_build_object('id', p_id, 'released_by', v_by, 'released_at', now());
end $$;

-- ---------------------------------------------------------------------
-- Per rack, system (0025 / 0026 / 0031 / 0032): count a bin, and release
-- its hold in the same transaction.
-- ---------------------------------------------------------------------
create or replace function public.record_rack_audit(
  p_date date, p_bin text, p_sku text, p_checker_name text, p_counted numeric, p_note text default null,
  p_found_sku text default null, p_correct boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_checker text := public.person_name(p_checker_name, 'Nama checker');
  v_bin uuid; v_item uuid; v_system numeric; v_diff numeric; v_target uuid; v_picker text; v_found text;
  t record; v_counted numeric; v_errors text[]; v_result text; v_attempt int;
  n_lines int := 0; n_bad int := 0;
begin
  if not public.has_role(array['operator','supervisor','admin']::public.user_role[]) then
    raise exception 'Sesi situs tidak tersedia';
  end if;
  perform public.pick_audit_correction_check(p_correct, p_note);
  if p_counted is null or p_counted < 0 then raise exception 'Jumlah hitung tidak valid'; end if;
  select id into v_bin from public.bins where bin_code = upper(trim(p_bin));
  select id into v_item from public.items where sku = trim(p_sku);
  if v_bin is null or v_item is null then raise exception 'Bin atau SKU tidak ditemukan'; end if;

  -- The lines this count covers, locked. A correction also takes the lines that passed.
  drop table if exists _lines;
  create temp table _lines on commit drop as
  select pt.id, pt.completed_at, pt.seq, pt.picked_by_name, it.sku,
         coalesce(pt.actual_quantity, pt.quantity) as qty,
         coalesce(pt.actual_batch_lot, pt.batch_lot) as batch,
         coalesce(pt.actual_expiry_date, pt.expiry_date) as expiry
  from public.pick_tasks pt
  join public.items it on it.id = pt.item_id
  join public.waves w on w.id = pt.wave_id
  join public.pick_audit_line l on l.task_id = pt.id
  where w.planned_date = p_date and coalesce(pt.actual_from_bin_id, pt.from_bin_id) = v_bin and pt.item_id = v_item
    and (l.line_state in ('TODO', 'MISMATCH') or (coalesce(p_correct, false) and l.line_state = 'OK'))
    and not l.loaded and l.wave_status <> 'CANCELLED';
  perform 1 from public.pick_tasks where id in (select id from _lines) for update;
  if not exists (select 1 from _lines) then
    raise exception 'Tidak ada baris untuk diaudit di % untuk SKU %', upper(trim(p_bin)), p_sku;
  end if;
  select picked_by_name into v_picker from _lines where public.same_person(v_checker, picked_by_name) limit 1;
  if v_picker is not null then raise exception 'Checker tidak boleh picker baris di bin ini (%)', v_picker; end if;
  v_found := public.rack_found_sku(p_found_sku, trim(p_sku), p_note);

  select coalesce(sum(quantity), 0) into v_system from public.inventory where bin_id = v_bin and item_id = v_item;
  v_diff := p_counted - v_system;
  if v_diff <> 0 and nullif(trim(p_note), '') is null then
    raise exception 'Catatan wajib diisi bila sisa di bin tidak sesuai';
  end if;
  select id into v_target from _lines order by completed_at desc, seq desc, id desc limit 1;

  for t in select * from _lines loop
    v_counted := case when t.id = v_target then greatest(t.qty - v_diff, 0) else t.qty end;
    v_errors := public.pick_audit_errors(t.sku, t.batch, t.expiry, t.qty, coalesce(v_found, t.sku), t.batch, null, v_counted, false);
    v_result := case when v_errors = '{}' then 'OK' else 'MISMATCH' end;
    select coalesce(max(attempt_no), 0) + 1 into v_attempt from public.pick_audits where task_id = t.id;
    insert into public.pick_audits (task_id, attempt_no, checker_name, found_sku, found_scanned_code, found_batch, found_expiry,
      counted_qty, damaged, expected_sku, expected_batch, expected_expiry, expected_qty, errors, result, note,
      method, rack_system, rack_counted, correction, created_by)
    values (t.id, v_attempt, v_checker, coalesce(v_found, t.sku),
      case when v_found is not null and regexp_replace(p_found_sku, '\s', '', 'g') <> v_found then regexp_replace(p_found_sku, '\s', '', 'g') end,
      public.norm_batch(t.batch), null,
      v_counted, false, t.sku, t.batch, t.expiry, t.qty, v_errors, v_result, nullif(trim(p_note), ''),
      'RACK', v_system, p_counted, coalesce(p_correct, false), auth.uid());
    n_lines := n_lines + 1;
    if v_result <> 'OK' then n_bad := n_bad + 1; end if;
  end loop;

  -- The bin was counted: its On hold is settled, with who counted it and what was left.
  update public.pick_audit_holds
     set released_at = now(), released_by_name = v_checker,
         release_note = format('Dihitung: sisa %s', p_counted)
   where planned_date = p_date and bin_id = v_bin and item_id = v_item and released_at is null;

  return jsonb_build_object('result', case when n_bad = 0 then 'OK' else 'MISMATCH' end,
    'system', v_system, 'counted', p_counted, 'diff', v_diff, 'lines', n_lines, 'found_sku', v_found);
end $$;

-- ---------------------------------------------------------------------
-- Privileges (0005: nothing is granted by default)
-- ---------------------------------------------------------------------
alter table public.pick_audit_holds enable row level security;
create policy "pick_audit_holds: read" on public.pick_audit_holds
  for select to authenticated using ((select public.is_active()));
-- No write policy: holds are placed and released only through the RPCs.
grant select on public.pick_audit_holds, public.pick_audit_hold to authenticated;
revoke insert, update, delete, truncate on public.pick_audit_holds from authenticated, anon;
grant all on public.pick_audit_holds to service_role;

revoke execute on function public.hold_rack_bin(date, text, text, text, text),
  public.release_rack_bin_hold(uuid, text, text) from public, anon;
grant execute on function public.hold_rack_bin(date, text, text, text, text),
  public.release_rack_bin_hold(uuid, text, text) to authenticated;
revoke execute on function public.record_rack_audit(date, text, text, text, numeric, text, text, boolean) from public, anon;
grant execute on function public.record_rack_audit(date, text, text, text, numeric, text, text, boolean) to authenticated;

-- The rack page refreshes when a hold is placed or released (same guard as 0015).
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise notice 'supabase_realtime publication not found; skipping';
    return;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pick_audit_holds') then
    execute 'alter publication supabase_realtime add table public.pick_audit_holds';
  end if;
end $$;
