import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions, Response as MFResponse } from 'miniflare';
import { build } from 'esbuild';
import { parseLiturgyPath } from '../src/liturgy.js';

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date());
const day = { date: today, season: 'Advent', 'sunday-cycle':'B', 'weekday-cycle':'Season', 'loth-volume':'I', 'rosary-series':'Joyful' };
const week = { ...day, 'rosary-week': {Sunday:'Joyful',Monday:'Joyful',Tuesday:'Sorrowful',Wednesday:'Glorious',Thursday:'Luminous',Friday:'Sorrowful',Saturday:'Joyful'} };
delete week['rosary-series'];
const rosary = {date:today, season:'Advent', 'rosary-days': {Glorious:['Wednesday'],Joyful:['Sunday','Monday','Saturday'],Luminous:['Thursday'],Sorrowful:['Tuesday','Friday']}};

test('calendar validation and alias', () => {
  assert.deepEqual(parseLiturgyPath('/api/v1/liturgy/rosary-week',today),{kind:'rosary-days',date:today});
  for(const date of ['2026-02-29','2026-04-31','2026-13-01','oops','2026-1-01']) assert.ok(parseLiturgyPath('/api/v1/liturgy/day/'+date,today).error);
  assert.equal(parseLiturgyPath('/api/v1/liturgy/day/2028-02-29',today).date,'2028-02-29');
});

test('Worker routes use real D1, authentication, caching and outage fallback', async () => {
  const output = await build({entryPoints:['src/index.js'],bundle:true,format:'esm',write:false});
  const pending = new Map();
  const mock = {
    get: () => ({intercept: ({path}) => ({reply: (status, payload) => pending.set(path, {status,payload})})}),
    assertNoPendingInterceptors: () => assert.equal(pending.size,0)
  };
  const outboundService = async request => {
    const url = new URL(request.url);
    assert.equal(url.origin,'https://liturgy.day');
    const reply = pending.get(url.pathname);
    assert.ok(reply, `Unexpected upstream fetch: ${url.pathname}`);
    pending.delete(url.pathname);
    return new MFResponse(JSON.stringify(reply.payload),{status:reply.status,headers:{'Content-Type':'application/json'}});
  };
  const mf = new Miniflare(convertV4MiniflareOptions({modules:true,script:output.outputFiles[0].text,compatibilityDate:'2026-09-16',compatibilityFlags:['nodejs_compat'],bindings:{API_KEYS:'test-secret'},d1Databases:['READINGS_DB'],outboundService}));
  try {
    const db = await mf.getD1Database('READINGS_DB');
    await db.exec('CREATE TABLE content_items (key TEXT PRIMARY KEY, content_json TEXT, updated_at INTEGER, refresh_token TEXT, refresh_until INTEGER NOT NULL DEFAULT 0); CREATE TABLE rate_limits (identifier TEXT PRIMARY KEY, requests INTEGER NOT NULL, expires_at INTEGER NOT NULL);');
    const request = (path,key=true,method='GET') => mf.dispatchFetch('https://example.com'+path+(key?'?api_key=test-secret':''),{method});
    assert.equal((await request('/api/v1/liturgy/day',false)).status,401);
    assert.equal((await request('/api/v1/liturgy/day/2026-02-30')).status,400);
    assert.equal((await request('/api/v1/liturgy/day',true,'POST')).status,405);
    for(const [kind,payload] of [['day',day],['week',week],['rosary-days',rosary]]) {
      mock.get('https://liturgy.day').intercept({path:`/api/${kind}/${today}`}).reply(200,payload);
      const response = await request(`/api/v1/liturgy/${kind}`);
      assert.equal(response.status,200); assert.deepEqual(await response.json(),payload);
      const again = await request(`/api/v1/liturgy/${kind}/${today}`);
      assert.deepEqual(await again.json(),payload); assert.equal(again.headers.get('X-Content-Stale'),'false');
    }
    assert.deepEqual(await (await request('/api/v1/liturgy/rosary-week')).json(),rosary);
    const head = await request('/api/v1/liturgy/day',true,'HEAD');assert.equal(head.status,200);assert.equal(await head.text(),'');
    await db.prepare('UPDATE content_items SET updated_at = ? WHERE key = ?').bind(Date.now()-86400000,`liturgy:day:${today}`).run();
    mock.get('https://liturgy.day').intercept({path:`/api/day/${today}`}).reply(500,{error:'unavailable'});
    const stale = await request('/api/v1/liturgy/day'); assert.deepEqual(await stale.json(),day); assert.equal(stale.headers.get('X-Content-Stale'),'true');
    const missing = '2027-01-01';
    mock.get('https://liturgy.day').intercept({path:`/api/day/${missing}`}).reply(400,{error:'Date is too far in the future'});
    const invalid = await request('/api/v1/liturgy/day/'+missing);assert.equal(invalid.status,400);assert.deepEqual(await invalid.json(),{error:'Date is too far in the future'});
    mock.get('https://liturgy.day').intercept({path:'/api/day/2027-01-02'}).reply(200,{error:'bad schema'});
    assert.equal((await request('/api/v1/liturgy/day/2027-01-02')).status,503);
    const keys = await request('/api/v1/content');assert.equal(keys.status,200);assert.ok((await keys.json()).keys.includes('mass_reading_details'));
    mock.assertNoPendingInterceptors();
  } finally { await mf.dispose(); }
});

test('daily refresh attempts all three resources even when one fails', async () => {
  const { refreshLiturgy } = await import('../src/liturgy.js');
  const keys = [];
  await assert.rejects(refreshLiturgy({}, async (_db,key) => {
    keys.push(key);
    if (key.includes(':week:')) throw new Error('outage');
    return {stale:false};
  }, today));
  assert.deepEqual(keys.sort(),['day','week','rosary-days'].map(kind=>`liturgy:${kind}:${today}`).sort());
});
