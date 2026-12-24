// End-to-end tests of the /api functions against an in-memory stand-in for
// Supabase (no network, no real data touched).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret';
process.env.SUPABASE_URL = 'https://fake.supabase.test';
process.env.ADMIN_CODE = 'Boss';

// ---------- fake PostgREST ----------
const T = { chi_events: [], chi_sessions: [], chi_deals: [], chi_hidden_names: [], chi_added_names: [], chi_settings: [], chi_name_fixes: [], chi_log: [], chi_rubber_games: [] };
let clock = Date.parse('2026-10-12T10:00:00Z');
const now = () => new Date((clock += 1000)).toISOString();
const UNIQUE = { chi_events: ['play_date', 'name'], chi_sessions: ['client_token'], chi_deals: ['session_id', 'deal_no'], chi_hidden_names: ['name_key'], chi_added_names: ['name_key'], chi_settings: ['key'], chi_name_fixes: ['from_key'], chi_log: ['__never'], chi_rubber_games: ['client_token'] };

function parse(url) {
  const u = new URL(url);
  const table = u.pathname.split('/').pop();
  const filters = [];
  for (const [k, v] of u.searchParams) {
    if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
    filters.push([k, decodeURIComponent(v.replace(/^eq\./, ''))]);
  }
  return { table, filters, select: u.searchParams.get('select') || '' };
}
const match = (row, filters) => filters.every(([k, v]) => String(row[k]) === v);
const embed = (table, select, r) => (table === 'chi_sessions' && select.includes('chi_deals')
  ? { ...r, chi_deals: T.chi_deals.filter((d) => d.session_id === r.id) } : r);

globalThis.fetch = async (url, opts = {}) => {
  const { table, filters, select } = parse(url);
  const prefer = opts.headers?.Prefer || '';
  const body = opts.body ? JSON.parse(opts.body) : null;
  let out;
  if (!opts.method || opts.method === 'GET') {
    out = T[table].filter((r) => match(r, filters)).map((r) => embed(table, select, r));
  } else if (opts.method === 'POST') {
    const keys = UNIQUE[table];
    const dup = T[table].find((r) => keys.every((k) => body[k] != null && r[k] === body[k]));
    if (dup) out = prefer.includes('ignore-duplicates') ? [] : [dup];
    else {
      const row = { id: crypto.randomUUID(), created_at: now(), updated_at: now(), doubled: '', ...body };
      T[table].push(row);
      out = [embed(table, select, row)];
    }
  } else if (opts.method === 'DELETE') {
    out = T[table].filter((r) => match(r, filters));
    T[table] = T[table].filter((r) => !match(r, filters));
    if (table === 'chi_sessions') { const ids = new Set(out.map((r) => r.id)); T.chi_deals = T.chi_deals.filter((d) => !ids.has(d.session_id)); }
  } else if (opts.method === 'PATCH') {
    out = T[table].filter((r) => match(r, filters));
    out.forEach((r) => Object.assign(r, body, { updated_at: now() }));
    out = out.map((r) => embed(table, select, r));
  }
  return new Response(JSON.stringify(out), { status: 200 });
};

// ---------- tiny request/response doubles ----------
let cookie = '';
let device = 'phone-aaaa';
async function call(mod, method, body, query = '') {
  const req = { method, url: '/api/x' + query, headers: { cookie, 'x-device': device }, body };
  const res = {
    statusCode: 200, headers: {}, out: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(s) { this.out = s; },
  };
  await mod.default(req, res);
  if (res.headers['set-cookie']) cookie = res.headers['set-cookie'].split(';')[0];
  return { status: res.statusCode, body: JSON.parse(res.out) };
}

let login, sessions, deal, admin, logApi;
before(async () => {
  logApi = await import('../api/log.js');
  login = await import('../api/login.js');
  admin = await import('../api/admin.js');
  sessions = await import('../api/sessions.js');
  deal = await import('../api/deal.js');
});

const newTable = {
  location: 'Clubhouse, table 1', startBoard: 9, firstDealer: 'N',
  nsP1: 'Jon', nsP2: 'Mary', ewP1: 'Ann', ewP2: 'Bob', clientToken: crypto.randomUUID(),
};
let sid;

test('nothing works without the access code', async () => {
  assert.equal((await call(sessions, 'GET')).status, 401);
  assert.equal((await call(login, 'POST', { code: 'chess' })).status, 401);
  assert.equal((await call(login, 'GET')).body.ok, false);
});

test('correct code (any case) lets the phone in', async () => {
  assert.equal((await call(login, 'POST', { code: ' Golf ' })).status, 200);
  assert.equal((await call(login, 'GET')).body.ok, true);
});

test('a tampered cookie is rejected', async () => {
  const good = cookie;
  cookie = good.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  assert.equal((await call(sessions, 'GET')).status, 401);
  cookie = good;
});

