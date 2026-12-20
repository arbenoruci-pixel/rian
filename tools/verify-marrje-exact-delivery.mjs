import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Synthetic repeat visits for one BASE client. No network or storage writes.
const visits = [1, 2, 3, 4].map(n => ({
  id: 4000 + n, code: 123, status: 'dorzim', pieces: n,
  delivered_at: new Date(2026, 11, n, 0, 15).toISOString(),
  updated_at: '2026-12-16T12:00:00Z', data: { status: 'pastrim' },
}));
const supabase = { from(table) {
  assert.equal(table, 'orders');
  let rows = [...visits].reverse();
  return {
    select(){ return this; }, order(){ return this; }, in(){ return this; },
    eq(k, v){ rows = rows.filter(r => String(r[k]) === String(v)); return this; },
    limit(n){ rows = rows.slice(0,n); return this; },
    maybeSingle(){ return Promise.resolve({ data: rows[0] }); },
    then(resolve){ resolve({ data: rows }); },
  };
} };
const home = vm.createContext({ supabase, URLSearchParams, AbortController, setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync('lib/homeSearch.js', 'utf8').replaceAll('export ', '')
  .replaceAll("await import('@/lib/supabaseClient')", '({supabase:globalThis.supabase})'), home);
const page = fs.readFileSync('app/marrje-sot/page.jsx', 'utf8');
const ui = vm.createContext({ supabase, getAllOrdersLocal: async () => visits, setTimeout, clearTimeout });
vm.runInContext(page.slice(page.indexOf('const DAY_QUERY_LIMIT'), page.indexOf('const shellStyle')), ui);
for (const visit of visits) {
  const result = await home.resolveHomeSearchTarget({ kind: 'BASE', ...visit }, { query:'123' });
  assert.ok(result.resolved);
  const url = new URL(result.href, 'https://example.invalid');
  assert.equal(url.pathname, '/marrje-sot');
  const target = ui.deliveryTarget(url.searchParams);
  assert.equal(target.id, String(visit.id));
  for (const online of [true,false]) {
    const { row } = await ui.fetchDelivery(target, online);
    assert.equal(row.id, String(visit.id));
    assert.equal(row.pieces, visit.pieces);
    assert.equal(ui.todayKey(new Date(row.eventTs)), '2026-12-0' + visit.pieces);
  }
}
const open = args => ui.fetchDelivery(ui.deliveryTarget(new URLSearchParams(args)), true);
assert.equal((await open('openId=4001')).row.id, '4001');
assert.equal((await open('openCode=00123')).row.id, '4004');
for (const bad of ['openId=4001&openCode=124', 'openId=5000&openCode=123', 'openCode=T123', 'openId=abc&openCode=123']) {
  assert.ok((await open(bad)).error);
}
const active = await home.resolveHomeSearchTarget({kind:'BASE', code:123, id:4001, status:'pastrim'}, {query:'123'});
assert.match(active.href, /openId=4004/);
assert.equal(ui.deliveryTarget(new URLSearchParams()), null);
const state = {};
Object.assign(ui, {target:{id:'4001'}, router:{ replace:path=>state.path=path },
  setRows:()=>{}, setLoading:()=>{}, setError:()=>{}, setSearch:q=>state.q=q, setDateKey:d=>state.date=d });
vm.runInContext(page.slice(page.indexOf('function browseDay('), page.indexOf('const load = useCallback')), ui);
ui.browseDay('2026-12-01');
assert.deepEqual(state, { date:'2026-12-01', path:'/marrje-sot', q:'' });
ui.browseDay('2026-12-02', '456');
assert.deepEqual(state, { date:'2026-12-02', path:'/marrje-sot', q:'456' });
console.log('PASS exact BASE delivery links, repeat visits, local dates, fallback, clear and change day');
