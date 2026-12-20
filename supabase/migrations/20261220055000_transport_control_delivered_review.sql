-- Inspection submission stays restricted to pastrim/gati. Dispatch may review a
-- pending inspection after delivery, but cannot rewrite a completed visit.
create or replace function public.transport_control_review_v1(p_control_id uuid,p_actor_id uuid,p_attempt_id uuid,p_decision text,p_note text default '')
returns jsonb language plpgsql security invoker set search_path='' as $$
declare c public.transport_controls%rowtype; o public.transport_orders%rowtype; u public.users%rowtype; reviewer public.users%rowtype; b public.base_ready_bonuses%rowtype; pid bigint; d jsonb; items jsonb; stairs jsonb; area numeric; price numeric; changed boolean; pieces numeric; t timestamptz:=clock_timestamp();
begin
 select * into reviewer from public.users where id=p_actor_id and is_active is true;
 if reviewer.id is null or reviewer.id='19d3ab97-2067-493a-aeb1-8a23572dc5f8'::uuid or coalesce(upper(reviewer.role),'') not in ('DISPATCH','ADMIN','ADMIN_MASTER','OWNER','PRONAR','SUPERADMIN') then raise exception 'CONTROL_REVIEW_FORBIDDEN'; end if;
 if p_decision is null or p_decision not in ('APPROVED','RETURNED') then raise exception 'CONTROL_DECISION_INVALID'; end if;
 select * into c from public.transport_controls where id=p_control_id;
 if c.id is null then raise exception 'CONTROL_NOT_FOUND'; end if;
 select * into o from public.transport_orders where id=c.order_id for update;
 select * into c from public.transport_controls where id=p_control_id for update;
 if c.attempt_id is distinct from p_attempt_id then raise exception 'CONTROL_ATTEMPT_CHANGED'; end if;
 if c.status=p_decision then return to_jsonb(c); end if;
 if c.status<>'PENDING' then raise exception 'CONTROL_REVIEW_CONFLICT'; end if;
 if p_decision='RETURNED' then
  if length(btrim(coalesce(p_note,'')))<3 then raise exception 'CONTROL_REASON_REQUIRED'; end if;
  update public.transport_controls set status='RETURNED',reviewed_at=t,reviewed_by=p_actor_id,review_note=left(p_note,500),updated_at=t where id=c.id returning * into c;
  return to_jsonb(c);
 end if;
 if o.id is distinct from c.order_id or o.status is null or o.status not in ('pastrim','gati','done')
    or public.transport_control_snapshot_v1(o.data) is distinct from c.original_snapshot then
  raise exception 'CONTROL_ORDER_CHANGED';
 end if;
 if o.status='done' then
  -- order_id points to one immutable visit. A new visit of the same T-code
  -- must never inherit a review, even if it has identical measurements.
  if o.visit_nr is null or o.visit_nr < 1
     or (o.data->>'visit_nr') is distinct from o.visit_nr::text
     or (o.data->>'order_id') is distinct from o.id::text
     or o.created_at is null or c.submitted_at is null or c.submitted_at < o.created_at
     or nullif(o.data->>'delivered_at','') is null
     or (o.data->>'delivered_at')::timestamptz < c.submitted_at then
   raise exception 'CONTROL_ORDER_CHANGED';
  end if;

  -- Compare each kind, quantity and area in the same order as the existing
  -- canonicalizer. Equal total area alone does not imply equal pieces.
  select jsonb_agg(jsonb_build_array(r->>'kind',(r->>'qty')::numeric,(r->>'m2')::numeric)
                   order by r->>'kind',pos), sum((r->>'qty')::numeric)
    into items,pieces
    from jsonb_array_elements(c.proposed_rows) with ordinality x(r,pos);
  if items is distinct from public.transport_control_rows_v1(o.data)
     or pieces is distinct from c.physical_count then
   raise exception 'CONTROL_ORDER_CHANGED';
  end if;

  -- The API verifies the photos' actual bytes before calling this RPC.
  -- Also verify that this exact attempt still has all of its stored proofs.
  if c.files_deleted_at is not null or jsonb_array_length(c.photos) not between 1 and 6
     or exists (
       select 1 from jsonb_array_elements(c.photos) with ordinality x(ph,pos)
       where (ph->>'path') is distinct from concat(c.worker_id,'/',c.id,'/',c.attempt_id,'/',pos-1,'.jpg')
          or not exists (
            select 1 from storage.objects where bucket_id='transport-control-evidence' and name=ph->>'path'
          )
     ) then
   raise exception 'CONTROL_PHOTOS_REQUIRED';
  end if;
 else
  d:=coalesce(o.data,'{}');
  select coalesce(jsonb_agg(jsonb_build_object('id',r->>'id','m2',r->>'m2','qty',r->>'qty') order by pos),'[]') into items from jsonb_array_elements(c.proposed_rows) with ordinality x(r,pos) where r->>'kind'='tepiha'; d:=jsonb_set(d,'{tepiha}',items);
  select coalesce(jsonb_agg(jsonb_build_object('id',r->>'id','m2',r->>'m2','qty',r->>'qty') order by pos),'[]') into items from jsonb_array_elements(c.proposed_rows) with ordinality x(r,pos) where r->>'kind'='staza'; d:=jsonb_set(d,'{staza}',items);
  select jsonb_build_object('qty',(r->>'qty')::numeric,'per',(r->>'m2')::numeric) into stairs from jsonb_array_elements(c.proposed_rows) r where r->>'kind'='shkallore'; d:=jsonb_set(d,'{shkallore}',coalesce(stairs,'{"qty":0,"per":0.3}'));
  changed:=public.transport_control_rows_v1(d) is distinct from public.transport_control_rows_v1(o.data);
  if changed and length(btrim(c.note))<3 then raise exception 'CONTROL_REASON_REQUIRED'; end if;
  if changed then
   if coalesce((o.data->'pay'->>'paid')::numeric,0)>0 or exists(select 1 from public.arka_pending_payments where transport_order_id=o.id and type='TRANSPORT' and status<>'VOIDED') then raise exception 'CONTROL_PAID_ORDER_REVIEW_REQUIRED'; end if;
   select round(sum((r->>'qty')::numeric*(r->>'m2')::numeric),2) into area from jsonb_array_elements(c.proposed_rows) r;
   price:=round(area*(c.original_snapshot->>'rate')::numeric,2);
   d:=d-'tepihaRows'-'stazaRows';
   d:=d||jsonb_build_object('pieces',c.physical_count,'cope',c.physical_count,'m2',area,'m2_total',area,'totalM2',area,'total_m2',area,'total',price,'totalEuro',price,'total_eur',price,'price_total',price,
    'pay',coalesce(o.data->'pay','{}')||jsonb_build_object('m2',area,'euro',price,'debt',price), 'transport_control_id',c.id);
   update public.transport_orders set data=d,updated_at=t where id=o.id returning * into o;
  end if;
 end if;

 -- Reuse the original, locked approval and fixed-bonus ledger for both paths.
 update public.transport_controls set status='APPROVED',approved_snapshot=public.transport_control_snapshot_v1(o.data),reviewed_at=t,reviewed_by=p_actor_id,review_note=left(coalesce(p_note,''),500),updated_at=t where id=c.id returning * into c;
 select * into u from public.users where id=c.worker_id and is_active is true;
 if u.id is null then raise exception 'CONTROL_WORKER_INACTIVE'; end if;
 insert into public.base_ready_bonuses(order_id,transport_control_id,worker_pin,worker_name,worker_role,m2,rate_m2,amount,entered_at,ready_at,eligible,status,remaining_amount,reserved_amount,retained_amount,idempotency_key,reason,metadata,activated_at,activation_source,qualification_source,qualification_at)
 values(null,c.id,u.pin,u.name,u.role,0,0,0.50,c.created_at,t,true,'EARNED',0.50,0,0,concat('TRANSPORT_CONTROL:',c.id),'TRANSPORT_CONTROL_APPROVED',jsonb_build_object('source_module','TRANSPORT_CONTROL','transport_order_id',o.id,'transport_code',o.code_str),t,'DISPATCH_CONTROL','TRANSPORT_CONTROL',t)
 returning * into b;
 insert into public.arka_pending_payments(order_id,transport_order_id,transport_code_str,amount,type,status,note,client_name,created_by_pin,created_by_name,approved_by_pin,approved_by_name,handoff_note,source_module,idempotency_key,created_at,updated_at)
 values(null,o.id,o.code_str,0.50,'READY_48H_BONUS','ACCEPTED_BY_DISPATCH',concat('KONTROLL TRANSPORTI • ',o.code_str,' • 0.50 €'),o.client_name,u.pin,u.name,reviewer.pin,reviewer.name,concat('READY_BONUS_OPEN:',b.id),'TRANSPORT_CONTROL',concat('TRANSPORT_CONTROL:',c.id),t,t) returning id into pid;
 update public.base_ready_bonuses set arka_payment_id=pid where id=b.id;
 return to_jsonb(c);
end $$;

revoke all on function public.transport_control_review_v1(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.transport_control_review_v1(uuid,uuid,uuid,text,text) to service_role;