test('start a session; a double tap does not create a second one', async () => {
  const a = await call(sessions, 'POST', newTable);
  assert.equal(a.status, 201);
  sid = a.body.session.id;
  const b = await call(sessions, 'POST', newTable);
  assert.equal(b.body.session.id, sid);
  assert.equal(T.chi_sessions.length, 1);
});

test('missing names are refused', async () => {
  const r = await call(sessions, 'POST', { ...newTable, ewP2: ' ', clientToken: crypto.randomUUID() });
  assert.equal(r.status, 400);
});

test('save four boards; scores are calculated on the server', async () => {
  const deals = [
    { dealNo: 1, level: 2, strain: 'H', declarer: 'N', tricks: 9, leadSuit: 'S', leadRank: 'K', nsScore: 99999 },
    { dealNo: 2, level: 2, strain: 'S', declarer: 'E', tricks: 8 },
    { dealNo: 3, level: 2, strain: 'C', declarer: 'S', tricks: 8 },
    { dealNo: 4, level: 3, strain: 'D', declarer: 'E', tricks: 10 },
  ];
  const got = [];
  for (const d of deals) {
    const r = await call(deal, 'PUT', { sessionId: sid, ...d });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    got.push(r.body.deal);
  }
  assert.deepEqual(got.map((d) => d.nsScore), [140, -110, 90, -130]);   // phone's 99999 ignored
  assert.deepEqual(got.map((d) => d.boardNum), [9, 10, 11, 12]);
});

test('a second phone saving the same board is told, not allowed to overwrite', async () => {
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 1, level: 4, strain: 'S', declarer: 'N', tricks: 10 });
  assert.equal(r.status, 409);
  assert.equal(r.body.current.level, 2);
});

test('a correction updates the same record (no duplicate)', async () => {
  const cur = T.chi_deals.find((d) => d.session_id === sid && d.deal_no === 1);
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 1, level: 3, strain: 'NT', declarer: 'N', tricks: 9, expectedUpdatedAt: cur.updated_at });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.nsScore, 600);   // deal 1: N/S vulnerable
  assert.equal(T.chi_deals.filter((d) => d.session_id === sid && d.deal_no === 1).length, 1);
});

test('a correction based on an out-of-date copy is refused', async () => {
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 1, level: 1, strain: 'C', declarer: 'N', tricks: 7, expectedUpdatedAt: '2000-01-01T00:00:00Z' });
  assert.equal(r.status, 409);
});

test('passed-out board stores no contract and scores 0', async () => {
  const cur = T.chi_deals.find((d) => d.session_id === sid && d.deal_no === 3);
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 3, passedOut: true, level: 5, expectedUpdatedAt: cur.updated_at });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.nsScore, 0);
  assert.equal(r.body.deal.level, null);
});

test('invalid entries are refused', async () => {
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 2, level: 9, strain: 'S', declarer: 'N', tricks: 9 });
  assert.equal(r.status, 400);
});

test('vulnerability is locked by default: choices sent by a phone are ignored', async () => {
  const cur = T.chi_deals.find((d) => d.session_id === sid && d.deal_no === 2);
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 2, level: 2, strain: 'S', declarer: 'E', tricks: 9, vulNs: true, vulEw: true, expectedUpdatedAt: cur.updated_at });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.vulNs, cur.vul_ns);           // kept what the board had
  assert.equal(r.body.deal.vulEw, cur.vul_ew);
  assert.equal((await call(sessions, 'GET')).body.settings.vulLocked, true);
  // organiser unlocks for the next test
  await call(login, 'POST', { code: 'Boss' });
  assert.equal((await call(admin, 'POST', { action: 'setVulLock', locked: false })).status, 200);
  assert.equal((await call(sessions, 'GET')).body.settings.vulLocked, false);
  await call(login, 'POST', { code: 'golf' });   // back to an ordinary player
});

test('vulnerability chosen on the scoring screen is used and stored', async () => {
  const cur = T.chi_deals.find((d) => d.session_id === sid && d.deal_no === 2);
  const r = await call(deal, 'PUT', { sessionId: sid, dealNo: 2, level: 2, strain: 'S', declarer: 'E', tricks: 9, vulNs: false, vulEw: true, expectedUpdatedAt: cur.updated_at });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.nsScore, -140);   // 2S+1 by E/W: vulnerability doesn't change an undoubled overtrick
  assert.equal(r.body.deal.vulEw, true);
  const cur2 = T.chi_deals.find((d) => d.session_id === sid && d.deal_no === 2);
  const r2 = await call(deal, 'PUT', { sessionId: sid, dealNo: 2, level: 2, strain: 'S', declarer: 'E', tricks: 7, vulNs: false, vulEw: true, expectedUpdatedAt: cur2.updated_at });
  assert.equal(r2.body.deal.nsScore, 100);   // one down vulnerable → N/S get 100
});

