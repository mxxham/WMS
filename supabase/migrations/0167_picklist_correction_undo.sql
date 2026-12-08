-- =====================================================================
-- 0167  A koreksi picklist goes with the row it was booked for
--
--  8 Dec 2026, Inventory -> Rekonsiliasi SAP: entering picklist 109827131
--  booked +27 / +90 / +48 / +48 as FOUND at four bins the paper took from
--  and the system held at 0 (0057). Two of those rows were then entered
--  again with the real bins, so their picks were cancelled -- and
--  "Batalkan posting pick" put the cartons back (0034, 0068) but left the
--  two +48 behind: 96 cartons in CC10D01 / CC10D02, the two bins a rack
--  count had emptied at 09:23 that morning. The day's on hand carries
--  adjustments (0113), so SKU 550044709 read "WMS lebih 392" instead of
--  179 and the comparison moved while the shift was still entering paper.
--
--  The paper is evidence, not a permanent claim: when a row is undone, what
--  was booked only to make that row possible goes with it.
--  unpost_task now withdraws every FOUND correction whose note names the
--  row (<date> NO <wave> #<seq> -- the note 0057 writes and
--  picklist_corrections reads), after the cartons are back in the bin, so
--  the withdrawal can only take what the bin really holds. That cap is what
--  leaves the other use of a correction alone: the +11 of a
--  "batalkan Bin To Bin" is stock that left through another pick, the bin is
--  empty by the time the row is undone, nothing is withdrawn, and the count
--  task stays what settles it. The correction that same undo books for itself
--  (<date> NO <wave> #<seq> batalkan Bin To Bin) is not paper evidence and is
--  never withdrawn at all.
--
--  The withdrawal is an adjustment of its own -- reason DATA_ENTRY,
--  ref_id = the correction it cancels -- never an edit: movements stay
--  append-only. picklist_corrections shows it as `withdrawn` and `added` as
--  the net, so the Wave page's Koreksi picklist stops claiming stock that
--  was taken back. The count task is not closed by this: the floor still
--  confirms the bin (and after a withdrawal the system already says what
--  the count said, so it closes with no variance).
-- =====================================================================

-- "<date> NO <wave> #<seq>[ why] (sistem <had>, kertas <paper>)" -- the note
-- 0057 writes. One reader for the screen and for the withdrawal below.
create or replace function public.picklist_correction_note(p_note text)
returns text[] language sql immutable set search_path = public as $$
  select regexp_match(coalesce(p_note, ''),
    '^Koreksi picklist: (\d{4}-\d{2}-\d{2}) NO (\S+) #(\d+).*\(sistem ([0-9.]+), kertas ([0-9.]+)\)$');
$$;

-- Take back what a koreksi picklist added, as far as the bin still holds it.
-- Returns the quantity withdrawn. Safe to call twice: a correction that
-- already has its withdrawal is skipped.
create or replace function public.picklist_correction_withdraw(
  p_wave_id uuid, p_seq int, p_by_name text, p_reason text)
returns numeric language plpgsql security definer set search_path = public as $$
declare
  w record; r record; v_have numeric; v_take numeric; v_total numeric := 0; v_left numeric;
begin
  select planned_date, wave_no into w from public.waves where id = p_wave_id;
  if w.wave_no is null or p_seq is null then return 0; end if;
  perform set_config('app.by_name', public.person_name(p_by_name), true);
  perform set_config('app.adjust_reason', 'DATA_ENTRY', true);
  perform set_config('app.adjust_approved', 'on', true);

  for r in
    select c.id, c.item_id, c.to_bin_id, c.batch_lot, c.expiry_date, c.quantity
    from (select m.*, public.picklist_correction_note(m.note) as p from public.movements m
          where m.type = 'adjustment' and m.reason_code = 'FOUND' and m.to_bin_id is not null) c
    where c.p[1] = w.planned_date::text and c.p[2] = w.wave_no and c.p[3] = p_seq::text
      -- A correction the undo itself books ("... batalkan Bin To Bin", 0057) only
      -- gets the pickface's cartons back to the bin the move came from. It is
      -- not paper evidence and is consumed by the very move it makes possible,
      -- so it is never withdrawn here.
      and c.note not like '%batalkan Bin To Bin (sistem%'
      and not exists (select 1 from public.movements x where x.ref_id = c.id and x.type = 'adjustment')
    order by c.created_at
  loop
    -- What is left of it: the cartons the row took are back in the bin (the
    -- caller restores them first), so a bin still holding less than the paper
    -- claims had its cartons leave some other way -- that part is not ours.
    v_have := public.sheet_have(r.to_bin_id, r.item_id, r.batch_lot, r.expiry_date);
    v_take := least(r.quantity, greatest(v_have, 0));
    if v_take <= 0 then continue; end if;
    v_left := r.quantity - v_take;
    insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, ref_id)
    values ('adjustment', r.item_id, r.batch_lot, -v_take, r.to_bin_id, r.expiry_date, 'DATA_ENTRY',
            format('Batalkan koreksi picklist %s: %s%s', coalesce(nullif(trim(p_reason), ''), '-'),
                   (select format('%s di %s', g.quantity, b.bin_code) from public.movements g
                      join public.bins b on b.id = g.to_bin_id where g.id = r.id),
                   case when v_left > 0 then format(' (sisa %s tidak ada di bin)', v_left) else '' end),
            r.id);
    v_total := v_total + v_take;
  end loop;

  perform set_config('app.adjust_approved', '', true);
  perform set_config('app.adjust_reason', '', true);
  return v_total;
