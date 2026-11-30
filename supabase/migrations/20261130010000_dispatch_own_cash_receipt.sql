-- Dispatch can record cash it collected. The same receipt event and cash-ledger
-- transaction used for another worker records the dispatcher as both parties.
do $migration$
declare
  definition text;
  old_guard text := $old$if w=a.id then raise exception 'HANDOFF_RECEIPT_SELF_APPROVAL'; end if;$old$;
  new_guard text := $new$if w=a.id and (upper(a.role)<>'DISPATCH' or p_event_kind<>'RECEIPT') then raise exception 'HANDOFF_RECEIPT_SELF_APPROVAL'; end if;$new$;
  old_capability text := $old$'can_receive',v_manager and coalesce(h.receipt_worker_id,u.id)<>a.id$old$;
  new_capability text := $new$'can_receive',v_manager and (coalesce(h.receipt_worker_id,u.id)<>a.id or (u.id=a.id and upper(a.role)='DISPATCH'))$new$;
begin
  definition := pg_get_functiondef('private.record_cash_handoff_receipt_v1(uuid,bigint,text,numeric,numeric,text,text,text)'::regprocedure);
  if position(new_guard in definition)=0 then
    if position(old_guard in definition)=0 then raise exception 'DISPATCH_OWN_RECEIPT_WRITE_GUARD_MISSING'; end if;
    execute replace(definition, old_guard, new_guard);
  end if;

  definition := pg_get_functiondef('private.read_cash_handoff_receipts_v1(uuid,text)'::regprocedure);
  if position(new_capability in definition)=0 then
    if position(old_capability in definition)=0 then raise exception 'DISPATCH_OWN_RECEIPT_READ_GUARD_MISSING'; end if;
    execute replace(definition, old_capability, new_capability);
  end if;
end;
$migration$;