test('a second game can record the same board independently', async () => {
  const s2 = await call(sessions, 'POST', { ...newTable, location: 'Table 2', nsP1: 'Cath', nsP2: 'Dave', ewP1: 'Eve', ewP2: 'Fay', clientToken: crypto.randomUUID() });
  const r = await call(deal, 'PUT', { sessionId: s2.body.session.id, dealNo: 1, level: 4, strain: 'H', declarer: 'S', tricks: 10 });
  assert.equal(r.status, 200);
  assert.equal(r.body.deal.boardNum, 9);
  const day = await call(sessions, 'GET');
  const plays = day.body.sessions.flatMap((s) => s.deals).filter((d) => d.boardNum === 9);
  assert.equal(plays.length, 2);
});

test('board numbers can change after play (saved boards move); dealer cannot', async () => {
  // A part-played table (2 of 4 saved). A finished one is locked for players (tested below).
  const sid = (await call(sessions, 'POST', { ...newTable, nsP1: 'Jon', nsP2: 'Kim', ewP1: 'Ann', ewP2: 'Bob', startBoard: 33, clientToken: crypto.randomUUID() })).body.session.id;
  for (const k of [1, 2]) await call(deal, 'PUT', { sessionId: sid, dealNo: k, passedOut: true });
  const was = T.chi_sessions.find((x) => x.id === sid).start_board;
  const r = await call(sessions, 'PATCH', { id: sid, startBoard: 21 });
  assert.equal(r.status, 200);
  assert.equal(r.body.session.startBoard, 21);
  const nums = T.chi_deals.filter((d) => d.session_id === sid).map((d) => [d.deal_no, d.board_num]);
  assert.ok(nums.length > 0 && nums.every(([n, b]) => b === 20 + n));
  assert.ok(r.body.session.deals.every((d) => d.boardNum === 20 + d.dealNo));
  await call(sessions, 'PATCH', { id: sid, startBoard: was });   // put it back for later tests
  const d = await call(sessions, 'PATCH', { id: sid, firstDealer: 'W' });
  assert.equal(d.status, 409);
  // Results are saved here, so changing a player must be confirmed first.
  const ask = await call(sessions, 'PATCH', { id: sid, nsP2: 'Margaret' });
  assert.equal(ask.status, 409);
  assert.equal(ask.body.confirmPairChange, true);
  assert.ok(ask.body.changes.some((c) => c.endsWith('→ Margaret')));
  const ok = await call(sessions, 'PATCH', { id: sid, nsP2: 'Margaret', confirmPairChange: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.session.nsP2, 'Margaret');
  assert.equal(ok.body.session.location, 'Jon & Margaret v Ann & Bob');
});

test('11 Nov: a finished table is locked for players; a rename may not copy another table', async () => {
  const mk = (n, extra = {}) => call(sessions, 'POST', { ...newTable, nsP1: `A${n}`, nsP2: `B${n}`, ewP1: `C${n}`, ewP2: `D${n}`, startBoard: 9, clientToken: crypto.randomUUID(), ...extra });
  const t1 = (await mk(1)).body.session;
  for (const k of [1, 2, 3, 4]) assert.equal((await call(deal, 'PUT', { sessionId: t1.id, dealNo: k, passedOut: true })).status, 200);
  // Player tries to reuse the finished table for the next round: refused.
  const reuse = await call(sessions, 'PATCH', { id: t1.id, ewP1: 'X1', ewP2: 'Y1', startBoard: 13, fromStartBoard: 9, confirmPairChange: true });
  assert.equal(reuse.status, 409);
  assert.equal(reuse.body.locked, true);
  const nums = await call(sessions, 'PATCH', { id: t1.id, startBoard: 13, fromStartBoard: 9 });
  assert.equal(nums.status, 409);
  assert.equal(T.chi_sessions.find((x) => x.id === t1.id).ew_p1, 'C1');
  // A table with nothing saved can't be renamed into a copy of another table.
  const t2 = (await mk(2)).body.session;
  const copy = await call(sessions, 'PATCH', { id: t2.id, nsP1: 'B1', nsP2: 'A1', ewP1: 'D1', ewP2: 'C1' });
  assert.equal(copy.status, 409);
  assert.equal(copy.body.duplicateOf, t1.id);
  // Different boards is fine.
  const fine = await call(sessions, 'PATCH', { id: t2.id, nsP1: 'B1', nsP2: 'A1', ewP1: 'D1', ewP2: 'C1', startBoard: 13, fromStartBoard: 9 });
  assert.equal(fine.status, 200);
});

test('players cannot use organiser actions', async () => {
  const r = await call(admin, 'POST', { action: 'clearSession', eventId: crypto.randomUUID() });
  assert.equal(r.status, 403);
});

test('organiser code logs in as organiser (any case)', async () => {
  const r = await call(login, 'POST', { code: ' boss ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.admin, true);
  assert.equal((await call(login, 'GET')).body.admin, true);
});

test('organiser can still correct the players on a finished table', async () => {
  const t = T.chi_sessions.find((x) => x.ns_p1 === 'A1');
  const r = await call(sessions, 'PATCH', { id: t.id, ewP1: 'C1x', confirmPairChange: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.session.ewP1, 'C1x');
});

test('organiser can delete one game, and its boards go with it', async () => {
  const before = T.chi_sessions.length;
  const r = await call(admin, 'POST', { action: 'deleteGame', id: sid });
  assert.equal(r.status, 200);
  assert.equal(T.chi_sessions.length, before - 1);
  assert.equal(T.chi_deals.filter((d) => d.session_id === sid).length, 0);
});

test('organiser can start a new session: tables start empty, old session kept', async () => {
  const before = await call(sessions, 'GET');
  const oldId = before.body.event.id;
  assert.ok(before.body.sessions.length >= 1);
  const r = await call(admin, 'POST', { action: 'newSession' });
  assert.equal(r.status, 201);
  const now = await call(sessions, 'GET');
  assert.equal(now.body.event.id, r.body.event.id);       // phones follow the newest session
  assert.equal(now.body.sessions.length, 0);              // all tables start empty
  assert.ok(now.body.names.includes('Cath') && now.body.names.includes('Fay')); // earlier names still suggested
  assert.equal(now.body.events.length, 2);                // both sessions offered in the list
  const old = await call(sessions, 'GET', null, `?event=${oldId}`);
  assert.equal(old.body.event.id, oldId);                 // earlier session can still be chosen
  assert.ok(old.body.sessions.length >= 1);
  // a table can be set up in the chosen (older) session
  const t = await call(sessions, 'POST', { ...newTable, eventId: oldId, clientToken: crypto.randomUUID() });
  assert.equal(t.status, 201);
  assert.equal((await call(sessions, 'GET', null, `?event=${oldId}`)).body.sessions.length, old.body.sessions.length + 1);
  // with no session chosen, a new table goes into the newest session
  await call(sessions, 'POST', { ...newTable, clientToken: crypto.randomUUID() });
  assert.equal((await call(sessions, 'GET')).body.sessions.length, 1);
});

test('organiser can clear every table in a session', async () => {
  const day = await call(sessions, 'GET');
  const r = await call(admin, 'POST', { action: 'clearSession', eventId: day.body.event.id });
  assert.equal(r.status, 200);
  assert.equal((await call(sessions, 'GET')).body.sessions.length, 0);
  assert.equal(T.chi_events.length, 2);                   // the sessions themselves remain
});

test('players cannot start or clear sessions', async () => {
  const code = cookie; cookie = '';
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'newSession' })).status, 403);
  cookie = code;
});