end $$;
revoke execute on function public.picklist_correction_withdraw(uuid, int, text, text) from public, anon, authenticated;

-- Same rows, plus what was taken back (`withdrawn`) and `added` as the net.
create or replace view public.picklist_corrections with (security_invoker = true) as
select m.id, m.created_at, m.by_name,
       (x.p)[1]::date as planned_date, (x.p)[2] as wave_no, (x.p)[3]::int as seq,
       (x.p)[4]::numeric as had, (x.p)[5]::numeric as paper,
       b.bin_code, it.sku, it.description, it.uom, m.batch_lot, m.expiry_date,
       m.quantity - coalesce(w.withdrawn, 0) as added,
       coalesce((select sum(v.quantity) from public.inventory v
                 where v.bin_id = m.to_bin_id and v.item_id = m.item_id and v.batch_lot = m.batch_lot
                   and v.expiry_date is not distinct from m.expiry_date), 0) as stock_now,
       c.id as count_id, c.status as count_status, c.closed_at as count_closed_at,
       coalesce(w.withdrawn, 0) as withdrawn
from public.movements m
cross join lateral (select public.picklist_correction_note(m.note) as p) x
join public.bins b on b.id = m.to_bin_id
join public.items it on it.id = m.item_id
left join lateral (select sum(-r.quantity) as withdrawn from public.movements r
                   where r.ref_id = m.id and r.type = 'adjustment' and r.reason_code = 'DATA_ENTRY') w on true
left join lateral (select c.id, c.status, c.closed_at from public.count_tasks c
                   where c.bin_id = m.to_bin_id and c.reason like '%Koreksi picklist%'
                   order by (c.created_at >= m.created_at - interval '1 minute') desc, c.created_at desc limit 1) c on true
where m.type = 'adjustment' and m.reason_code = 'FOUND' and x.p is not null;
grant select on public.picklist_corrections to authenticated;

