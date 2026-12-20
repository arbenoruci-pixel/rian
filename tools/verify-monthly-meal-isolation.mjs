import assert from 'node:assert/strict';
import fs from 'node:fs';
import {resolveMonthlyMealAllowance,dailyMealsAllowed} from '../lib/mealPolicy.js';
for (const path of ['app/arka/page.jsx','app/arka/puntor/[pin]/page.jsx']) {
  const source=fs.readFileSync(path,'utf8');
  assert.doesNotMatch(source,/fetchMealPolicy|createMealDistributionEntry|REGJISTRO USHQIM|PAGUAJ USHQIM PËR EKIPIN|listMealStaffOptions/);
  assert.match(source,/HandoffWizard/);
}
const user={id:'fixture',pay_meal_enabled:true,pay_meal_amount:3};
const policy={businessDate:'2026-12-10',settings:[{policyKey:'monthly',effectiveFrom:'2026-12-01',monthlyAmount:78}],policies:[{workerId:user.id,policyKey:'monthly'}]};
assert.equal(dailyMealsAllowed(policy),false);
assert.equal(resolveMonthlyMealAllowance(user,'2026-11',policy).amount,3);
assert.equal(resolveMonthlyMealAllowance(user,'2026-12',policy).amount,78);
assert.equal(resolveMonthlyMealAllowance(user,'2027-01',policy).amount,78);
assert.equal(resolveMonthlyMealAllowance({...user,id:'another'},'2026-12',policy).amount,0);

// In-memory test of the shipping client. No credentials or external requests.
const src=fs.readFileSync('lib/mealPolicyClient.js','utf8').replace("import { getActor } from '@/lib/actorSession';","const getActor=()=>({id:'fixture'});");
const client=await import('data:text/javascript;base64,'+Buffer.from(src).toString('base64'));
const realFetch=globalThis.fetch;
let n=0;
try{
  globalThis.fetch=async()=>{ n++; return n===1 ? Response.json({ok:false},{status:503}) : Response.json({ok:true,actorId:'fixture'}); };
  const [a,b]=await Promise.all([client.fetchMealPolicy(),client.fetchMealPolicy()]);
  assert.equal(a.actorId,'fixture'); assert.equal(b.actorId,'fixture'); assert.equal(n,2);
  globalThis.fetch=async()=>{ n++; return Response.json({ok:false},{status:503}); };
  await assert.rejects(client.acknowledgeMealPolicy('monthly'));
  assert.equal(n,3);
  globalThis.fetch=async()=>{ n++; return Response.json({ok:false},{status:403}); };
  await assert.rejects(client.fetchMealPolicy({force:true}));assert.equal(n,4);
}finally{globalThis.fetch=realFetch;}
console.log('PASS monthly meal isolation, preserved history, read recovery, no write replays');