test('leaving organiser mode logs the phone out', async () => {
  await call(login, 'DELETE');
  assert.equal((await call(login, 'GET')).body.ok, false);
});

test('name suggestions: most recent first, one per name ignoring capitals', async () => {
  const { allNames } = await import('../api/sessions.js');
  assert.deepEqual(allNames([
    { ns_p1: 'Ann', ns_p2: 'bob', ew_p1: 'Cath', ew_p2: '' },
    { ns_p1: 'ann', ns_p2: 'Bob', ew_p1: ' Dave ', ew_p2: null },
  ]), ['Ann', 'bob', 'Cath', 'Dave']);
});

test('removed names: hidden from suggestions until used again in a new game', async () => {
  const { nameLists } = await import('../api/sessions.js');
  const rows = [
    { ns_p1: 'Ann', ns_p2: 'Bobb', ew_p1: 'Cath', ew_p2: 'Dave', created_at: '2026-10-19T10:00:00Z' },
  ];
  const hidden = [{ name_key: 'bobb', name: 'Bobb', hidden_at: '2026-10-20T00:00:00Z' }];
  assert.deepEqual(nameLists(rows, hidden), { shown: ['Ann', 'Cath', 'Dave'], hidden: ['Bobb'] });
  const later = [{ ns_p1: 'Bobb', ns_p2: 'X', ew_p1: 'Y', ew_p2: 'Z', created_at: '2026-10-21T10:00:00Z' }, ...rows];
  assert.ok(nameLists(later, hidden).shown.includes('Bobb'));
  assert.deepEqual(nameLists(later, hidden).hidden, []);
});

test('organiser can remove a name from suggestions and put it back', async () => {
  await call(login, 'POST', { code: 'Boss' });
  assert.ok((await call(sessions, 'GET')).body.names.includes('Cath'));
  assert.equal((await call(admin, 'POST', { action: 'hideName', name: 'cath' })).status, 200);
  let g = (await call(sessions, 'GET')).body;
  assert.ok(!g.names.includes('Cath'));
  assert.deepEqual(g.hiddenNames, ['cath']);
  await call(admin, 'POST', { action: 'unhideName', name: 'Cath' });
  g = (await call(sessions, 'GET')).body;
  assert.ok(g.names.includes('Cath'));
  assert.deepEqual(g.hiddenNames, []);
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'hideName', name: 'Cath' })).status, 403);
  assert.equal((await call(sessions, 'GET')).body.hiddenNames, undefined);
});

