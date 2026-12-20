import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { controlAction } from '../lib/transportControlServer.js';
import { measurementSnapshot,controlRows,controlTotals,validateControlRows } from '../lib/transportControl.js';
import { BUJAR_USER_ID as bujar } from '../lib/baseBonusEvidence.js';
const db=new PGlite(),fixture=JSON.parse(fs.readFileSync('tools/fixtures/transport-control-ledger.json','utf8'));
await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);create table storage.objects(id uuid default gen_random_uuid(),bucket_id text,name text,metadata jsonb);alter table storage.objects enable row level security;grant usage on schema public,storage to service_role,anon,authenticated;grant all on all tables in schema storage to service_role;`);
await db.exec(fs.readFileSync('tools/fixtures/base-bonus-evidence-schema.sql','utf8'));
await db.exec(`create table public.transport_orders(id uuid primary key,code_str text,client_name text,client_id uuid,status text,created_at timestamptz default now(),updated_at timestamptz,data jsonb);create unique index pending_idem on arka_pending_payments(idempotency_key) where idempotency_key is not null;`);
for(const table of ['cash_handoffs','cash_handoff_items','base_ready_bonus_allocations']){
 const cols=fixture.columns.filter(c=>c.table===table).map(c=>`"${c.name}" ${c.default?.startsWith('nextval')?'bigserial':c.type+(c.default?' default '+c.default:'')}`);await db.exec(`create table public.${table}(${cols.join(',')});`);
}
await db.exec('create unique index bonus_handoff_unique on base_ready_bonus_allocations(bonus_id,handoff_id)');
for(const c of fixture.columns.filter(c=>c.table==='base_ready_bonuses'&&c.default&&!c.default.startsWith('nextval')))await db.exec(`alter table base_ready_bonuses alter column "${c.name}" set default ${c.default}`);
for(const f of fixture.functions)await db.exec(f.definition);
await db.exec(`create function submit_cash_handoff_atomic(actor_pin text,actor_name text,actor_role text,payment_ids bigint[],amount_declared numeric,handoff_note text,idempotency_key text,meal_payment_ids bigint[]) returns jsonb language plpgsql as $$ declare h public.cash_handoffs%rowtype; pid bigint; begin select * into h from cash_handoffs where note=idempotency_key; if h.id is null then insert into cash_handoffs(amount,status,note) values(100,'PENDING_DISPATCH_APPROVAL',idempotency_key) returning * into h;insert into cash_handoff_items(handoff_id,amount)values(h.id,100);end if;return jsonb_build_object('ok',true,'handoff',to_jsonb(h));end $$;`);
await db.exec(fs.readFileSync('supabase/migrations/20261108145037_transport_control_bonus.sql','utf8'));
await db.exec(fs.readFileSync('supabase/migrations/20261108163700_transport_control_empty_rows.sql','utf8'));
await db.exec('alter table public.transport_orders add column visit_nr integer default 1');
await db.exec(fs.readFileSync('supabase/migrations/20261220055000_transport_control_delivered_review.sql','utf8'));
await db.exec(`create trigger enforce_bujar before insert or update on base_ready_bonuses for each row execute function enforce_bujar_only_base_bonus_v1();create trigger handoff_bonus after update of status on cash_handoffs for each row execute function base_ready_bonus_handoff_status_v1();grant all on all tables in schema public to service_role;grant all on all sequences in schema public to service_role;`);
const dispatch=randomUUID(),other=randomUUID();
for(const [id,pin,role]of [[bujar,'5555','PUNTOR'],[dispatch,'2020','DISPATCH'],[other,'1111','PUNTOR']])await db.query('insert into users(id,pin,name,role,is_active)values($1,$2,$3,$4,true)',[id,pin,role,role]);
await db.exec('set role service_role');
const one=async(sql,args=[])=> (await db.query(sql,args)).rows[0]?.v;
let idx=0;
const data={tepiha:[{id:'a',m2:'3.7',qty:'1'},{id:'b',m2:'1.2',qty:'1'}],staza:[],shkallore:{per:0.3,qty:0},pay:{rate:1.8,m2:4.9,euro:8.82,paid:0},notes:'KEEP ME'};
async function order(d=data){const id=randomUUID();await db.query('insert into transport_orders(id,code_str,client_name,status,data) values($1,$2,$3,$4,$5)',[id,`T${++idx}`,'Fixture','pastrim',d]);return {id,data:d};}
const prepare=async(o,overrides={})=>{const p={rows:controlRows(o.data),count:2,actor:bujar,attempt:randomUUID(),snapshot:measurementSnapshot(o.data),note:'',hashes:[(++idx).toString(16).padStart(64,'0')],...overrides};return one('select transport_control_prepare_v1($1,$2,$3,$4,$5,$6,$7,$8) v',[o.id,p.actor,p.attempt,p.snapshot,p.rows,p.count,p.note,p.hashes]);};
async function submit(c){for(const ph of c.photos)await db.query('insert into storage.objects(bucket_id,name)values($1,$2)',['transport-control-evidence',ph.path]);return one('select transport_control_submit_v1($1,$2,$3) v',[c.id,bujar,c.attempt_id]);}
const review=(c,decision='APPROVED',actor=dispatch,note='')=>one('select transport_control_review_v1($1,$2,$3,$4,$5) v',[c.id,actor,c.attempt_id,decision,note]);
const bonus=c=>one('select to_jsonb(b) v from base_ready_bonuses b where transport_control_id=$1',[c.id]);
const pass=m=>console.log('PASS',m);
const legacyData={...data,tepiha:[{id:'blank-first',qty:'',m2:''},...data.tepiha,{id:'blank-last',qty:' ',m2:' '}],staza:[{id:'blank-runner',qty:'',m2:''}],shkallore:{qty:'',per:''}};
assert.equal(controlRows(legacyData).length,2);
assert.equal(controlRows({...data,tepiha:[{id:'partial',qty:'1',m2:''}]}).length,1);
await assert.rejects(async()=>validateControlRows(controlRows({...data,tepiha:[{id:'partial',qty:'1',m2:''}]})),/MEASUREMENTS_INVALID/);
assert.deepEqual(await one('select transport_control_rows_v1($1) v',[legacyData]),await one('select transport_control_rows_v1($1) v',[data]));
const legacyOrder=await order(legacyData),legacyControl=await prepare(legacyOrder);await submit(legacyControl);await review(legacyControl);await review(legacyControl);
assert.equal((await bonus(legacyControl)).amount,0.5);
assert.deepEqual(await one('select data v from transport_orders where id=$1',[legacyOrder.id]),legacyData);
assert.equal(await one('select count(*)::int v from base_ready_bonuses where transport_control_id=$1',[legacyControl.id]),1);
pass('blank legacy rows/stairs normalize without false changes, preserve original data and approve exactly once');
const o=await order();await assert.rejects(prepare(o,{actor:other}),/BUJAR_ONLY/);await assert.rejects(prepare(o,{count:3}),/COUNT_MISMATCH/);await assert.rejects(prepare(o,{hashes:[]}),/PHOTOS_REQUIRED/);await assert.rejects(prepare(o,{rows:[{id:'a',kind:'tepiha',qty:1,m2:-1}],count:1}),/MEASUREMENTS_INVALID/);pass('author, physical count, photos and positive measurements enforced by database');
const c=await prepare(o);assert.equal((await prepare(o,{attempt:c.attempt_id})).id,c.id);await assert.rejects(one('select transport_control_submit_v1($1,$2,$3) v',[c.id,bujar,c.attempt_id]),/PHOTOS_REQUIRED/);const pending=await submit(c);assert.equal(pending.status,'PENDING');assert.equal(await bonus(c),undefined);
for(const actor of [bujar,other])await assert.rejects(review(c,'APPROVED',actor),/REVIEW_FORBIDDEN/);
await review(c);assert.equal((await bonus(c)).amount,0.5);assert.equal((await bonus(c)).remaining_amount,0.5);assert.equal((await bonus(c)).m2,0.0);assert.equal((await bonus(c)).rate_m2,0.0);assert.equal((await bonus(c)).order_id,null);await review(c);assert.equal(await one('select count(*)::int v from base_ready_bonuses where transport_control_id=$1',[c.id]),1);assert.equal(await one("select count(*)::int v from arka_pending_payments where idempotency_key=$1",['TRANSPORT_CONTROL:'+c.id]),1);pass('approval immediately awards fixed 0.50 once, with an unpaid customer and no invented BASE order');
await assert.rejects(db.query("update transport_orders set data=jsonb_set(data,'{tepiha,0,m2}','\"9\"') where id=$1",[o.id]),/MEASUREMENTS_LOCKED/);
await db.query("update transport_orders set data=jsonb_set(data,'{pay,paid}','8.82') where id=$1",[o.id]);pass('approved measurements locked; real payment recording remains allowed');
await db.query("update transport_orders set data=jsonb_set(data,'{tepiha,0,qty}','1')||'{\"totalEuro\":8.82,\"pieces\":2}'::jsonb where id=$1",[o.id]);
await assert.rejects(db.query("update transport_orders set data=jsonb_set(data,'{pay,euro}','4.41') where id=$1",[o.id]),/MEASUREMENTS_LOCKED/);pass('normal payment normalization is allowed while total-only underreporting is blocked');
const b=await bonus(c);let cash=await one('select submit_cash_handoff_with_ready_bonus_v1($1,$2,$3,$4,null,null,$5,$6,$7) v',['5555','Bujar','PUNTOR',[],randomUUID(),[],[b.arka_payment_id]]);assert.equal(cash.readyBonusTotal,0.5);assert.equal(cash.handoff.amount,99.5);assert.equal(cash.verification.itemSum,99.5);assert.equal((await bonus(c)).remaining_amount,0.0);assert.equal((await bonus(c)).reserved_amount,0.5);
await db.query("update cash_handoffs set status='REJECTED' where id=$1",[cash.handoff.id]);assert.equal((await bonus(c)).remaining_amount,0.5);assert.equal((await bonus(c)).reserved_amount,0.0);
cash=await one('select submit_cash_handoff_with_ready_bonus_v1($1,$2,$3,$4,null,null,$5,$6,$7) v',['5555','Bujar','PUNTOR',[],randomUUID(),[],[b.arka_payment_id]]);await db.query("update cash_handoffs set status='ACCEPTED' where id=$1",[cash.handoff.id]);assert.equal((await bonus(c)).retained_amount,0.5);assert.equal((await bonus(c)).remaining_amount,0.0);await assert.rejects(one('select submit_cash_handoff_with_ready_bonus_v1($1,$2,$3,$4,null,null,$5,$6,$7) v',['5555','Bujar','PUNTOR',[],randomUUID(),[],[b.arka_payment_id]]),/NOT_AVAILABLE/);pass('actual existing handoff functions deduct once, reverse rejection, retain acceptance and block double payout');
const modified=await order(),more=[...controlRows(data),{id:'new',kind:'tepiha',qty:1,m2:5.8}];let m=await prepare(modified,{rows:more,count:3,note:'Tepih i paregjistruar'});await submit(m);await review(m);const changed=await one('select data v from transport_orders where id=$1',[modified.id]);assert.equal(changed.pay.m2,10.7);assert.equal(changed.pay.euro,19.26);assert.equal(changed.notes,'KEEP ME');assert.equal(changed.pay.paid,0);pass('approved additions update totals atomically and preserve unrelated fields');
const paid=await order({...data,pay:{...data.pay,paid:2}});m=await prepare(paid,{rows:more,count:3,note:'Tepih i paregjistruar'});await submit(m);await assert.rejects(review(m),/PAID_ORDER_REVIEW_REQUIRED/);assert.equal(await bonus(m),undefined);pass('paid financial records are protected from silent amount changes');
const stale=await order();m=await prepare(stale);await submit(m);await db.query("update transport_orders set data=jsonb_set(data,'{tepiha,0,m2}','\"4\"') where id=$1",[stale.id]);await assert.rejects(review(m),/ORDER_CHANGED/);assert.equal(await bonus(m),undefined);await review(m,'RETURNED',dispatch,'Rikontrollo masat');const updated=await one('select data v from transport_orders where id=$1',[stale.id]);const retry=await prepare({id:stale.id,data:updated});assert.equal(retry.history.length,1);assert.equal(retry.history[0].status,'RETURNED');await assert.rejects(review(m),/ATTEMPT_CHANGED/);pass('stale snapshots cannot overwrite concurrent edits; return/resubmit preserves evidence and review history');
const dupe=await prepare(await order(),{hashes:[c.photos[0].hash]});await assert.rejects(submit(dupe),/DUPLICATE_PHOTO/);pass('proof from another client cannot earn another bonus');

// A pending inspection can outlive a delivery. Review may only credit the
// worker, and must leave the complete order row and customer balance alone.
async function deliveredInspection(overrides={}) {
 const visit=await order();
 const inspection=await prepare(visit,overrides);
 await submit(inspection);
 await db.query(`update transport_orders set status='done',updated_at=clock_timestamp(),
   data=jsonb_set(data,'{pay,paid}','8.82')||jsonb_build_object(
     'order_id',id,'visit_nr',visit_nr,'delivered_at',clock_timestamp(),'status','done')
   where id=$1`,[visit.id]);
 return inspection;
}
const fullOrder=check=>one('select to_jsonb(t) v from transport_orders t where id=$1',[check.order_id]);
const finished=await deliveredInspection(), deliveredRow=await fullOrder(finished);
assert.equal(await bonus(finished),undefined);
await assert.rejects(review(finished,'APPROVED',other),/REVIEW_FORBIDDEN/);
await assert.rejects(review({...finished,attempt_id:randomUUID()}),/ATTEMPT_CHANGED/);
assert.equal((await review(finished)).status,'APPROVED');
assert.equal((await review(finished)).status,'APPROVED');
assert.deepEqual(await fullOrder(finished),deliveredRow);
assert.equal((await bonus(finished)).amount,0.5);
assert.equal(await one('select count(*)::int v from base_ready_bonuses where transport_control_id=$1',[finished.id]),1);
assert.equal(await one('select count(*)::int v from arka_pending_payments where transport_order_id=$1',[finished.order_id]),1);
pass('manual post-delivery review grants a single bonus without updating a paid visit');

const equalArea=controlRows(data).map((row,i)=>({...row,m2:i===0?3.6:1.3}));
const changedRows=await deliveredInspection({rows:equalArea,note:'Changed pieces with the same total'});
const mismatchedVisit=await deliveredInspection(),missingPhoto=await deliveredInspection(),changedPrice=await deliveredInspection();
await db.query("update transport_orders set data=jsonb_set(data,'{visit_nr}','2') where id=$1",[mismatchedVisit.order_id]);
await db.query('delete from storage.objects where name=$1',[missingPhoto.photos[0].path]);
await db.query("update transport_orders set data=jsonb_set(data,'{pay,euro}','9') where id=$1",[changedPrice.order_id]);
for(const check of [changedRows,mismatchedVisit,missingPhoto,changedPrice]){
 const before=await fullOrder(check);
 await assert.rejects(review(check),check===missingPhoto?/PHOTOS_REQUIRED/:/ORDER_CHANGED/);
 assert.deepEqual(await fullOrder(check),before);
 assert.equal(await bonus(check),undefined);
 assert.equal(await one('select status v from transport_controls where id=$1',[check.id]),'PENDING');
}
const late=await order();
await db.query("update transport_orders set status='done' where id=$1",[late.id]);
await assert.rejects(prepare(late),/ORDER_NOT_AT_BASE/);
pass('completed visits reject new inspections, changed rows, different visits, missing photos and changed prices');
await db.exec("insert into orders(id)values(999);insert into base_ready_bonuses(order_id,worker_pin,m2,eligible,entered_at,ready_at,idempotency_key)values(999,'5555',20,true,now(),now(),'BASE_TEST')");assert.equal(await one('select amount v from base_ready_bonuses where order_id=999'),'2.00');pass('existing BASE bonus still awards 0.10 per m2');
await db.exec('reset role;set role anon');await assert.rejects(db.query('select * from transport_controls'),/permission denied/);await assert.rejects(db.query('select transport_control_review_v1($1,$2,$3,$4,$5)',[c.id,dispatch,c.attempt_id,'APPROVED','']),/permission denied/);await db.exec('reset role');pass('browser database roles cannot access controls or invoke approval RPCs');
await assert.rejects(controlAction({action:'LIST',expectedActorId:other},{actor:{id:other,role:'PUNTOR'},supabase:{}}),/FORBIDDEN/);await assert.rejects(controlAction({action:'LIST',expectedActorId:other},{actor:{id:bujar,role:'PUNTOR'},supabase:{}}),/SESSION_CHANGED/);
assert.equal(controlTotals(validateControlRows(more)).m2,10.7);pass('API author binding and shared arithmetic validated');
await db.close();console.log('Transport control database and payout checks passed.');