-- unpost_task (0068) + the withdrawal of the row's corrections; nothing else changed.
create or replace function public.unpost_task(p_task_id uuid, p_by_name text, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text; v_reason text := nullif(trim(p_reason), '');
  t public.pick_tasks%rowtype; v_wave public.waves%rowtype; v_sh text;
  v_qty numeric; v_from uuid; v_batch text; v_exp date; v_undone numeric;
begin
  if not public.has_role(array['supervisor','admin']::public.user_role[])
     and coalesce(current_setting('app.sheet_engine', true), '') <> 'on' then
    raise exception 'Hanya supervisor atau admin yang bisa membatalkan posting';
  end if;
  v_name := public.person_name(p_by_name, 'Nama Anda');
  if v_reason is null then raise exception 'Alasan batalkan posting wajib diisi'; end if;

  select * into t from public.pick_tasks where id = p_task_id for update;
  if t.id is null then raise exception 'Tugas tidak ditemukan'; end if;
  if t.status <> 'COMPLETED' then raise exception 'Tugas ini belum diposting'; end if;
  select * into v_wave from public.waves where id = t.wave_id for update;
  if v_wave.status = 'CANCELLED' then raise exception 'Wave dibatalkan: posting tidak bisa dibatalkan'; end if;
  if t.task_type = 'PICK' then
    if exists (select 1 from public.shipment_loads where wave_id = t.wave_id and shipment_number = t.shipment_number) then
      raise exception 'Shipment % sudah dimuat: posting tidak bisa dibatalkan', t.shipment_number;
    end if;
    if exists (select 1 from public.pick_audits where task_id = t.id) then
      raise exception 'Baris ini sudah diaudit picking: betulkan lewat Ubah di audit picking';
    end if;
  end if;

  v_qty := coalesce(t.actual_quantity, t.quantity);
  v_from := coalesce(t.actual_from_bin_id, t.from_bin_id);
  v_batch := coalesce(t.actual_batch_lot, t.batch_lot);
  v_exp := coalesce(t.actual_expiry_date, t.expiry_date);
  v_sh := coalesce(t.shipment_number, '-');

  perform set_config('app.by_name', v_name, true);
  if v_qty > 0 then
    if t.task_type = 'PICK' then
      -- The picked cartons go back into the bin they came from.
      perform set_config('app.adjust_reason', 'DATA_ENTRY', true);
      perform set_config('app.adjust_approved', 'on', true);
      insert into public.movements (type, item_id, batch_lot, quantity, to_bin_id, expiry_date, reason_code, note, ref_id)
      values ('adjustment', t.item_id, v_batch, v_qty, v_from, v_exp, 'DATA_ENTRY',
              format('Batalkan posting pick NO %s SH %s #%s: %s', v_wave.wave_no, v_sh, t.seq, v_reason), t.id);
      perform set_config('app.adjust_approved', '', true);
      perform set_config('app.adjust_reason', '', true);
    else
      -- The relocation goes back: from the pickface to the bin it left.
      insert into public.movements (type, item_id, batch_lot, quantity, from_bin_id, to_bin_id, expiry_date, note, ref_id)
      values ('transfer', t.item_id, v_batch, v_qty, t.to_bin_id, v_from, v_exp,
              format('Batalkan posting relokasi NO %s #%s: %s', v_wave.wave_no, t.seq, v_reason), t.id);
    end if;
  end if;

  -- The row is not what the paper said after all: what was booked only to make
  -- it possible (0057) goes with it, as far as the bin still holds it.
  v_undone := public.picklist_correction_withdraw(t.wave_id, t.seq, v_name, v_reason);

  update public.pick_tasks set
    status = 'PLANNED', completed_at = null, completed_by = null,
    actual_quantity = null, actual_from_bin_id = null, actual_batch_lot = null, actual_expiry_date = null,
    deviation_reason = null, picked_by_name = null, scanned_code = null, scan_method = null, bulk_posted = false,
    post_no = post_no + 1
  where id = t.id;

  if t.task_type = 'PICK' then
    update public.outbound set quantity_picked = greatest(quantity_picked - v_qty, 0),
      status = case when status = 'COMPLETED' then 'PLANNED' else status end,
      completed_at = case when status = 'COMPLETED' then null else completed_at end
    where wave_id = t.wave_id and shipment_number = t.shipment_number and item_id = t.item_id;
  end if;
  if v_wave.status = 'COMPLETED' then
    update public.waves set status = 'PENDING' where id = v_wave.id;
    perform public.log_execution_event('WAVE', v_wave.id, 'COMPLETED', 'PENDING', format('dibuka lagi: batalkan posting #%s', t.seq));
  end if;
  perform public.log_execution_event('TASK', t.id, 'COMPLETED', 'PLANNED',
    format('batalkan posting oleh %s: %s%s', v_name, v_reason,
           case when v_undone > 0 then format(' (koreksi picklist +%s dicabut)', v_undone) else '' end));

  return jsonb_build_object('result', 'UNPOSTED', 'task_id', t.id, 'quantity', v_qty,
                            'wave_reopened', v_wave.status = 'COMPLETED', 'correction_undone', v_undone);
end $$;