test('organiser can add a name; removing it hides it; putting back keeps it', async () => {
  await call(login, 'POST', { code: 'Boss' });
  const r = await call(admin, 'POST', { action: 'addName', name: '  Zoe   Brown ' });
  assert.equal(r.status, 200);
  let g = (await call(sessions, 'GET')).body;
  assert.equal(g.names[0], 'Zoe Brown');                   // newest first
  await call(admin, 'POST', { action: 'hideName', name: 'Zoe Brown' });
  g = (await call(sessions, 'GET')).body;
  assert.ok(!g.names.includes('Zoe Brown') && g.hiddenNames.includes('Zoe Brown'));
  await call(admin, 'POST', { action: 'unhideName', name: 'Zoe Brown' });
  g = (await call(sessions, 'GET')).body;
  assert.ok(g.names.includes('Zoe Brown') && !g.hiddenNames.includes('Zoe Brown'));
  assert.equal((await call(admin, 'POST', { action: 'addName', name: '   ' })).status, 400);
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'addName', name: 'Sneaky' })).status, 403);
});

test('organiser can lock vulnerability again', async () => {
  await call(login, 'POST', { code: 'Boss' });
  await call(admin, 'POST', { action: 'setVulLock', locked: true });
  assert.equal((await call(sessions, 'GET')).body.settings.vulLocked, true);
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'setVulLock', locked: false })).status, 403);
});

test('fix a misspelt name: every table changes, scores merge, phones are told', async () => {
  await call(login, 'POST', { code: 'Boss' });
  const ev = (await call(sessions, 'GET')).body.event.id;
  const a = await call(sessions, 'POST', { ...newTable, eventId: ev, nsP1: 'Margret', nsP2: 'Tom', ewP1: 'Una', ewP2: 'Vic', clientToken: crypto.randomUUID() });
  const b = await call(sessions, 'POST', { ...newTable, eventId: ev, nsP1: 'Margaret', nsP2: 'Tom', ewP1: 'Wes', ewP2: 'Xan', clientToken: crypto.randomUUID() });
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  const dry = await call(admin, 'POST', { action: 'renameName', from: 'margret', to: 'Margaret', dryRun: true });
  assert.equal(dry.body.tables, 1);
  assert.equal(T.chi_sessions.find((r) => r.id === a.body.session.id).ns_p1, 'Margret');   // dry run changes nothing
  const r = await call(admin, 'POST', { action: 'renameName', from: 'Margret', to: 'Margaret' });
  assert.equal(r.status, 200); assert.equal(r.body.tables, 1);
  const row = T.chi_sessions.find((x) => x.id === a.body.session.id);
  assert.equal(row.ns_p1, 'Margaret');
  assert.equal(row.location, 'Margaret & Tom v Una & Vic');
  const g = (await call(sessions, 'GET')).body;
  assert.ok(!g.names.includes('Margret') && g.names.includes('Margaret'));
  assert.deepEqual(g.nameFixes, [{ from: 'margret', to: 'Margaret' }]);
  // can't merge two people who sat at the same table
  const c = await call(admin, 'POST', { action: 'renameName', from: 'Tom', to: 'Margaret' });
  assert.equal(c.status, 409);
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'renameName', from: 'Tom', to: 'Tim' })).status, 403);
});

test('empty sessions leave the history; the newest is kept', async () => {
  const pause = () => new Promise((r) => setTimeout(r, 5));   // sessions are named by the time they start
  await call(login, 'POST', { code: 'Boss' });
  await pause();
  const old = (await call(admin, 'POST', { action: 'newSession' })).body.event.id;
  const t = await call(sessions, 'POST', { ...newTable, eventId: old, clientToken: crypto.randomUUID() });
  await pause();
  const cur = (await call(admin, 'POST', { action: 'newSession' })).body.event.id;
  assert.ok(T.chi_events.some((e) => e.id === old));        // still has a table
  const d = await call(admin, 'POST', { action: 'deleteGame', id: t.body.session.id });
  assert.equal(d.body.sessionRemoved, true);
  assert.ok(!T.chi_events.some((e) => e.id === old));       // emptied older session removed
  assert.ok(T.chi_events.some((e) => e.id === cur));        // newest (empty) kept
  const c = await call(admin, 'POST', { action: 'clearSession', eventId: cur });
  assert.equal(c.body.sessionRemoved, false);
  assert.ok(T.chi_events.some((e) => e.id === cur));
  await pause();
  const next = (await call(admin, 'POST', { action: 'newSession' })).body.event.id;
  assert.ok(!T.chi_events.some((e) => e.id === cur));       // unused one goes when a new one starts
  assert.ok(T.chi_events.some((e) => e.id === next));
  assert.ok(T.chi_events.every((e) => e.id === next || T.chi_sessions.some((s) => s.event_id === e.id)));
  await call(login, 'POST', { code: 'golf' });
});

