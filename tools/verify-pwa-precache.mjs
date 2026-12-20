// After vite build, run the emitted service worker with a fresh cache.
// All reads use build outputs. The worker never contacts a live service.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const dist = process.argv[2] || 'dist';
const scope = 'https://offline-test.invalid/';
const file = url => path.join(dist, new URL(url, scope).pathname);
const handlers = {}, stores = new Map();
const key = r => new URL(r.url || r, scope).href;
function lookup(store, request, {ignoreSearch = false} = {}) {
  const url = key(request);
  for (const [k, response] of store) {
    if (k === url || (ignoreSearch && k.split('?')[0] === url.split('?')[0])) return response.clone();
  }
}
const caches = {
  async open(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      match: async (r, options) => lookup(store, r, options),
      put: async (r, response) => store.set(key(r), response.clone()),
      keys: async () => Array.from(store.keys(), url => new Request(url)),
    };
  },
  async match(request, options = {}) {
    for (const [name, store] of stores) {
      if (options.cacheName && name !== options.cacheName) continue;
      const hit = lookup(store, request, options);
      if (hit) return hit;
    }
  },
};

let online = true;
const context = vm.createContext({
  FetchEvent: class FetchEvent {}, URL, URLSearchParams, Request, Response, Headers, AbortController, console, caches, clearTimeout,
  setTimeout: (callback, delay) => setTimeout(callback, Math.min(delay, 10)),
  registration: { scope }, location: new URL('vite-sw.js', scope),
  clients: { claim: async () => {}, matchAll: async () => [] }, skipWaiting: async () => {},
  addEventListener(name, fn) { (handlers[name] ??= []).push(fn); },
  importScripts(...urls) {
    for (const url of urls) vm.runInContext(fs.readFileSync(file(url), 'utf8'), context, { filename: url });
  },
  async fetch(request) {
    if (!online) throw new Error('offline');
    const source = file(key(request));
    return new Response(fs.readFileSync(source), {
      headers: { 'content-type': source.endsWith('.html') ? 'text/html' : 'application/octet-stream' },
    });
  },
});
context.self = context;
context.importScripts('vite-sw.js');
await new Promise(resolve => setImmediate(resolve));
assert.ok(handlers.install?.length, 'Workbox must register its precache');
const installing = [];
for (const install of handlers.install) install({ type: 'install', waitUntil: p => installing.push(p) });
await Promise.all(installing);
online = false;
for (const name of ['index.html', 'manifest.webmanifest', 'offline.html', 'manifest.json']) {
  const hits = [...stores.values()].flatMap(s => [...s.keys()]).filter(k => new URL(k).pathname === '/' + name);
  assert.equal(hits.length, 1, name + ' must have one installed revision');
}
for (const route of ['/pranimi', '/gati']) {
  const request = new Request(new URL(route, scope));
  Object.defineProperty(request, 'mode', { value: 'navigate' });
  let result;
  const pending = [];
  for (const handle of handlers.fetch) {
    handle({ request, waitUntil: p => pending.push(p), respondWith: p => { result = p; } });
    if (result) break; // respondWith stops propagation in the browser.
  }
  const response = await result;
  assert.equal(response.status, 200, route);
  assert.equal(await response.text(), fs.readFileSync(file('index.html'), 'utf8'), route);
  await Promise.all(pending);
}
console.log('PASS: service worker installed and served the application on first offline navigation.');
