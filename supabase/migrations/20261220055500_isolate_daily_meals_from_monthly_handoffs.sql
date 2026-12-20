-- Keep the historical meal ledger and previously submitted receipts intact.
-- A new monthly-policy cash handoff must not collect a carry from the retired
-- daily program. Submission locks the preview's IDs and verifies its hash again.
do $migration$
declare
  original text := pg_get_functiondef('private.preview_worker_handoff_v1(uuid,jsonb)'::regprocedure);
  meal_filter text := $find$where p.created_by_pin=a.pin and p.type='MEAL_PAYMENT' and p.amount>0$find$;
  new_filter text := $put$where daily_allowed and p.created_by_pin=a.pin and p.type='MEAL_PAYMENT' and p.amount>0$put$;
begin
  if strpos(original, new_filter) > 0 then return; end if;
  if array_length(string_to_array(original,meal_filter),1) is distinct from 2
     or strpos(original,'daily_allowed:=public.meal_policy_schedule_v1(today) is null;') = 0
     or strpos(original,'into meal_rows,meal_ids,meals') = 0 then
    raise exception 'Worker handoff meal selection changed. Review the current function before migrating.';
  end if;
  execute replace(original,meal_filter,new_filter);
end $migration$;