// ---------- Rubber bridge switch (28 Oct 2026) ----------
test('scoring switch: Chicago by default; only the organiser can change it', async () => {
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(sessions, 'GET')).body.settings.scoringMode, 'chicago');
  assert.equal((await call(admin, 'POST', { action: 'setScoringMode', mode: 'rubber' })).status, 403);
  // Every table so far is Chicago, and creating one under Chicago writes no scoring field.
  assert.ok((await call(sessions, 'GET')).body.sessions.every((s) => s.scoring === 'chicago'));
  assert.ok(T.chi_sessions.every((r) => r.scoring === undefined));
});

test('rubber: new tables only; vulnerability and scores come from games won', async () => {
  await call(login, 'POST', { code: 'Boss' });
  const before = (await call(sessions, 'GET')).body;
  const chicagoIds = before.sessions.map((s) => s.id);
  assert.equal((await call(admin, 'POST', { action: 'setScoringMode', mode: 'rubber' })).status, 200);
  const after = (await call(sessions, 'GET')).body;
  assert.equal(after.settings.scoringMode, 'rubber');
  assert.ok(after.sessions.filter((s) => chicagoIds.includes(s.id)).every((s) => s.scoring === 'chicago'));   // old tables unchanged

  const t = await call(sessions, 'POST', { ...newTable, eventId: after.event.id, nsP1: 'Rob', nsP2: 'Sue', ewP1: 'Tim', ewP2: 'Val', clientToken: crypto.randomUUID() });
  const rid = t.body.session.id;
  // Organiser switch retired (Dec 2026): older 4-board rubber tables are still scored as before.
  assert.equal(t.body.session.scoring, 'chicago');
  T.chi_sessions.find((x) => x.id === rid).scoring = 'rubber';
  // Board 1: 2♠ by N, 9 tricks → 60 below + 30 above = 90, no part-score bonus. Phone's vul ignored.
  let r = await call(deal, 'PUT', { sessionId: rid, dealNo: 1, level: 2, strain: 'S', declarer: 'N', tricks: 9, vulNs: true, vulEw: true });
  assert.equal(r.body.deal.nsScore, 90);
  assert.equal(r.body.deal.vulNs, false);
  // Board 2: 2♥ by S made → 60 below, 120 total = game to N/S
  r = await call(deal, 'PUT', { sessionId: rid, dealNo: 2, level: 2, strain: 'H', declarer: 'S', tricks: 8 });
  assert.equal(r.body.deal.nsScore, 60);
  // Board 3: N/S now vulnerable. 3NT by N made → rubber 2–0: 100 + 700
  r = await call(deal, 'PUT', { sessionId: rid, dealNo: 3, level: 3, strain: 'NT', declarer: 'N', tricks: 9 });
  assert.equal(r.body.deal.vulNs, true);
  assert.equal(r.body.deal.nsScore, 800);
  // Correct board 1 to 1♠ made exactly (30 below): board 2 no longer makes game,
  // so board 3 is played non-vulnerable and makes the first game, not the rubber.
  const cur = T.chi_deals.find((d) => d.session_id === rid && d.deal_no === 1);
  r = await call(deal, 'PUT', { sessionId: rid, dealNo: 1, level: 1, strain: 'S', declarer: 'N', tricks: 7, expectedUpdatedAt: cur.updated_at });
  assert.equal(r.body.deal.nsScore, 30);
  const b3 = T.chi_deals.find((d) => d.session_id === rid && d.deal_no === 3);
  assert.equal(b3.ns_score, 100);
  assert.equal(b3.vul_ns, false);

  // Switching back: tables already set up keep their own scoring.
  assert.equal((await call(admin, 'POST', { action: 'setScoringMode', mode: 'chicago' })).status, 200);
  const back = (await call(sessions, 'GET')).body;
  assert.equal(back.settings.scoringMode, 'chicago');
  assert.equal(back.sessions.find((s) => s.id === rid).scoring, 'rubber');
  assert.equal(T.chi_settings.some((x) => x.key === 'scoring_mode'), false);
  const c = await call(sessions, 'POST', { ...newTable, eventId: back.event.id, nsP1: 'Wyn', nsP2: 'Xia', ewP1: 'Yan', ewP2: 'Zed', clientToken: crypto.randomUUID() });
  assert.equal(c.body.session.scoring, 'chicago');
  await call(login, 'POST', { code: 'golf' });
});

// ---------- 4 Nov 2026: names, duplicate tables, board numbers, activity log ----------
test('names typed with different capitals use the spelling already in use', async () => {
  await call(login, 'POST', { code: 'golf' });
  const ev = (await call(sessions, 'GET')).body.event.id;
  const a = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 101, nsP1: 'Rob V', nsP2: 'Lucinda', ewP1: 'Kay', ewP2: 'Sue', clientToken: crypto.randomUUID() });
  assert.equal(a.status, 201);
  const b = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 201, nsP1: 'ROB  v', nsP2: 'lucinda', ewP1: 'Kay', ewP2: 'Sue', clientToken: crypto.randomUUID() });
  assert.equal(b.status, 201);
  assert.equal(b.body.session.nsP1, 'Rob V');
  assert.equal(b.body.session.nsP2, 'Lucinda');
  const log = T.chi_log.find((x) => x.session_id === b.body.session.id && x.kind === 'table_set_up');
  assert.ok(log.detail.typed.includes('ROB v'));
});

test('the same player twice at one table is refused', async () => {
  const ev = (await call(sessions, 'GET')).body.event.id;
  const r = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 301, nsP1: 'Rob V', nsP2: 'rob v', ewP1: 'Kay', ewP2: 'Sue', clientToken: crypto.randomUUID() });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /entered twice/);
});

test('a second copy of the same table is refused, pointing at the first', async () => {
  const ev = (await call(sessions, 'GET')).body.event.id;
  const first = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 401, nsP1: 'Ann', nsP2: 'Ben', ewP1: 'Cal', ewP2: 'Dee', clientToken: crypto.randomUUID() });
  // the other pair sets it up from their side, names in another order
  const again = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 401, nsP1: 'Dee', nsP2: 'cal', ewP1: 'Ben', ewP2: 'Ann', clientToken: crypto.randomUUID() });
  assert.equal(again.status, 409);
  assert.equal(again.body.existingId, first.body.session.id);
  assert.ok(!('logDetail' in again.body));
  assert.ok(T.chi_log.some((x) => x.kind === 'refused' && x.detail.status === 409 && x.detail.existingId === first.body.session.id));
  // a different set of boards is a different table
  const later = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 405, nsP1: 'Ann', nsP2: 'Ben', ewP1: 'Cal', ewP2: 'Dee', clientToken: crypto.randomUUID() });
  assert.equal(later.status, 201);
  // and the phone can choose to set up a separate table anyway
  const anyway = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 401, nsP1: 'Ann', nsP2: 'Ben', ewP1: 'Cal', ewP2: 'Dee', allowDuplicate: true, clientToken: crypto.randomUUID() });
  assert.equal(anyway.status, 201);
  assert.ok(T.chi_log.some((x) => x.session_id === anyway.body.session.id && x.detail.setUpAnyway === true));
});

test('a form opened before another phone renumbered the table cannot undo it', async () => {
  const ev = (await call(sessions, 'GET')).body.event.id;
  const t = (await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 501, nsP1: 'Eve', nsP2: 'Fay', ewP1: 'Gus', ewP2: 'Hal', clientToken: crypto.randomUUID() })).body.session;
  // phone B renumbers 501 → 509
  assert.equal((await call(sessions, 'PATCH', { id: t.id, startBoard: 509, fromStartBoard: 501 })).status, 200);
  // phone A saves names from a form that still showed 501: names change, boards stay 509
  const a = await call(sessions, 'PATCH', { id: t.id, ...newTable, nsP1: 'Eve', nsP2: 'Fay', ewP1: 'Gus', ewP2: 'Hally', startBoard: 501, fromStartBoard: 501 });
  assert.equal(a.status, 200);
  assert.equal(a.body.session.startBoard, 509);
  assert.equal(a.body.session.ewP2, 'Hally');
  // phone A tries to renumber from its stale 501: refused, told the current numbers
  const c = await call(sessions, 'PATCH', { id: t.id, startBoard: 513, fromStartBoard: 501 });
  assert.equal(c.status, 409);
  assert.equal(c.body.session.startBoard, 509);
  assert.ok(T.chi_log.some((x) => x.kind === 'board_numbers_changed' && x.session_id === t.id && x.detail.start_board === '501 → 509'));
});

test('activity log: server events, phone events, organiser-only reading', async () => {
  const before = T.chi_log.length;
  const r = await call(logApi, 'POST', { events: [{ kind: 'screen', detail: { to: '#/play' } }, { kind: 'phone_error', detail: { message: 'x' } }] });
  assert.equal(r.status, 200);
  assert.equal(T.chi_log.length, before + 2);
  assert.equal(T.chi_log.at(-1).source, 'phone');
  assert.equal((await call(logApi, 'GET')).status, 403);
  await call(login, 'POST', { code: 'Boss' });
  const g = await call(logApi, 'GET');
  assert.equal(g.status, 200);
  assert.ok(g.body.entries.length > 5);
  assert.ok(T.chi_log.some((x) => x.kind === 'board_saved'));
  assert.ok(T.chi_log.some((x) => x.kind === 'login_failed'));
  assert.ok(!JSON.stringify(T.chi_log).includes('chess'));   // a wrong code typed is never stored
  await call(login, 'POST', { code: 'golf' });
});

test('board numbers go in sets of four (1–4, 5–8 …)', async () => {
  const ev = (await call(sessions, 'GET')).body.event.id;
  const t = await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 7, nsP1: 'Ivy', nsP2: 'Jo', ewP1: 'Ken', ewP2: 'Lu', clientToken: crypto.randomUUID() });
  assert.equal(t.body.session.startBoard, 5);
  const c = await call(sessions, 'PATCH', { id: t.body.session.id, startBoard: 14, fromStartBoard: 5 });
  assert.equal(c.body.session.startBoard, 13);
  // an odd table already there keeps its numbers when only names change
  const id = t.body.session.id;
  T.chi_sessions.find((r) => r.id === id).start_board = 2;
  const n = await call(sessions, 'PATCH', { id, ...newTable, nsP1: 'Ivy', nsP2: 'Jo', ewP1: 'Ken', ewP2: 'Lucy', startBoard: 2, fromStartBoard: 2 });
  assert.equal(n.body.session.startBoard, 2);
});

test('each board remembers which phone saved it', async () => {
  const ev = (await call(sessions, 'GET')).body.event.id;
  const t = (await call(sessions, 'POST', { ...newTable, eventId: ev, startBoard: 601, nsP1: 'Mo', nsP2: 'Nell', ewP1: 'Oz', ewP2: 'Pip', clientToken: crypto.randomUUID() })).body.session;
  device = 'phone-aaaa';
  const a = await call(deal, 'PUT', { sessionId: t.id, dealNo: 2, level: 3, strain: 'H', declarer: 'E', tricks: 9 });
  assert.equal(a.body.deal.savedBy, 'phone-aaaa');
  device = 'phone-bbbb';
  const b = await call(deal, 'PUT', { sessionId: t.id, dealNo: 2, level: 4, strain: 'H', declarer: 'E', tricks: 10, expectedUpdatedAt: a.body.deal.updatedAt });
  assert.equal(b.body.deal.savedBy, 'phone-bbbb');
  // phone A's correction from its old copy is refused (it must see the new result first)
  device = 'phone-aaaa';
  const c = await call(deal, 'PUT', { sessionId: t.id, dealNo: 2, level: 3, strain: 'H', declarer: 'W', tricks: 9, expectedUpdatedAt: a.body.deal.updatedAt });
  assert.equal(c.status, 409);
  assert.equal(c.body.current.level, 4);
});

test('rubber games: shared name list, organiser fix spelling and delete', async () => {
  const rubber = await import('../api/rubber.js');
  cookie = '';
  await call(login, 'POST', { code: 'Boss' });
  const ev = (await call(admin, 'POST', { action: 'newSession' })).body.event.id;
  const made = await call(rubber, 'POST', { eventId: ev, players: { N: 'Rubb One', E: 'Rubb Two', S: 'Rubb Three', W: 'Rubb Four' }, clientToken: crypto.randomUUID() });
  assert.equal(made.status, 201);
  const id = made.body.game.id;
  await call(rubber, 'PATCH', { id, version: 1, action: 'add', hand: { level: 3, strain: 'NT', doubled: '', declarer: 'N', tricks: 9 } });
  // Names typed only in rubber are suggested, and their spelling is reused.
  assert.ok((await call(sessions, 'GET', undefined, `?event=${ev}`)).body.names.includes('Rubb Two'));
  const again = await call(rubber, 'POST', { eventId: ev, players: { N: 'rubb one', E: 'P2', S: 'P3', W: 'P4' } });
  assert.equal(again.body.game.players.N, 'Rubb One');

  const clash = await call(admin, 'POST', { action: 'renameName', from: 'Rubb One', to: 'Rubb Two', dryRun: true });
  assert.equal(clash.status, 409);
  assert.equal((await call(admin, 'POST', { action: 'renameName', from: 'Rubb Two', to: 'Rubb Too', dryRun: true })).body.games, 1);
  assert.equal((await call(admin, 'POST', { action: 'renameName', from: 'Rubb Two', to: 'Rubb Too' })).status, 200);
  const g = (await call(rubber, 'GET', undefined, `?id=${id}`)).body.game;
  assert.equal(g.players.E, 'Rubb Too');
  assert.equal(g.hands[0].seats.E, 'Rubb Too');

  // Only the organiser can delete; a copy goes in the log.
  cookie = '';
  await call(login, 'POST', { code: 'golf' });
  assert.equal((await call(admin, 'POST', { action: 'deleteRubber', id })).status, 403);
  cookie = '';
  await call(login, 'POST', { code: 'Boss' });
  assert.equal((await call(admin, 'POST', { action: 'deleteRubber', id })).status, 200);
  assert.equal((await call(rubber, 'GET', undefined, `?id=${id}`)).status, 404);
  const logged = T.chi_log.find((x) => x.kind === 'organiser_deleteRubber');
  assert.equal(logged.detail.deletedRubber.hands.length, 1);
  assert.equal(logged.session_id, null);
  assert.equal((await call(admin, 'POST', { action: 'clearSession', eventId: ev })).body.deletedRubber, 1);
});
