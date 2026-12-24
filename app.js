// =============================================================
//  Chicago bridge scoring — phone app (no build step)
//  Words used on screen:
//    game  = four boards played by two pairs (one Chicago)
//    board = one deal
//  Screens: login · play (game + quick board entry) · other results · day summary
//  All saving goes through /api: the server checks the access code and
//  calculates the official score. Scores shown while entering are a preview
//  from the same scoring engine.
// =============================================================
import {
  scoreDeal, sessionTotals, daySummary, matchpoints, vulnerabilityFor, vulForDeal, vulnerabilityText, dealerFor, boardNumberFor, usesBoardVul,
  contractText, outcomeText, strainSymbol, setStartFor, seatName, sideOf, sideName, pairKey, pairLabel,
  LEAD_RANKS, SUITS,
} from './lib/chicago.js';
import { scoreRubberTable, rubberTotals } from './lib/rubber.js';
import { rubberScreens } from './rubber-ui.js';

// ---------- rubber bridge tables (organiser switch, 28 Oct 2026) ----------
// A table's scoring is fixed when it is set up. Chicago tables never use anything here.
const isRubber = (s) => s?.scoring === 'rubber';
// Score a rubber table; `draft` (a deal) stands in for that board — used for the live preview.
const rubberTable = (s, draft = null) => scoreRubberTable(
  draft ? s.deals.filter((d) => d.dealNo !== draft.dealNo).concat(draft) : s.deals, s.firstDealer);
// The scored version of one saved deal at table s, whichever way the table is scored.
const scoredAt = (s, d) => (isRubber(s) ? rubberTable(s).deals[d.dealNo] : scoreDeal(d, s.firstDealer));
// Day-summary totals: only passed when some table is rubber, so Chicago-only days are unchanged.
const dayTotalsFn = (sessions) => (sessions.some(isRubber)
  ? (s) => (isRubber(s) ? rubberTotals(rubberTable(s)) : sessionTotals(s.deals.map((d) => scoreDeal(d, s.firstDealer))))
  : null);
// Which kind of bridge this phone last chose: decides which results and tabs it shows.
const rubberPhone = () => store.get('mode') === 'rubber';

const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const red = (s) => s === 'H' || s === 'D';
const suitHtml = (s) => `<span class="suit ${red(s) ? 'red' : ''}">${strainSymbol(s)}</span>`;
const contractHtml = (d) => d.passedOut ? 'Passed out'
  : `${d.level}${d.strain === 'NT' ? 'NT' : suitHtml(d.strain)}${d.doubled ? ' ' + d.doubled : ''}`;
const leadHtml = (d) => ((d.leadSuit ? suitHtml(d.leadSuit) : '') + esc(d.leadRank || '')) || '—';
const short = (side) => (side === 'NS' ? 'N/S' : 'E/W');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

// ---------- local storage (survives refresh / closing the browser) ----------
const store = {
  get(k, d = null) { try { const v = localStorage.getItem('chi:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('chi:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('chi:' + k); } catch { /* ignore */ } },
};

// ---------- activity log: what this phone did (read by the organiser) ----------
// A random id for this phone, kept even by "Start again", so its events can be followed.
function deviceId() {
  let id = store.get('device');
  if (!id) { id = (crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9-]/g, ''); store.set('device', id); }
  return id;
}
function logHeaders() {
  const names = store.get('prefs', {}).names;
  return { 'X-Device': deviceId(), ...(names?.[0] ? { 'X-Who': encodeURIComponent(names.filter(Boolean).join(' & ')) } : {}) };
}
const logQueue = [];
let logTimer = null;
function logEvent(kind, detail = {}) {
  try {
    logQueue.push({ kind, detail, at: new Date().toISOString(), eventId: state.data?.event?.id || null,
      sessionId: detail.sessionId || store.get('my')?.sessionId || null });
    if (logQueue.length > 60) logQueue.splice(0, logQueue.length - 60);
    clearTimeout(logTimer);
    logTimer = setTimeout(flushLog, 3000);
  } catch { /* never let logging get in the way */ }
}
async function flushLog(keepalive = false) {
  clearTimeout(logTimer);
  while (logQueue.length) {
    const batch = logQueue.splice(0, 20);
    try { await api('log', { method: 'POST', body: { events: batch }, keepalive }); }
    catch (e) { if (e.status === 0) { logQueue.unshift(...batch); logTimer = setTimeout(flushLog, 30000); } return; }
  }
}
document.addEventListener('visibilitychange', () => { if (document.hidden && logQueue.length) flushLog(true); });
window.addEventListener('error', (e) => logEvent('phone_error', { message: String(e.message).slice(0, 300), where: `${e.filename || ''}:${e.lineno || ''}`, screen: location.hash }));
window.addEventListener('unhandledrejection', (e) => logEvent('phone_error', { message: String(e.reason?.message || e.reason).slice(0, 300), screen: location.hash }));

// ---------- state ----------
const state = { data: null, entry: null, admin: false };
const curEventId = () => state.data?.event?.id;
const mine = () => {
  const m = store.get('my');
  return m && state.data && m.eventId === curEventId() ? m : null;
};
const sessionById = (id) => state.data?.sessions.find((s) => s.id === id);
const gameTitle = (s) => `${esc(pairLabel(s.nsP1, s.nsP2))} <span class="v">v</span> ${esc(pairLabel(s.ewP1, s.ewP2))}`;

// ---------- server calls ----------
// Shown (in its own night-sky style) whenever the database is unavailable.
const DB_SLEEP_MSG = "Hi. I am the Flinders Bridge database. Unfortunately I am asleep right now - I'll be back later - but if you need me sooner, contact my friend Jon (jonjp@mac.com).";
const DB_SLEEP_EMAIL = 'jonjp@mac.com';
class ApiError extends Error { constructor(status, msg, body) { super(msg); this.status = status; this.body = body; } }
async function api(path, opts = {}) {
  let r;
  try {
    r = await fetch('/api/' + path, {
      method: opts.method || 'GET',
      headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...logHeaders() },
      keepalive: !!opts.keepalive,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    if (path !== 'log') logEvent('no_connection', { call: `${opts.method || 'GET'} ${path}` });
    throw new ApiError(0, 'No connection. Check your signal and try again.');
  }
  let body = {};
  try { body = await r.json(); } catch { /* not JSON */ }
  if (r.status === 401 && path !== 'login') { go('#/login'); throw new ApiError(401, body.error || 'Please enter the access code.'); }
  if (body.dbDown) throw new ApiError(r.status, DB_SLEEP_MSG, body);
  if (!r.ok) throw new ApiError(r.status, body.error || 'Something went wrong. Please try again.', body);
  return body;
}

// Loads the chosen playing session (or the newest one). If the organiser has
// started a newer session since this phone chose an older one, follow the newest.
async function loadDay() {
  const pick = store.get('event');
  let d = await api('sessions' + (pick?.id ? `?event=${pick.id}` : ''));
  if (pick) {
    const latest = d.events.find((e) => e.id === d.latestId);
    const stale = d.event.id !== pick.id || (latest && latest.id !== pick.id && Date.parse(latest.startedAt) > pick.pickedAt);
    if (stale) { store.del('event'); if (d.event.id !== d.latestId) d = await api('sessions'); }
  }
  state.data = d;
  applyNameFixes(d.nameFixes);
  return d;
}
function applyNameFixes(fixes) {
  if (!fixes?.length) return;
  const map = new Map(fixes.map((f) => [f.from, f.to]));
  const prefs = store.get('prefs', {});
  if (!prefs.names?.length) return;
  const fixed = prefs.names.map((n) => map.get(String(n || '').trim().replace(/\s+/g, ' ').toLowerCase()) || n);
  if (fixed.some((n, i) => n !== prefs.names[i])) store.set('prefs', { ...prefs, names: fixed });
}

// ---------- toast ----------
let toastTimer;
function toast(msg, kind = 'ok') {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  if (msg === DB_SLEEP_MSG) kind = 'sleep';
  t.className = `toast show ${kind}`;
  t.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), kind === 'sleep' ? 10000 : kind === 'error' ? 5000 : 2600);
}

const rubber = rubberScreens({ loadDay: () => loadDay(), nameList: () => knownNames(), nameSuggest: (...a) => nameSuggest(...a), closeKnownName: (...a) => closeKnownName(...a), logEvent: (...a) => logEvent(...a), $app, esc, shell: (...a) => shell(...a), errorBlock: (m) => errorBlock(m), api, go: (h) => go(h), toast, store, uuid, sheet: (...a) => sheet(...a), closeSheet: () => closeSheet(), get state() { return state; },
  sessionPicker: () => sessionPicker(), wireSessionPicker: () => wireSessionPicker(), logoutButton: () => logoutButton(), wireLogout: () => wireLogout() });

// ---------- routing ----------
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else render(); };
window.addEventListener('hashchange', (e) => {
  logEvent('screen', { to: location.hash, from: (e.oldURL || '').split('#')[1] ? '#' + e.oldURL.split('#')[1] : '' });
  render();
});

function route() {
  const parts = (location.hash || '#/play').slice(2).split('/');
  return { name: parts[0] || 'play', a: parts[1] ? decodeURIComponent(parts[1]) : null, b: parts[2] ? decodeURIComponent(parts[2]) : null };
}

// Drop-downs (<details id="…">) stay open when the screen is redrawn — the
// 20-second refresh used to close them (11 Nov).
const openDetails = new Set();
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (d.tagName === 'DETAILS' && d.id) { if (d.open) openDetails.add(d.id); else openDetails.delete(d.id); }
}, true);
function restoreOpenDetails() {
  for (const id of openDetails) { const d = document.getElementById(id); if (d && !d.open) d.open = true; }
}

async function render() {
  const r = route();
  if (r.name === 'login') return renderLogin();
  if (!state.data) {
    const opening = document.body.classList.contains('splash') || !$app.innerHTML.trim();
    if (opening) { setSplash(true); $app.innerHTML = splashHtml('<p class="splash-wait">Loading…</p>'); }
    else $app.innerHTML = shell('play', '<p class="muted center pad">Loading…</p>');
    try { await loadDay(); } catch (e) { setSplash(false); if (e.status !== 401) $app.innerHTML = shell('play', errorBlock(e.message)); return; }
  }
  setSplash(false);
  const screens = { home: renderHome, play: renderPlay, new: renderNew, edit: renderNew, s: renderGame, deal: renderEntry, others: renderOthers, board: renderBoard, day: renderDay, pair: renderPair,
    rnew: rubber.renderNew, rubber: rubber.renderGame, rreview: rubber.renderReview };
  await (screens[r.name] || renderPlay)(r);
  restoreOpenDetails();
  window.scrollTo(0, 0);
  if (state.scrollToNext && r.name === 's') {
    state.scrollToNext = false;
    const target = document.querySelector('.board.next') || document.querySelector('.totals');
    if (target) {
      // Put the next board in the middle of the visible area (above the bottom tab bar).
      // If it is too tall to fit, show its top edge just below the top of the screen.
      const rect = target.getBoundingClientRect();
      const tabs = document.querySelector('nav.tabs')?.getBoundingClientRect().height || 0;
      const visible = window.innerHeight - tabs;
      const gap = Math.max(12, (visible - rect.height) / 2);
      const want = rect.top + window.scrollY - gap;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (want > max) { const m = document.querySelector('main.screen'); if (m) m.style.paddingBottom = `calc(${getComputedStyle(m).paddingBottom} + ${Math.ceil(want - max)}px)`; }
      window.scrollTo(0, Math.max(0, want));
    }
  }
}

function shell(tab, inner) {
  const t = (id, label, icon) => `<a href="#/${id}" class="tab ${tab === id ? 'on' : ''}" ${tab === id ? 'aria-current="page"' : ''}><span class="ti" aria-hidden="true">${icon}</span>${label}</a>`;
  return `<main class="screen">${inner}</main>
  <nav class="tabs" aria-label="Main">
    ${t('play', 'Play', '♠')}${t(rubberPhone() ? 'rreview' : 'others', rubberPhone() ? 'Past games' : 'Other results', '♦').replace('class="tab ', tab === 'others' ? 'class="tab on ' : 'class="tab ')}${rubberPhone() && !state.admin ? '' : t('day', 'Day summary', '♣')}
  </nav>`;
}
const errorBlock = (msg) => msg === DB_SLEEP_MSG ? sleepBlock() : `<div class="card error"><p>${esc(msg)}</p><button class="btn" onclick="location.reload()">Try again</button></div>`;
const sleepBlock = () => {
  const [before, after] = esc(DB_SLEEP_MSG).split(DB_SLEEP_EMAIL);
  return `<div class="card sleep" role="alert">
    <div class="sleep-moon" aria-hidden="true">🌙<span>z</span><span>z</span><span>z</span></div>
    <p>${before}<a href="mailto:${DB_SLEEP_EMAIL}">${DB_SLEEP_EMAIL}</a>${after}</p>
    <button class="btn" onclick="location.reload()">Try again</button>
  </div>`;
};

// ---------- shared score display: only the pair that scores gets points ----------
function scorePair(nsScore) {
  const ns = Math.max(nsScore, 0), ew = Math.max(-nsScore, 0);
  return `<span class="sc ns ${ns ? 'won' : 'nil'}"><span class="tag ns">N/S</span> ${ns}</span>`
       + `<span class="sc ew ${ew ? 'won' : 'nil'}"><span class="tag ew">E/W</span> ${ew}</span>`;
}
const VUL_CHOICES = [['ns', 'N/S'], ['ew', 'E/W'], ['both', 'Both'], ['none', 'Neither']];
// Organiser can lock vulnerability for everyone (locked unless unlocked).
const vulLocked = () => state.data?.settings?.vulLocked !== false;
const vulKey = (v) => (v.ns && v.ew ? 'both' : v.ns ? 'ns' : v.ew ? 'ew' : 'none');
const vulFromKey = (k) => ({ ns: k === 'ns' || k === 'both', ew: k === 'ew' || k === 'both' });
function vulChoiceButtons(current, attr = 'vulset') {
  return `<div class="seg four vulseg" role="radiogroup" aria-label="Who is vulnerable">${VUL_CHOICES.map(([k, l]) =>
    `<button type="button" role="radio" data-${attr}="${k}" aria-checked="${current === k}" class="${current === k ? 'on' : ''} ${k === 'none' ? 'nv' : 'isvul'}">${l}</button>`).join('')}</div>`;
}
// Short form for the entry screen line: "N/S vul", "E/W vul", "Both vul", "Neither vul".
function vulShort(v) {
  return v.ns && v.ew ? 'Both vul' : v.ns ? 'N/S vul' : v.ew ? 'E/W vul' : 'Neither vul';
}
function vulBadge(v) {
  return `<span class="vb ${v.ns ? 'on' : ''}">N/S ${v.ns ? 'Vul' : 'Not vul'}</span><span class="vb ${v.ew ? 'on' : ''}">E/W ${v.ew ? 'Vul' : 'Not vul'}</span>`;
}

// =============================================================
//  Login
// =============================================================
// Opening screen (login, and the moment the app starts): dark green like an app's splash screen.
const splashHtml = (below = '') => `<main class="screen login">
    <div class="brand"><div class="logo" aria-hidden="true">♠♥<br>♦♣</div><h1>Flinders Bridge</h1><p class="muted">Four-deal scoring for social bridge</p></div>${below}</main>`;
const setSplash = (on) => document.body.classList.toggle('splash', on);
function renderLogin() {
  setSplash(true);
  $app.innerHTML = `<main class="screen login">
    <div class="brand"><div class="logo" aria-hidden="true">♠♥<br>♦♣</div><h1>Flinders Bridge</h1><p class="muted">Four-deal scoring for social bridge</p></div>
    <form class="card" id="loginForm">
      <label for="code" class="lbl">Access code</label>
      <input id="code" class="input big" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" required>
      <p id="loginErr" class="err" role="alert"></p>
      <button class="btn go big" type="submit">Enter</button>
    </form></main>`;
  const f = document.getElementById('loginForm');
  f.code.focus();
  f.onsubmit = async (ev) => {
    ev.preventDefault();
    const btn = f.querySelector('button'); btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const out = await api('login', { method: 'POST', body: { code: f.code.value } });
      state.admin = !!out.admin;
      state.data = null;
      if (out.admin) toast('Organiser mode: see Day summary');
      go('#/home');
    } catch (e) {
      document.getElementById('loginErr').textContent = e.message;
      btn.disabled = false; btn.textContent = 'Enter';
      f.code.select();
    }
  };
}

// =============================================================
//  Play — home
// =============================================================
// Opening the app (or logging in): straight to this phone's table if it has one.
function renderHome() {
  const m = mine();
  if (m && sessionById(m.sessionId)) return go(`#/s/${m.sessionId}`);
  return go('#/play');
}

// The Play tab: always this start screen, from anywhere — a known place to get back to.
function renderPlay() {
  const m = mine();
  const myTable = m && sessionById(m.sessionId);
  const games = state.data.sessions;
  const list = games.length
    ? games.slice().reverse().map((s) => {
        const n = s.deals.length;
        return `<button class="row-btn" data-join="${s.id}">
          <span class="rb-names"><span><span class="tag ns">N/S</span> ${esc(pairLabel(s.nsP1, s.nsP2))}</span><span><span class="tag ew">E/W</span> ${esc(pairLabel(s.ewP1, s.ewP2))}</span></span>
          <span class="pill ${n === 4 ? 'done' : ''}">${n === 4 ? 'Finished' : `${n} of 4`}</span></button>`;
      }).join('')
    : '';
  const joinCard = games.length
    ? `<section class="card"><h2>…or join a table already started</h2><p class="muted small">If the other pair has already set up your table, tap it here.</p><div class="stack">${list}</div></section>`
    : '<section class="card"><p class="muted">No tables yet in this session.</p></section>';
  const back = myTable ? `<section class="card your-table"><h2>Your table</h2>
      <p><span class="tag ns">N/S</span> ${esc(pairLabel(myTable.nsP1, myTable.nsP2))}<br><span class="tag ew">E/W</span> ${esc(pairLabel(myTable.ewP1, myTable.ewP2))}</p>
      <p class="muted small">Boards ${myTable.startBoard}–${myTable.startBoard + 3} · ${myTable.deals.length} of 4 entered</p>
      <a class="btn go big block" href="#/s/${myTable.id}">Back to your table ›</a></section>` : '';
  $app.innerHTML = shell('play', `
    <header class="top"><h1>Play</h1>${sessionPicker(false)}</header>
    ${back}
    <section class="card stack"><h2>Start a game</h2>
      <button type="button" class="btn primary big block mode-btn" data-mode="duplicate"><strong>Duplicate bridge ›</strong><span>Play 4 boards, swap boards with other tables, compare scores.</span></button>
      <button type="button" class="btn block mode-btn mode-alt" data-mode="rubber"><strong>Rubber bridge instead ›</strong><span>Now and then: shuffle every hand, same four people, scored just between you.</span></button>
      ${store.get('rgame') && rubberPhone() ? `<a class="btn go big block mode-back" href="#/rubber/${store.get('rgame')}">Back to your rubber game ›</a>` : ''}</section>
    ${joinCard}
    ${restartButton()}
    ${logoutButton()}`);
  wireSessionPicker(); wireLogout();
  $app.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => {
    store.set('mode', b.dataset.mode);
    go(b.dataset.mode === 'rubber' ? '#/rnew' : '#/new');
  }));
  $app.querySelectorAll('[data-join]').forEach((b) => (b.onclick = () => chooseSide(b.dataset.join)));
}

function chooseSide(sessionId) {
  store.set('mode', 'duplicate');
  const s = sessionById(sessionId);
  const join = (side) => {
    logEvent('joined_table', { sessionId, side });
    store.set('my', { eventId: curEventId(), sessionId, side });
    // Remember this pair's names so later tables recognise them too.
    const names = side === 'NS' ? [s.nsP1, s.nsP2] : [s.ewP1, s.ewP2];
    if (names[0] && names[1]) store.set('prefs', { ...store.get('prefs', {}), names });
  };
  // If this phone's remembered pair matches exactly one pair at this table, skip the question.
  const mineNames = store.get('prefs', {}).names;
  if (mineNames?.length === 2 && mineNames[0] && mineNames[1]) {
    const k = pairKey(mineNames[0], mineNames[1]);
    const ns = k === pairKey(s.nsP1, s.nsP2), ew = k === pairKey(s.ewP1, s.ewP2);
    if (ns !== ew) {
      const side = ns ? 'NS' : 'EW';
      join(side);
      toast(`Joined as ${side === 'NS' ? 'North/South' : 'East/West'}`);
      go(`#/s/${sessionId}`);
      return;
    }
  }
  sheet(`<h2>Which pair are you?</h2>
    <div class="stack">
      <button class="btn big ns" data-side="NS">North/South<br><span>${esc(pairLabel(s.nsP1, s.nsP2))}</span></button>
      <button class="btn big ew" data-side="EW">East/West<br><span>${esc(pairLabel(s.ewP1, s.ewP2))}</span></button>
    </div>`, (root) => root.querySelectorAll('[data-side]').forEach((b) => (b.onclick = () => {
      join(b.dataset.side);
      closeSheet(); go(`#/s/${sessionId}`);
    })));
}

// =============================================================
//  Start / edit a game
// =============================================================
function renderNew(r) {
  const editing = r.name === 'edit' ? sessionById(r.a) : null;
  // A finished table is locked for players (the server refuses too): changing its
  // names is how two finished tables got reused for the next round on 11 Nov.
  if (editing && editing.deals.length >= 4 && !state.admin) {
    $app.innerHTML = shell('play', `
      <header class="top"><a href="#/s/${editing.id}" class="back">‹ Back</a><h1>Change names</h1></header>
      <div class="card stack"><h2>This table is finished</h2>
        <p>All four boards are saved, so the players and board numbers here can’t be changed.</p>
        <p><strong>Starting the next round?</strong> Tap below and set up a new table.</p>
        <p class="muted small">If a name or board number here is wrong, ask the organiser to fix it.</p>
        <a class="btn go big block" href="#/s/${editing.id}">Back to the table ›</a></div>`);
    return;
  }
  const prefs = store.get('prefs', {});
  const lastRaw = store.get('lastSession');
  // Continue numbering only if that table is still here today; after the
  // organiser clears the day, a log-out, or on a new day, start again at 1.
  const last = lastRaw && lastRaw.eventId === curEventId() && sessionById(lastRaw.sessionId) ? lastRaw : null;
  const mySide = editing ? (mine()?.side || 'NS') : (lastRaw?.side || 'NS');
  const nameList = knownNames();
  const played = editing && editing.deals.length > 0;
  // Tables from 25 Nov (and new ones): dealer comes from the board number, so no choice.
  const dealerByBoard = !editing || usesBoardVul(editing.createdAt);
  const v = editing
    ? { startBoard: editing.startBoard, firstDealer: editing.firstDealer,
        us1: mySide === 'NS' ? editing.nsP1 : editing.ewP1, us2: mySide === 'NS' ? editing.nsP2 : editing.ewP2,
        them1: mySide === 'NS' ? editing.ewP1 : editing.nsP1, them2: mySide === 'NS' ? editing.ewP2 : editing.nsP2 }
    : { startBoard: last ? setStartFor(last.startBoard + 4) : 1, firstDealer: 'N',
        us1: prefs.names?.[0] || '', us2: prefs.names?.[1] || '', them1: '', them2: '' };

  $app.innerHTML = shell('play', `
    <header class="top"><a href="${editing ? `#/s/${editing.id}` : '#/play'}" class="back">‹ Back</a><h1>${editing ? 'Change names' : 'Set up a new round'}</h1></header>
    <form id="newForm" class="stack" autocomplete="off">
      <section class="card stack">
        <span class="lbl">Your pair is sitting</span>
        <div class="seg two-way" role="radiogroup" aria-label="Your direction">
          <button type="button" role="radio" data-side="NS" class="ns ${mySide === 'NS' ? 'on' : ''}" aria-checked="${mySide === 'NS'}">North/South</button>
          <button type="button" role="radio" data-side="EW" class="ew ${mySide === 'EW' ? 'on' : ''}" aria-checked="${mySide === 'EW'}">East/West</button>
        </div>
        <div class="ac"><input name="us1" class="input" placeholder="Player 1" value="${esc(v.us1)}" required maxlength="40" autocomplete="off" autocapitalize="words" aria-label="Your pair, player 1"></div>
        <div class="ac"><input name="us2" class="input" placeholder="Player 2" value="${esc(v.us2)}" required maxlength="40" autocomplete="off" autocapitalize="words" aria-label="Your pair, player 2"></div>
        <label class="lbl" id="themLbl">Opponents</label>
        <div class="ac"><input name="them1" class="input" placeholder="Player 1" value="${esc(v.them1)}" required maxlength="40" autocomplete="off" autocapitalize="words" aria-labelledby="themLbl"></div>
        <div class="ac"><input name="them2" class="input" placeholder="Player 2" value="${esc(v.them2)}" required maxlength="40" autocomplete="off" autocapitalize="words" aria-labelledby="themLbl"></div>
        <p class="err small" id="nameErr" role="alert"></p>
      </section>
      <section class="card stack">
        <label class="lbl" for="sb">First board number</label>
        <div class="stepper"><button type="button" class="step" data-step="-1" aria-label="Lower">−</button>
          <input id="sb" name="startBoard" class="input center" inputmode="numeric" pattern="[0-9]*" min="1" max="999" maxlength="3" value="${v.startBoard}">
          <button type="button" class="step" data-step="1" aria-label="Higher">+</button></div>
        <p class="muted" id="boardsLine"></p>
        ${dealerByBoard ? '' : `<span class="lbl">Who deals first?</span>
        <div class="seg four" role="radiogroup" aria-label="First dealer">${['N', 'E', 'S', 'W'].map((d) => `<button type="button" role="radio" data-dealer="${d}" aria-checked="${v.firstDealer === d}" class="${v.firstDealer === d ? 'on' : ''}" ${played ? 'disabled' : ''}>${seatName(d)}</button>`).join('')}</div>
        ${played ? '<p class="muted small">Who deals first is fixed once a result has been saved. Board numbers can still be changed; saved results move with them.</p>' : ''}`}
      </section>
      <p id="formErr" class="err" role="alert"></p>
      <button class="btn ${editing ? 'primary' : 'go'} big block" type="submit">${editing ? 'Save names' : 'Start playing'}</button>
    </form>`);

  const f = document.getElementById('newForm');
  let dealer = v.firstDealer, side = mySide;
  const token = uuid();
  let allowDuplicate = false;
  const sbInput = f.startBoard;
  // A board number typed in the middle of a set (e.g. 7) means that set (5–8).
  // A table that already has odd numbers (e.g. 2–5) keeps them unless they're changed.
  const keepAsIs = (n) => editing && n === editing.startBoard;
  const firstOf = (n) => (keepAsIs(n) ? n : setStartFor(n));
  const update = () => {
    const raw = parseInt(sbInput.value, 10), n = raw > 0 ? firstOf(raw) : 0;
    document.getElementById('boardsLine').textContent = n > 0 ? `Boards ${n}, ${n + 1}, ${n + 2} and ${n + 3}` : '';
    document.getElementById('themLbl').textContent = `Opponents (${sideName(side === 'NS' ? 'EW' : 'NS')})`;
  };
  update();
  // Board numbers start at 1: digits only, no 0, no leading zeros.
  sbInput.oninput = () => {
    const digits = sbInput.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 3);
    if (sbInput.value !== digits) sbInput.value = digits || (sbInput.value.replace(/\D/g, '') ? '1' : '');
    update();
  };
  sbInput.onblur = () => { const n = parseInt(sbInput.value, 10); sbInput.value = n >= 1 ? firstOf(n) : '1'; update(); };
  // − / + move a whole set of four.
  f.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => { sbInput.value = Math.max(1, setStartFor(parseInt(sbInput.value, 10) || 1) + 4 * Number(b.dataset.step)); update(); }));
  f.querySelectorAll('[data-dealer]').forEach((b) => (b.onclick = () => { dealer = b.dataset.dealer; radio(f, '[data-dealer]', b); }));
  f.querySelectorAll('[data-side]').forEach((b) => (b.onclick = () => { side = b.dataset.side; radio(f, '[data-side]', b); update(); }));
  nameSuggest(f, ['us1', 'us2', 'them1', 'them2'], nameList);
  // The same person can't sit in two seats: say so as soon as a name is repeated (any capitals).
  const nameBoxes = ['us1', 'us2', 'them1', 'them2'].map((n) => f.elements[n]);
  const nkey = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const repeatedName = () => {
    const keys = nameBoxes.map((i) => nkey(i.value));
    const k = keys.find((x, i) => x && keys.indexOf(x) !== i);
    return k ? nameBoxes[keys.indexOf(k)].value.trim() : null;
  };
  const checkNames = () => {
    const rep = repeatedName();
    const keys = nameBoxes.map((i) => nkey(i.value));
    nameBoxes.forEach((i, n) => i.classList.toggle('dupe', !!keys[n] && keys.filter((x) => x === keys[n]).length > 1));
    document.getElementById('nameErr').textContent = rep ? `${rep} is entered twice. Each player needs a different name.` : '';
    return !rep;
  };
  nameBoxes.forEach((i) => i.addEventListener('input', checkNames));
  nameBoxes.forEach((i) => i.addEventListener('change', checkNames));

  let confirmPairChange = false;
  const newNameOk = new Set();   // new names the player said are really new people
  f.onsubmit = async (ev) => {
    ev.preventDefault();
    if (!checkNames()) {
      logEvent('name_entered_twice', { name: repeatedName() });
      document.getElementById('nameErr').scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    // A brand-new name that is a letter or two away from a known one ("Marion"
    // when "Marian" has played before) is usually a misspelling: ask first.
    for (const box of nameBoxes) {
      const typed = box.value.trim().replace(/\s+/g, ' ');
      const close = closeKnownName(typed, nameList);
      if (!close || newNameOk.has(typed.toLowerCase())) continue;
      logEvent('similar_name_asked', { typed, known: close });
      sheet(`<h2>Did you mean ${esc(close)}?</h2>
        <p><strong>${esc(typed)}</strong> hasn’t played before, but <strong>${esc(close)}</strong> has.</p>
        <button class="btn go big block" id="useKnown">Use ${esc(close)}</button>
        <button class="btn big block" id="keepNew">No — ${esc(typed)} is a different person</button>`, (root) => {
        root.querySelector('#useKnown').onclick = () => {
          closeSheet(); logEvent('similar_name_used_known', { typed, known: close });
          box.value = close; checkNames(); f.requestSubmit();
        };
        root.querySelector('#keepNew').onclick = () => {
          closeSheet(); logEvent('similar_name_kept_new', { typed, known: close });
          newNameOk.add(typed.toLowerCase()); f.requestSubmit();
        };
      });
      return;
    }
    const fd = Object.fromEntries(new FormData(f));
    const body = {
      startBoard: firstOf(Math.max(1, parseInt(sbInput.value, 10) || 1)), firstDealer: dealer,
      nsP1: side === 'NS' ? fd.us1 : fd.them1, nsP2: side === 'NS' ? fd.us2 : fd.them2,
      ewP1: side === 'EW' ? fd.us1 : fd.them1, ewP2: side === 'EW' ? fd.us2 : fd.them2,
    };
    const btn = f.querySelector('[type=submit]'); btn.disabled = true;
    try {
      const out = editing
        ? await api('sessions', { method: 'PATCH', body: { id: editing.id, ...body, fromStartBoard: editing.startBoard, ...(confirmPairChange ? { confirmPairChange: true } : {}) } })
        : await api('sessions', { method: 'POST', body: { ...body, eventId: curEventId(), clientToken: token, ...(allowDuplicate ? { allowDuplicate: true } : {}) } });
      // The server may have used the spelling already in use (e.g. "Rob V" for "ROB V").
      const os = out.session;
      store.set('prefs', { names: side === 'NS' ? [os.nsP1, os.nsP2] : [os.ewP1, os.ewP2] });
      store.set('my', { eventId: curEventId(), sessionId: out.session.id, side });
      store.set('lastSession', { startBoard: out.session.startBoard, side, sessionId: out.session.id, eventId: curEventId() });
      upsertSession(out.session);
      toast(editing ? 'Names saved' : 'Table started');
      // New table: straight to the first board to enter. Changing names: back to the table.
      const first = editing ? null : [1, 2, 3, 4].find((k) => !(out.session.deals || []).some((d) => d.dealNo === k));
      go(first ? `#/deal/${out.session.id}/${first}` : `#/s/${out.session.id}`);
    } catch (e) {
      btn.disabled = false;
      if (e.status === 409 && e.body?.existingId) {
        // The other pair already set this table up: join it rather than make a second copy.
        sheet(`<h2>This table is already set up</h2><p>${esc(e.message)}</p>
          <p class="muted small">If the other pair set it up, join it. If this really is a different game, set up a separate table.</p>
          <button class="btn go big block" id="joinIt">Join that table</button>
          <button class="btn big block" id="newAnyway">Set up a separate table</button>`, (root) => {
          root.querySelector('#newAnyway').onclick = () => { closeSheet(); allowDuplicate = true; f.requestSubmit(); };
          root.querySelector('#joinIt').onclick = async () => {
            closeSheet();
            try { await loadDay(); } catch { /* use what we have */ }
            // Their own names were just typed, so their side is known (any capitals).
            store.set('prefs', { ...store.get('prefs', {}), names: [fd.us1, fd.us2] });
            logEvent('joined_instead_of_duplicate', { sessionId: e.body.existingId });
            if (sessionById(e.body.existingId)) chooseSide(e.body.existingId); else go('#/play');
          };
        });
        return;
      }
      if (e.status === 409 && e.body?.confirmPairChange) {
        // Results are already saved here: changing the players moves them to the new names.
        logEvent('asked_before_changing_players', { sessionId: editing?.id, changes: e.body.changes });
        sheet(`<h2>Change the players at this table?</h2><p>${esc(e.message)}</p>
          <ul class="changes">${(e.body.changes || []).map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
          <p class="note"><strong>Starting the next round?</strong> Don’t change the names here. Go back to the table and tap <strong>Play the next 4 boards</strong> (or <strong>Leave this table</strong>), then set up the new table.</p>
          <button class="btn go big block" id="keepNames">Keep the names, go back to the table</button>
          <button class="btn big block" id="changeAnyway">Yes, these names were wrong — change them</button>`, (root) => {
          root.querySelector('#keepNames').onclick = () => {
            closeSheet(); logEvent('kept_players', { sessionId: editing?.id }); go(`#/s/${editing.id}`);
          };
          root.querySelector('#changeAnyway').onclick = () => {
            closeSheet(); logEvent('confirmed_player_change', { sessionId: editing?.id }); confirmPairChange = true; f.requestSubmit();
          };
        });
        return;
      }
      if (e.status === 409 && e.body?.session) upsertSession(e.body.session);
      document.getElementById('formErr').textContent = e.message;
    }
  };
}

// If `typed` is not a known name but is within one letter (two for names of
// 6+ letters) of exactly one-or-more known names, return the closest one.
// Ignores capitals and spaces. Used to ask "Did you mean Marian?".
function closeKnownName(typed, names) {
  const t = String(typed || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (t.length < 3 || names.some((n) => n.toLowerCase() === t)) return null;
  const limit = t.length >= 6 ? 2 : 1;
  let best = null, bestD = Infinity;
  for (const n of names) {
    const d = editDistance(t, n.toLowerCase());
    if (d <= limit && d < bestD) { best = n; bestD = d; }
  }
  return best;
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// One entry per name ignoring capitals and spaces, keeping the first spelling seen.
function uniqNames(list) {
  const seen = new Map();
  for (const raw of list) {
    const n = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (n && !seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n);
  }
  return [...seen.values()];
}

// The names suggested on both set-up screens (duplicate and rubber): every name
// entered on any day (from the server, less any the organiser removed), plus this phone's own pair.
function knownNames() {
  const removed = new Set((state.data.hiddenNames || []).map((n) => n.toLowerCase()));
  return uniqNames([...(store.get('prefs', {}).names || []), ...(state.data.names || [])]).filter((n) => !removed.has(n.toLowerCase()));
}

// Name suggestions under each box. Works the same on phones and computers
// (phones ignore or hide the browser's own <datalist> list).
// Empty box → every known name; typing → names with a word starting with
// what's typed first, then names containing it. Names already in another
// box are left out. Tap a name to fill the box and move to the next one.
function nameSuggest(form, fields, names) {
  const inputs = fields.map((n) => form.elements[n]);
  inputs.forEach((inp, i) => {
    const wrap = inp.parentElement;
    const list = document.createElement('ul');
    list.className = 'ac-list'; list.id = `ac-${inp.name}`; list.setAttribute('role', 'listbox'); list.hidden = true;
    wrap.appendChild(list);
    inp.setAttribute('role', 'combobox'); inp.setAttribute('aria-autocomplete', 'list');
    inp.setAttribute('aria-controls', list.id); inp.setAttribute('aria-expanded', 'false');
    let active = -1, shown = [];

    const close = () => { list.hidden = true; inp.setAttribute('aria-expanded', 'false'); active = -1; };
    const highlight = () => list.querySelectorAll('li').forEach((li, k) => {
      li.classList.toggle('on', k === active); li.setAttribute('aria-selected', k === active);
      if (k === active) li.scrollIntoView({ block: 'nearest' });
    });
    const open = () => {
      const q = inp.value.trim().toLowerCase();
      const taken = new Set(inputs.filter((o) => o !== inp).map((o) => o.value.trim().toLowerCase()).filter(Boolean));
      const free = names.filter((n) => !taken.has(n.toLowerCase()));
      shown = !q ? free : [
        ...free.filter((n) => n.toLowerCase().split(' ').some((w) => w.startsWith(q))),
        ...free.filter((n) => n.toLowerCase().includes(q) && !n.toLowerCase().split(' ').some((w) => w.startsWith(q))),
      ];
      if (shown.length === 1 && shown[0].toLowerCase() === q) shown = [];
      if (!shown.length) return close();
      list.innerHTML = shown.map((n, k) => `<li role="option" id="${list.id}-${k}" data-k="${k}">${esc(n)}</li>`).join('');
      active = -1; list.hidden = false; inp.setAttribute('aria-expanded', 'true');
    };
    const pick = (k) => {
      inp.value = shown[k]; close(); inp.dispatchEvent(new Event("change"));
      const next = inputs.slice(i + 1).find((o) => !o.value.trim());
      if (next) next.focus(); else inp.blur();
    };

    inp.addEventListener('focus', () => {
      open();
      // On phones, once the keyboard is up, nudge the page only as far as needed
      // to show a few suggestions — never so far that the box leaves the screen.
      setTimeout(() => {
        const vv = window.visualViewport; if (!vv || document.activeElement !== inp) return;
        const r = inp.getBoundingClientRect();
        const room = vv.height - r.bottom;                 // space under the box, above the keyboard
        const need = Math.min(180, list.scrollHeight || 0);
        if (room >= need) return;
        const lift = Math.min(need - room, r.top - 16);    // keep the box at least 16px from the top
        if (lift > 0) window.scrollBy({ top: lift, behavior: 'smooth' });
      }, 350);
    });
    inp.addEventListener('input', open);
    inp.addEventListener('blur', () => setTimeout(() => { if (!down) close(); }, 150));
    inp.addEventListener('keydown', (e) => {
      if (list.hidden) { if (e.key === 'ArrowDown') { open(); e.preventDefault(); } return; }
      if (e.key === 'ArrowDown') { active = Math.min(shown.length - 1, active + 1); highlight(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); highlight(); e.preventDefault(); }
      else if (e.key === 'Enter' && active >= 0) { pick(active); e.preventDefault(); }
      else if (e.key === 'Escape') close();
    });
    // Tap a name to choose it; swipe to scroll the list. A name is only chosen
    // when the finger lifts without having moved (and the list hasn't scrolled).
    let down = null;
    list.addEventListener('pointerdown', (e) => {
      const li = e.target.closest('li'); if (!li) return;
      down = { x: e.clientX, y: e.clientY, top: list.scrollTop, li };
      if (e.pointerType === 'mouse') e.preventDefault();   // keep the box focused
    });
    list.addEventListener('pointermove', (e) => {
      if (down && (Math.abs(e.clientX - down.x) > 8 || Math.abs(e.clientY - down.y) > 8)) down = null;
    });
    list.addEventListener('pointercancel', () => { down = null; });   // the browser took over to scroll
    list.addEventListener('scroll', () => { if (down && Math.abs(list.scrollTop - down.top) > 3) down = null; }, { passive: true });
    list.addEventListener('pointerup', (e) => {
      const d = down; down = null;
      const li = e.target.closest('li');
      if (!d || !li || li !== d.li) return;
      e.preventDefault(); pick(Number(li.dataset.k));
    });
    // Stop the tap from taking focus off the box, so the keyboard stays up.
    list.addEventListener('mousedown', (e) => e.preventDefault());
  });
}

function radio(root, sel, on) {
  root.querySelectorAll(sel).forEach((b) => { b.classList.toggle('on', b === on); b.setAttribute('aria-checked', b === on); });
}
// Change a table's board numbers (all four move together). Allowed after
// results are saved: the saved results move to the new numbers.
function boardNumbersSheet(s, after) {
  const played = s.deals.length;
  sheet(`<h2>Change board numbers</h2>
    <p>This table is playing <strong>Boards ${s.startBoard}–${s.startBoard + 3}</strong>. Type any board number of the set you are playing; boards go in sets of four (1–4, 5–8, 9–12 …).</p>
    <label class="lbl" for="bnIn">First board number</label>
    <div class="stepper"><button type="button" class="step" data-bstep="-1" aria-label="Lower">−</button>
      <input id="bnIn" class="input center" inputmode="numeric" pattern="[0-9]*" maxlength="3" value="${s.startBoard}">
      <button type="button" class="step" data-bstep="1" aria-label="Higher">+</button></div>
    <p class="muted" id="bnLine"></p>
    ${played ? `<p class="muted small">The ${played} result${played === 1 ? '' : 's'} already saved will move to the new board numbers.</p>` : ''}
    <p class="err small" id="bnErr" role="alert"></p>
    <button class="btn primary big block" id="bnSave">Save board numbers</button>`, (root) => {
    const inp = root.querySelector('#bnIn'), line = root.querySelector('#bnLine'), err = root.querySelector('#bnErr');
    const val = () => { const n = parseInt(inp.value, 10); return n >= 1 ? setStartFor(n) : NaN; };   // sets of four
    const show = () => { const v = val(); line.textContent = v >= 1 ? `Boards ${v}, ${v + 1}, ${v + 2} and ${v + 3}` : ''; err.textContent = ''; };
    inp.oninput = () => { inp.value = inp.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 3); show(); };
    inp.onblur = () => { if (val() >= 1) inp.value = val(); };
    root.querySelectorAll('[data-bstep]').forEach((b) => (b.onclick = () => { inp.value = Math.min(997, Math.max(1, (val() || 1) + 4 * Number(b.dataset.bstep))); show(); }));
    show();
    root.querySelector('#bnSave').onclick = async (ev) => {
      const v = val();
      if (!(v >= 1 && v <= 999)) { err.textContent = 'Please enter a board number from 1 to 999.'; return; }
      if (v === s.startBoard) { closeSheet(); return; }
      const btn = ev.currentTarget;
      root.querySelectorAll('button').forEach((x) => (x.disabled = true));
      btn.innerHTML = '<span class="spin" aria-hidden="true"></span>Saving…';
      try {
        const out = await api('sessions', { method: 'PATCH', body: { id: s.id, startBoard: v, fromStartBoard: s.startBoard } });
        upsertSession(out.session);
        const last = store.get('lastSession');
        if (last?.sessionId === s.id) store.set('lastSession', { ...last, startBoard: v });
        closeSheet();
        toast(`Now Boards ${v}–${v + 3}`);
        after?.();
      } catch (e) {
        if (e.status === 409 && e.body?.session) {
          // Another phone renumbered this table first: show its numbers.
          upsertSession(e.body.session);
          closeSheet(); toast(e.message, 'error'); after?.();
          return;
        }
        root.querySelectorAll('button').forEach((x) => (x.disabled = false));
        btn.textContent = 'Save board numbers';
        err.textContent = e.message;
      }
    };
  });
}

function upsertSession(s) {
  const i = state.data.sessions.findIndex((x) => x.id === s.id);
  if (i >= 0) state.data.sessions[i] = s; else state.data.sessions.push(s);
}

// =============================================================
//  Game — four-board overview
// =============================================================
function dealsFor(s) {
  if (isRubber(s)) {
    const t = rubberTable(s);
    return [1, 2, 3, 4].map((n) => {
      const d = s.deals.find((x) => x.dealNo === n);
      return { n, board: boardNumberFor(n, s.startBoard), vul: t.vulBefore[n], dealer: dealerFor(n, s.firstDealer), d, scored: d ? t.deals[n] : null };
    });
  }
  return [1, 2, 3, 4].map((n) => {
    const d = s.deals.find((x) => x.dealNo === n);
    const draft = d || vulLocked() ? null : store.get(`draft:${s.id}:${n}`);
    const vul = d ? vulForDeal(d, s.firstDealer)
      : (draft && typeof draft.vulNs === 'boolean' ? { ns: draft.vulNs, ew: draft.vulEw } : vulnerabilityFor(n, s.firstDealer, s.createdAt, s.startBoard));
    return { n, board: boardNumberFor(n, s.startBoard), vul, dealer: dealerFor(n, s.firstDealer), d, scored: d ? scoreDeal(d, s.firstDealer) : null };
  });
}

function renderGame(r) {
  const s = sessionById(r.a);
  if (!s) {
    // The organiser may have deleted this game, or cleared the day.
    if (mine()?.sessionId === r.a) store.del('my');
    $app.innerHTML = shell('play', `<div class="card"><h2>This table is no longer here</h2>
      <p>The organiser may have started a new session or cleared the tables.</p><a class="btn primary big block" href="#/play">Go to the Play screen</a></div>`);
    return;
  }
  const m = mine();
  const isMine = m?.sessionId === s.id;
  const rows = dealsFor(s);
  const done = rows.filter((x) => x.d).length;
  const rub = isRubber(s) ? rubberTable(s) : null;
  const t = rub ? rubberTotals(rub) : sessionTotals(rows.filter((x) => x.scored).map((x) => x.scored));
  const next = rows.find((x) => !x.d);
  // Finished table: players can't change names or board numbers (organiser can).
  const locked = done === 4 && !state.admin;

  const card = (x) => {
    const title = `<span class="bnum">Board ${x.board}${x.d ? ' <span class="played">– played</span>' : ''}</span>`;
    const head = `<div class="bhead">${x.d ? title : `<div class="btitle">${title}${prevBoardLink(x.board - 1, `t:${s.id}`)}</div>`}
      <span class="vultog">${rub || vulLocked() ? vulBadge(x.vul) : ['ns', 'ew'].map((k) => `<button type="button" class="vb tap ${x.vul[k] ? 'on' : ''}" data-vultog="${x.n}:${k}" aria-pressed="${x.vul[k]}" aria-label="Board ${x.board}: ${short(k.toUpperCase())} ${x.vul[k] ? 'vulnerable' : 'not vulnerable'}. Tap to change">${short(k.toUpperCase())} ${x.vul[k] ? 'Vul' : 'Not vul'}</button>`).join('')}</span></div>`;
    if (!x.d) {
      const isNext = next && next.n === x.n;
      return `<div class="card board todo ${isNext ? 'next' : ''}">${head}
      <p class="muted">${isNext ? '<strong class="nextlbl">Next to enter</strong> · ' : ''}Deal ${x.n} · Dealer ${seatName(x.dealer)}</p>
      <a class="btn block ${isNext ? 'go' : ''}" href="#/deal/${s.id}/${x.n}">Start playing…</a></div>`;
    }
    const sc = x.scored;
    return `<div class="card board res-${madeClass(x.d) || 'pass'}">${head}
      <dl class="facts">
        <div><dt>Contract</dt><dd>${contractHtml(x.d)}${x.d.passedOut ? '' : ` <span class="by">by ${seatName(x.d.declarer)}</span>`}</dd></div>
        ${x.d.passedOut ? '' : `<div class="res"><dt>Result</dt><dd><span class="oc ${madeClass(x.d)}">${x.d.tricks} trick${x.d.tricks === 1 ? '' : 's'},<br>${esc(sc.outcome)}</span></dd></div>
        <div><dt>Lead</dt><dd>${leadHtml(x.d)}</dd></div>`}
      </dl>
      <div class="scores">${scorePair(sc.nsScore)}</div>
      ${rub ? rubberLine(sc) : ''}
      <a class="btn block correct" href="#/deal/${s.id}/${x.n}">Correct this board ›</a></div>`;
  };

  const tableRows = rows.map((x) => `<tr>
    <td>${x.board}</td><td>${vulnerabilityText(x.vul).replace(' vulnerable', '')}</td>
    <td>${x.d ? contractHtml(x.d) : '<span class="muted">—</span>'}</td>
    <td>${x.d && !x.d.passedOut ? short(x.scored.winner) : ''}</td>
    <td>${x.d && !x.d.passedOut ? leadHtml(x.d) : ''}</td>
    <td>${x.d ? outcomeHtml(x.d, x.scored) : `<a href="#/deal/${s.id}/${x.n}">Enter</a>`}</td>
    <td class="num tns">${x.d && x.scored.nsPoints ? x.scored.nsPoints : ''}</td>
    <td class="num tew">${x.d && x.scored.ewPoints ? x.scored.ewPoints : ''}</td>
    <td>${x.d ? `<a href="#/deal/${s.id}/${x.n}">Edit</a>` : ''}</td></tr>`).join('');

  const nb = setStartFor(s.startBoard) + 4;   // next set of four
  const nextBtn = `<button class="btn go big block" data-newgame>Play the next 4 boards ›<span class="btn-sub">Boards ${nb}–${nb + 3}</span></button>`;

  $app.innerHTML = shell('play', `
    <header class="top">
      <p class="pairs"><span class="tag ns">N/S</span> ${esc(pairLabel(s.nsP1, s.nsP2))}<br><span class="tag ew">E/W</span> ${esc(pairLabel(s.ewP1, s.ewP2))}</p>
      ${isMine ? `<p class="you-are">You are <strong class="${m.side === 'NS' ? 'tns' : 'tew'}">${sideName(m.side)}</strong> <button class="btn small swap" id="swapSide" type="button">Swap</button></p>` : ''}
    </header>
    ${rub ? '<p class="scoring-tag">Rubber bridge scoring</p>' : ''}
    <p class="board-range">Boards <strong>${s.startBoard}–${s.startBoard + 3}</strong>${locked ? '' : ' <button class="btn small swap" id="changeBoards" type="button">Change</button>'}</p>
    <div class="progress" aria-label="${done} of 4 boards completed"><div class="bar"><span style="width:${done * 25}%"></span></div><strong>${done} of 4 boards completed</strong></div>
    ${rub && !done ? rubberStatus(rub) : ''}
    ${done && done < 4 ? totalsCard(t, rub) : ''}
    ${done === 4 ? nextBtn : ''}
    ${done === 4 && state.admin ? '<button class="btn block org-correct" id="showDone" type="button" aria-expanded="false">Organiser: correct a board ›</button>' : ''}
    <div id="doneBoards"${done === 4 ? ' hidden' : ''}>
    <div class="boards">${rows.map(card).join('')}</div>
    <div class="wide-only card"><table class="results"><thead><tr><th>Board</th><th>Vul</th><th>Bid</th><th>Winner</th><th>Lead</th><th>Result</th><th class="num">N/S</th><th class="num">E/W</th><th></th></tr></thead><tbody>${tableRows}</tbody></table></div>
    </div>
    <div class="stack foot">
      ${done === 4 ? '' : '<button class="btn ghost block" data-newgame>Leave this table</button>'}
      ${isMine ? '' : '<button class="btn block" id="claim">This is my table</button>'}
      ${locked ? '' : `<a class="btn ghost block" href="#/edit/${s.id}">Change names</a>`}
      ${restartButton()}
      ${logoutButton()}
    </div>`);

  const startNew = () => {
    logEvent('left_table', { sessionId: s.id, boardsEntered: done, to: 'new table' });
    store.set('lastSession', { startBoard: s.startBoard, side: m?.side || 'NS', sessionId: s.id, eventId: curEventId() });
    store.del('my');
    go('#/new');
  };
  $app.querySelectorAll('[data-newgame]').forEach((b) => (b.onclick = () => {
    // In-app question (pop-up dialogs are blocked in some browsers)
    sheet((done === 4 ? `<h2>Play the next 4 boards</h2>
      <p>Your results at this table are saved. You probably want to set up the next round now.</p>
      <button class="btn go big block" id="leaveYes">Set up the next round (Boards ${nb}–${nb + 3})</button>
      <button class="btn big block" id="leaveJoin">Join a table already started</button>`
      : `<h2>Leave this table?</h2>
      <p>${done} of 4 boards have been entered. They stay saved, and you can come back to this table from the Play screen.</p>
      <button class="btn primary big block" id="leaveYes">Set up a new round</button>
      <button class="btn big block" id="leaveJoin">Join a different table</button>`), (root) => {
      root.querySelector('#leaveYes').onclick = () => { closeSheet(); startNew(); };
      root.querySelector('#leaveJoin').onclick = () => {
        closeSheet();
        store.set('lastSession', { startBoard: s.startBoard, side: m?.side || 'NS', sessionId: s.id, eventId: curEventId() });
        store.del('my');
        go('#/play');   // the Play screen lists every table already started
      };
    });
  }));
  // Organiser only: open the finished table's 4 boards so one can be corrected.
  document.getElementById('showDone')?.addEventListener('click', (ev) => {
    const box = document.getElementById('doneBoards'), open = box.hidden;
    box.hidden = !open;
    ev.currentTarget.setAttribute('aria-expanded', String(open));
    ev.currentTarget.textContent = open ? 'Organiser: hide the 4 boards' : 'Organiser: correct a board ›';
  });
  document.getElementById('claim')?.addEventListener('click', () => chooseSide(s.id));
  const cb = document.getElementById('changeBoards');
  if (cb) cb.onclick = () => boardNumbersSheet(s, rerenderKeepScroll);
  document.getElementById('swapSide')?.addEventListener('click', () => {
    const side = m.side === 'NS' ? 'EW' : 'NS';
    logEvent('swapped_side', { sessionId: s.id, now: side });
    store.set('my', { ...m, side });
    // Remember the new pair's names so joining later tables matches the right side.
    const names = side === 'NS' ? [s.nsP1, s.nsP2] : [s.ewP1, s.ewP2];
    if (names[0] && names[1]) store.set('prefs', { ...store.get('prefs', {}), names });
    toast(`You are now ${sideName(side)}`);
    render();
  });
  wireLogout();
  $app.querySelectorAll('[data-vultog]').forEach((b) => (b.onclick = () => {
    const [n, k] = b.dataset.vultog.split(':');
    const cur = rows[Number(n) - 1].vul;
    setVul(s, Number(n), { ...cur, [k]: !cur[k] });
  }));
}

// Change vulnerability straight from a board tile. Unplayed board: remembered
// for when its result is entered. Saved board: re-saved and re-scored at once.
async function rerenderKeepScroll() { const y = window.scrollY; await render(); window.scrollTo(0, y); }

async function setVul(s, n, v) {
  if (isRubber(s)) return;   // rubber: vulnerability comes from the games won
  if (vulLocked()) { toast('The organiser has locked the vulnerability.', 'error'); return; }
  const d = s.deals.find((x) => x.dealNo === n);
  const draftKey = `draft:${s.id}:${n}`;
  const board = boardNumberFor(n, s.startBoard);
  if (!d) {
    store.set(draftKey, { ...(store.get(draftKey) || {}), vulNs: v.ns, vulEw: v.ew });
    toast(`Board ${board}: ${vulnerabilityText(v)}`);
    rerenderKeepScroll();
    return;
  }
  try {
    const body = { sessionId: s.id, dealNo: n, passedOut: d.passedOut, level: d.level, strain: d.strain, doubled: d.doubled,
      declarer: d.declarer, tricks: d.tricks, leadSuit: d.leadSuit, leadRank: d.leadRank, vulNs: v.ns, vulEw: v.ew, expectedUpdatedAt: d.updatedAt };
    const out = await api('deal', { method: 'PUT', body });
    const live = sessionById(s.id) || s;   // the day may have been refreshed meanwhile
    live.deals = live.deals.filter((x) => x.dealNo !== n).concat(out.deal).sort((a, c) => a.dealNo - c.dealNo);
    const sc = scoreDeal(out.deal, s.firstDealer);
    toast(`Board ${board}: ${vulnerabilityText(v)} · ${sc.scoredBy ? `${short(sc.scoredBy)} score ${Math.abs(sc.nsScore)}` : 'no score'}`);
    rerenderKeepScroll();
  } catch (e) {
    toast(e.status === 409 ? 'This board was just changed on another phone. Please check it.' : e.message, 'error');
    loadDay().then(rerenderKeepScroll).catch(() => {});
  }
}

// Did the declarer make the contract? 'made' (exactly or with overtricks),
// 'down', or '' for a passed-out board. Used to colour results green / red.
const madeClass = (d) => (!d || d.passedOut ? '' : d.tricks >= d.level + 6 ? 'made' : 'down');
const outcomeHtml = (d, sc) => `<span class="oc ${madeClass(d)}">${esc(sc.outcome)}</span>`;

function totalsCard(t, rub = null) {
  const verdict = !t.complete ? 'So far' : t.net === 0 ? 'Result' : 'Winners';
  const line = t.net === 0 ? 'All square' : `${short(t.leader)} by ${t.margin}`;
  return `<section class="card totals ${t.complete ? 'final' : ''}">
    <div class="tot"><span class="tag ns">N/S</span><strong>${t.nsPoints}</strong></div>
    <div class="tot"><span class="tag ew">E/W</span><strong>${t.ewPoints}</strong></div>
    <div class="net"><span>${verdict}</span><strong>${line}</strong></div>
  </section>${rub ? rubberStatus(rub) : ''}`;
}

// Rubber tables: where the rubber stands (games, part-scores, who is vulnerable).
function rubberStatus(rub) {
  const { games, below, rubberNo } = rub.state;
  const side = (k, tag) => `<div><span class="tag ${tag}">${tag === 'ns' ? 'N/S' : 'E/W'}</span>
    ${games[k] ? '<strong>1 game</strong> · <span class="vb on">Vul</span>' : '<span>No game</span> · <span class="vb">Not vul</span>'}
    ${below[k] ? ` · ${below[k]} below the line` : ''}</div>`;
  const extras = rub.extras.length ? `<p class="small rb-extra">End of round: ${rub.extras.map((x) =>
    `<strong>${short(x.side)} +${x.points}</strong> (${esc(x.why)})`).join(' · ')}. Included in the totals.</p>` : '';
  return `<section class="card rubber-status"><h2 class="kh">Rubber ${rubberNo}</h2>${side('NS', 'ns')}${side('EW', 'ew')}
    <p class="muted small">First to 2 games wins the rubber: +700 (2–0) or +500 (2–1). 100 below the line makes a game.</p>${extras}</section>`;
}
function rubberLine(sc) {
  if (sc.passedOut) return '';
  const parts = [];
  if (sc.below) parts.push(`${sc.below} below the line`);
  if (sc.above) parts.push(`${sc.above} above`);
  return `<p class="small rb-line">${parts.join(' · ')}${sc.note ? ` · <strong>${esc(sc.note)}</strong>` : ''}</p>`;
}

// =============================================================
//  Board entry — designed for a few taps, one hand
// =============================================================
// Shared "Log out" confirmation (Day summary and results screen)
function confirmLogout(extra = '') {
  sheet(`<h2>Log out of this phone?</h2>
    <p>You’ll need the access code to get back in. Saved results are not affected.${extra}</p>
    <button class="btn primary big block" id="yes">Yes, log out</button>`, (root) => {
    root.querySelector('#yes').onclick = async () => {
      closeSheet();
      try { await api('login', { method: 'DELETE' }); } catch { /* ignore */ }
      store.del('my'); store.del('lastSession');
      state.admin = false; state.data = null;
      go('#/login');
    };
  });
}

// "See previous Board Ns" link: opens that board at every table; `ret` says where Return goes.
// Greyed out (not a link) until someone has entered that board in this session.
function prevBoardLink(prev, ret) {
  if (prev < 1) return '';
  return playsOfBoard(prev, state.data.sessions).length
    ? `<a class="prevlink" href="#/board/${prev}/${ret}">See previous Board ${prev}s ›</a>`
    : `<span class="prevlink off" aria-disabled="true">See previous Board ${prev}s</span>`;
}

function renderEntry(r) {
  const s = sessionById(r.a);
  const n = Number(r.b);
  if (!s || ![1, 2, 3, 4].includes(n)) { $app.innerHTML = shell('play', errorBlock('This board could not be found.')); return; }
  const existing = s.deals.find((d) => d.dealNo === n);
  const draftKey = `draft:${s.id}:${n}`;
  const def = vulnerabilityFor(n, s.firstDealer, s.createdAt, s.startBoard);
  const saved = existing ? {
    passedOut: existing.passedOut, level: existing.level, strain: existing.strain, doubled: existing.doubled || '', declarer: existing.declarer,
    diff: existing.passedOut ? 0 : existing.tricks - (existing.level + 6), leadSuit: existing.leadSuit, leadRank: existing.leadRank,
    vulNs: vulForDeal(existing, s.firstDealer).ns, vulEw: vulForDeal(existing, s.firstDealer).ew,
  } : null;
  const blank = { passedOut: false, level: null, strain: null, doubled: '', declarer: null, diff: 0, leadSuit: null, leadRank: null, vulNs: def.ns, vulEw: def.ew };
  const draft = store.get(draftKey);
  const { _base, ...draftEntry } = draft || {};
  // An unsaved edit keeps the version it started from: if the other phone has saved
  // since, Save will show "Saved on another phone" instead of overwriting it.
  const base = draft && '_base' in draft ? _base : (existing?.updatedAt || null);
  state.entry = { justSaved: false, sessionId: s.id, n, def, expectedUpdatedAt: base, e: { ...blank, ...(draft ? draftEntry : saved || {}) } };
  if (draft && '_base' in draft && existing && _base !== existing.updatedAt) logEvent('edit_older_than_saved', { sessionId: s.id, dealNo: n });
  if (isRubber(s)) {
    // Rubber: vulnerability comes from the games already won at this table.
    const v = rubberTable(s).vulBefore[n];
    state.entry.e.vulNs = v.ns; state.entry.e.vulEw = v.ew;
  } else if (vulLocked()) {
    // Locked: the board keeps what it has (or the club default), whatever a draft says.
    const v = existing ? vulForDeal(existing, s.firstDealer) : def;
    state.entry.e.vulNs = v.ns; state.entry.e.vulEw = v.ew;
  }
  const board = boardNumberFor(n, s.startBoard);
  // Link to the previous board's results at every table (greyed out if nobody has entered it yet).
  const prev = board - 1;
  const prevLink = prevBoardLink(prev, `${s.id}:${n}`);

  $app.innerHTML = shell('play', `
    <header class="entry-head">
      <div class="entry-toprow"><a href="#/s/${s.id}" class="back">‹ Back to the table</a>${prevLink}</div>
      <div class="bline"><span class="bnum big">Board ${board}</span>${s.deals.length >= 4 && !state.admin ? '' : '<button class="btn small swap" id="changeBoards" type="button" aria-label="Change board numbers">Change</button>'}<span class="muted">Deal ${n} of 4 · Dealer ${seatName(dealerFor(n, s.firstDealer))} <span class="vulnote">(${vulShort({ ns: state.entry.e.vulNs, ew: state.entry.e.vulEw })})</span></span></div>
    </header>
    <div id="entryNote">${existing ? '<p class="note">Already saved. Change anything and tap Save to correct it.</p>' : ''}</div>
    <div id="entry"></div>
    <section class="card" id="othersCard"><h2>At other tables</h2><div id="others">${entryOthers(s, n)}</div></section>
    <div class="savebar"><div id="preview" class="preview" aria-live="polite"></div><button class="btn go big" id="saveBtn">Save result</button></div>`);
  state.entry.draftKey = draftKey;
  state.entry.shownStart = s.startBoard;   // to notice another phone renumbering this table
  const cbn = document.getElementById('changeBoards');
  if (cbn) cbn.onclick = () => boardNumbersSheet(s, () => render());
  drawEntry();
}

// After a save the bottom button moves on: the next board still to enter, or the table.
function nextAfterSave() {
  const s = sessionById(state.entry.sessionId);
  const nxt = [1, 2, 3, 4].find((k) => !s.deals.some((d) => d.dealNo === k));
  return nxt
    ? { label: `Next: Board ${boardNumberFor(nxt, s.startBoard)} ›`, go: () => go(`#/deal/${s.id}/${nxt}`) }
    : { label: 'On to the next round ›', go: () => { state.scrollToNext = true; go(`#/s/${s.id}`); } };
}

function drawEntry() {
  const { e, def } = state.entry;
  const s = sessionById(state.entry.sessionId);
  const box = document.getElementById('entry');
  const btn = (attr, val, label, on, cls = '') => `<button type="button" class="key ${cls} ${on ? 'on' : ''}" data-${attr}="${val}" aria-pressed="${on}">${label}</button>`;
  // Vulnerability is set on the table (Play) screen, so it isn't shown here.
  if (e.passedOut) {
    box.innerHTML = `<section class="card center"><p class="passed">Passed out</p><p class="muted">No contract. Nobody scores on this board.</p>
      <button class="btn" data-act="unpass">Undo, it was played</button></section>`;
  } else {
    const need = e.level ? e.level + 6 : null;
    const tricks = need != null ? need + e.diff : null;
    const res = need == null ? '' : e.diff === 0 ? 'Made exactly' : e.diff > 0 ? `Made +${e.diff}` : `Down ${-e.diff}`;
    box.innerHTML = `
      <section class="card keys">
        <h2 class="kh">Contract</h2>
        <div class="grid seven">${[1, 2, 3, 4, 5, 6, 7].map((l) => btn('level', l, l, e.level === l)).join('')}</div>
        <div class="grid five">${['C', 'D', 'H', 'S', 'NT'].map((st) => btn('strain', st, st === 'NT' ? 'NT' : suitHtml(st), e.strain === st, 'suitkey')).join('')}</div>
        <div class="grid three dbl">${[['', 'Not doubled'], ['X', 'Doubled'], ['XX', 'Redoubled']].map(([v, l]) => btn('dbl', v || 'none', l, (e.doubled || '') === v, 'small')).join('')}</div>
      </section>
      <section class="card keys">
        <h2 class="kh">Declarer</h2>
        <div class="decl">${['N', 'S', 'E', 'W'].map((d) => btn('decl', d, seatName(d), e.declarer === d, sideOf(d) === 'NS' ? 'ns' : 'ew')).join('')}</div>
      </section>
      <section class="card keys">
        <h2 class="kh">Opening lead <span class="hint">(optional)</span></h2>
        <div class="grid seven ranks">${LEAD_RANKS.map((rk) => btn('lrank', rk, rk, e.leadRank === rk)).join('')}</div>
        <div class="grid four">${SUITS.map((st) => btn('lsuit', st, suitHtml(st), e.leadSuit === st, 'suitkey')).join('')}</div>
        ${e.leadSuit || e.leadRank ? '<button type="button" class="link" data-act="nolead">Clear the lead</button>' : ''}
      </section>
      <section class="card keys">
        <h2 class="kh">Tricks taken by declarer</h2>
        <div class="tricks">
          <button type="button" class="key round" data-trick="-1" aria-label="One trick fewer" ${need == null || tricks <= 0 ? 'disabled' : ''}>−</button>
          <div class="tval"><strong>${tricks ?? '—'}</strong><span>${need == null ? 'Choose the contract first' : esc(res)}</span></div>
          <button type="button" class="key round" data-trick="1" aria-label="One trick more" ${need == null || tricks >= 13 ? 'disabled' : ''}>+</button>
        </div>
      </section>
      <button type="button" class="btn ghost block" data-act="pass">Board was passed out</button>`;
  }
  box.onclick = onEntryTap;
  drawPreview(s);
}

function onEntryTap(ev) {
  const b = ev.target.closest('button'); if (!b) return;
  const { e, def } = state.entry;
  const d = b.dataset;
  if (d.level) { e.level = Number(d.level); e.diff = Math.max(-(e.level + 6), Math.min(13 - (e.level + 6), e.diff)); }
  else if (d.strain) e.strain = d.strain;
  else if (d.dbl) e.doubled = d.dbl === 'none' ? '' : d.dbl;
  else if (d.decl) e.declarer = d.decl;
  else if (d.trick) { const t = e.level + 6 + e.diff + Number(d.trick); if (t >= 0 && t <= 13) e.diff += Number(d.trick); }
  else if (d.lsuit) e.leadSuit = e.leadSuit === d.lsuit ? null : d.lsuit;
  else if (d.lrank) e.leadRank = e.leadRank === d.lrank ? null : d.lrank;
  else if ((d.vulset || d.act === 'vulreset') && vulLocked()) return;
  else if (d.vulset) { const v = vulFromKey(d.vulset); e.vulNs = v.ns; e.vulEw = v.ew; }
  else if (d.act === 'vulreset') { e.vulNs = def.ns; e.vulEw = def.ew; }
  else if (d.act === 'nolead') { e.leadSuit = null; e.leadRank = null; }
  else if (d.act === 'pass') e.passedOut = true;
  else if (d.act === 'unpass') e.passedOut = false;
  else return;
  // Remember which saved version this edit started from, so a change made on the
  // other phone in the meantime is never overwritten without asking.
  store.set(`draft:${state.entry.sessionId}:${state.entry.n}`, { ...e, _base: state.entry.expectedUpdatedAt || null });
  if (state.entry.justSaved) {
    state.entry.justSaved = false;
    const note = document.getElementById('entryNote');
    if (note?.firstElementChild) note.innerHTML = '<p class="note">Already saved. Tap Save to correct it.</p>';
    const h = document.querySelector('#othersCard h2');
    if (h) h.textContent = 'At other tables';
  }
  drawEntry();
}

// ---------- rubber score sheet (shown after saving a board at a rubber table) ----------
// Drawn like a pencil-and-paper rubber bridge score pad: N/S left, E/W right,
// bonuses above the line, trick points below it, a new line under each game.
function rubberSheetHtml(s) {
  const t = rubberTable(s);
  const rubbers = [];
  let cur = null;
  const fresh = (no) => ({ no, above: { NS: [], EW: [] }, games: [{ NS: [], EW: [], done: false }], winner: null, score: '' });
  for (let n = 1; n <= 4; n++) {
    const sc = t.deals[n];
    if (!sc) continue;
    if (!cur || cur.no !== sc.rubberNo) { cur = fresh(sc.rubberNo); rubbers.push(cur); }
    const board = boardNumberFor(n, s.startBoard);
    const game = cur.games[cur.games.length - 1];
    if (sc.passedOut) continue;
    const bid = sc.bid;   // e.g. 4♥ X
    if (sc.below) game[sc.winner].push({ pts: sc.below, board, bid });
    const extra = sc.above - sc.rubberBonus;
    if (extra > 0) cur.above[sc.scoredBy].push({ pts: extra, board, bid });
    if (sc.rubberBonus) cur.above[sc.winner].push({ pts: sc.rubberBonus, board, tag: 'rubber' });
    if (sc.game) {
      game.done = true;
      if (sc.rubberBonus) { cur.winner = sc.winner; cur.score = sc.note.match(/\d–\d/)?.[0] || ''; cur = null; }
      else cur.games.push({ NS: [], EW: [], done: false });
    }
  }
  const last = rubbers[rubbers.length - 1];
  const open = last && !last.winner ? last : null;
  if (t.extras.length) {
    const target = open || (rubbers.push(fresh(t.state.rubberNo)), rubbers[rubbers.length - 1]);
    for (const x of t.extras) target.above[x.side].push({ pts: x.points, tag: x.why.startsWith('one game') ? 'game up' : 'part-score' });
  }
  const entry = (x) => `<span class="sp-n">${x.pts}${x.tag ? `<small>${esc(x.tag)}</small>` : x.bid ? `<small class="sp-bid">bid ${sheetBid(x.bid)}</small>` : ''}</span>`;
  const col = (list) => `<div class="sp-col">${list.map(entry).join('')}</div>`;
  const sum = (r, k) => [...r.above[k], ...r.games.flatMap((g) => g[k])].reduce((a, x) => a + x.pts, 0);
  const sheets = rubbers.map((r) => {
    const finished = !!r.winner || (r === rubbers[rubbers.length - 1] && t.complete);
    const games = r.games.filter((g) => g.NS.length || g.EW.length || g.done);
    return `<div class="sp-sheet">
      <div class="sp-head"><span>N/S</span><span>E/W</span></div>
      <div class="sp-above">${col(r.above.NS)}${col(r.above.EW)}</div>
      <div class="sp-below">${games.map((g) => `<div class="sp-game ${g.done ? 'done' : ''}">${col(g.NS)}${col(g.EW)}</div>`).join('')}</div>
      ${finished ? `<div class="sp-total"><span>${sum(r, 'NS')}</span><span>${sum(r, 'EW')}</span></div>` : ''}
      <div class="sp-tail" aria-hidden="true"><span></span><span></span></div>
      <p class="sp-cap">Rubber ${r.no}${r.winner ? ` — to ${short(r.winner)} ${r.score}` : finished ? ' — unfinished' : ' — in play'}</p>
    </div>`;
  }).join('');
  return `<section class="score-paper" aria-label="Rubber score sheet">${sheets || '<p class="sp-cap">Nothing scored yet</p>'}</section>
    <button type="button" class="btn ghost block" data-act="editagain">Change this board</button>`;
}
// "4♥ X" → "4 ♥ X" with the suit symbol drawn a little smaller (score sheet only).
const sheetBid = (bid) => esc(bid).replace(/^(\d)(♣|♦|♥|♠|NT)/, (m, lvl, st) =>
  `${lvl} ${'♣♦♥♠'.includes(st) ? `<span class="sp-suit">${st}</span>` : st}`);
function showRubberSheet(s) {
  const box = document.getElementById('entry'); if (!box) return;
  // Handwriting font, fetched only the first time a score sheet is shown (never blocks other screens).
  if (!document.getElementById('sheetFont')) {
    const l = document.createElement('link');
    l.id = 'sheetFont'; l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Caveat:wght@500;700&display=swap';
    document.head.appendChild(l);
  }
  box.innerHTML = rubberSheetHtml(s);
  box.onclick = (ev) => { if (ev.target.closest('[data-act="editagain"]')) drawEntry(); };
  const top = box.getBoundingClientRect().top;
  if (top < 0 || top > window.innerHeight / 2) window.scrollBy({ top: top - 80, behavior: 'smooth' });
}

function entryDeal() {
  const { e, n } = state.entry;
  if (e.passedOut) return { dealNo: n, passedOut: true, vulNs: e.vulNs, vulEw: e.vulEw };
  return { dealNo: n, passedOut: false, level: e.level, strain: e.strain, doubled: e.doubled || '', declarer: e.declarer,
    tricks: e.level ? e.level + 6 + e.diff : null, leadSuit: e.leadSuit, leadRank: e.leadRank, vulNs: e.vulNs, vulEw: e.vulEw };
}
const missingFor = (d) => d.passedOut ? null : !d.level ? 'Choose the contract level' : !d.strain ? 'Choose the suit or NT' : !d.declarer ? 'Choose the declarer' : null;

function drawPreview(s) {
  const d = entryDeal();
  const p = document.getElementById('preview');
  const miss = missingFor(d);
  const saveBtn = document.getElementById('saveBtn');
  if (state.entry.justSaved) {
    const nx = nextAfterSave();
    saveBtn.textContent = nx.label; saveBtn.disabled = false; saveBtn.onclick = nx.go;
  } else {
    saveBtn.textContent = 'Save result'; saveBtn.onclick = () => saveEntry(state.entry.draftKey);
  }
  if (miss) { p.innerHTML = `<span class="muted">${miss}</span>`; saveBtn.disabled = true; return; }
  const sc = isRubber(s) ? rubberTable(s, d).deals[d.dealNo] : scoreDeal(d, s.firstDealer);
  p.innerHTML = d.passedOut ? '<strong>Passed out · no score</strong>'
    : `<span class="pv-c">${contractHtml(d)} by ${seatName(d.declarer)}</span><span class="pv-s ${sc.scoredBy === 'NS' ? 'tns' : 'tew'}">${short(sc.scoredBy)} score ${Math.abs(sc.nsScore)}</span>`;
  saveBtn.disabled = false;
}

// Only if the "At other tables" box is out of sight below (behind the Save bar),
// scroll down just far enough to show it. Never scrolls up.
function showOthersIfHidden() {
  const c = document.getElementById('othersCard'); if (!c) return;
  const bar = document.querySelector('.savebar')?.getBoundingClientRect().top || window.innerHeight;
  const r = c.getBoundingClientRect();
  const want = Math.min(r.bottom - bar + 12, r.top - 12);   // show the bottom, but keep its heading on screen
  if (r.top > bar - 60 || r.bottom > bar) { if (want > 0) window.scrollBy({ top: want, behavior: 'smooth' }); }
}

// Same contract and result? (Used to avoid asking when two phones agree.)
const sameResult = (a, b) => !!a.passedOut === !!b.passedOut && (a.passedOut || (a.level === b.level && a.strain === b.strain
  && (a.doubled || '') === (b.doubled || '') && a.declarer === b.declarer && a.tricks === b.tricks));
const resultText = (d) => `${contractText(d)}${d.passedOut ? '' : ' by ' + seatName(d.declarer) + ', ' + outcomeText(d)}`;

async function saveEntry(draftKey, opts = {}) {
  const { sessionId, n, expectedUpdatedAt } = state.entry;
  const d = entryDeal();
  if (missingFor(d)) return;
  // Changing a result the OTHER phone saved? Ask first, so both phones know.
  const s0 = sessionById(sessionId);
  const saved = s0?.deals.find((x) => x.dealNo === n);
  if (!opts.confirmed && saved && saved.savedBy && saved.savedBy !== deviceId() && !sameResult(saved, d)) {
    logEvent('asked_before_changing_other_phone', { sessionId, dealNo: n });
    const sc = scoredAt(s0, saved);
    sheet(`<h2>Change the other phone’s result?</h2>
      <p>This board was saved on the other phone as <strong>${esc(resultText(saved))}</strong>${sc.scoredBy ? ` (${short(sc.scoredBy)} score ${Math.abs(sc.nsScore)})` : ''}.</p>
      <p>You are changing it to <strong>${esc(resultText(d))}</strong>. Check with the other pair first.</p>
      <button class="btn go big block" id="changeYes">Save my change</button>`, (root) => {
      root.querySelector('#changeYes').onclick = () => { closeSheet(); logEvent('changed_other_phone_result', { sessionId, dealNo: n }); saveEntry(draftKey, { confirmed: true }); };
      root.querySelector('#sheetClose').onclick = () => { closeSheet(); logEvent('kept_other_phone_result', { sessionId, dealNo: n }); store.del(draftKey); render(); };
    });
    return;
  }
  const btn = document.getElementById('saveBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  state.entry.saving = true; state.saveSeq = (state.saveSeq || 0) + 1;
  try {
    const out = await api('deal', { method: 'PUT', body: { sessionId, ...d, expectedUpdatedAt } }).finally(() => { if (state.entry) state.entry.saving = false; });
    const s = sessionById(sessionId);
    s.deals = s.deals.filter((x) => x.dealNo !== n).concat(out.deal).sort((a, b) => a.dealNo - b.dealNo);
    store.del(draftKey);
    if (out.deal.boardNum !== boardNumberFor(n, s.startBoard)) {
      // Another phone changed this table's board numbers: follow the server.
      s.startBoard = out.deal.boardNum - n + 1;
      state.entry.shownStart = s.startBoard;
      const h = document.querySelector('.entry-head .bnum.big'); if (h) h.textContent = `Board ${out.deal.boardNum}`;
      logEvent('stale_board_numbers_fixed', { sessionId, dealNo: n, now: out.deal.boardNum });
    }
    const sc = scoredAt(s, out.deal);
    toast(`Saved · Board ${out.deal.boardNum} · ${sc.scoredBy ? `${short(sc.scoredBy)} score ${Math.abs(sc.nsScore)}` : 'no score'}`);
    // Stay on this board, right where it is on screen: show how the other
    // tables did and turn the button into "Next". No redraw, no jump.
    state.entry.justSaved = true;
    state.entry.expectedUpdatedAt = out.deal.updatedAt || null;
    // Replace the top note only if one is already there (same height, so nothing moves).
    const note = document.getElementById('entryNote');
    if (note?.firstElementChild) note.innerHTML = '<p class="note saved">Saved ✓</p>';
    const h = document.querySelector('#othersCard h2');
    if (h) h.innerHTML = '<span class="saved-tick">Saved ✓</span> At other tables';
    const o = document.getElementById('others');
    if (o) o.innerHTML = othersOnBoard(out.deal.boardNum, sessionId);
    drawPreview(s);
    if (isRubber(s)) showRubberSheet(s); else showOthersIfHidden();
    loadDay().then(() => {
      const o = document.getElementById('others');
      if (o && route().name === 'deal' && state.entry?.justSaved) o.innerHTML = othersOnBoard(out.deal.boardNum, sessionId);
    }).catch(() => {});
  } catch (e) {
    btn.disabled = false; btn.textContent = 'Save result';
    if (e.status === 409) {
      const cur = e.body?.current;
      state.entry.expectedUpdatedAt = cur?.updatedAt || null;
      if (cur) {
        const s = sessionById(sessionId);
        s.deals = s.deals.filter((x) => x.dealNo !== n).concat(cur);
        const sc = scoredAt(s, cur);
        // Both phones entered the same result: nothing to decide, it's saved.
        const mineNow = entryDeal();
        const same = sameResult(cur, mineNow);
        logEvent(same ? 'same_result_other_phone' : 'saved_on_other_phone_shown', { sessionId, dealNo: n });
        if (same) {
          store.del(draftKey);
          toast('Already saved on the other phone, with the same result');
          render();
          return;
        }
        sheet(`<h2>Saved on another phone</h2>
          <p>This board was just saved as <strong>${esc(contractText(cur))}${cur.passedOut ? '' : ' by ' + seatName(cur.declarer) + ', ' + esc(outcomeText(cur))}</strong>${sc.scoredBy ? ` (${short(sc.scoredBy)} score ${Math.abs(sc.nsScore)})` : ''}.</p>
          <p>Your entry is <strong>${esc(contractText(mineNow))}${mineNow.passedOut ? '' : ' by ' + seatName(mineNow.declarer) + ', ' + esc(outcomeText(mineNow))}</strong>.
          Tap <strong>Save again</strong> only if yours is the correct one. <strong>Cancel</strong> keeps the other phone's result.</p>
          <button class="btn go big block" id="saveAgain">Save again</button>`, (root) => {
          root.querySelector('#saveAgain').onclick = () => {
            closeSheet();
            logEvent('saved_again_over_other_phone', { sessionId, dealNo: n });
            saveEntry(draftKey, { confirmed: true });   // a correction of the board the other phone saved
          };
          root.querySelector('#sheetClose').onclick = () => {
            closeSheet();
            logEvent('kept_other_phone_result', { sessionId, dealNo: n });
            store.del(draftKey);   // drop this phone's entry; show the saved one
            render();
          };
        });
      } else {
        toast(e.message, 'error');
      }
    } else {
      toast(e.status === 0 ? 'Not saved: no connection. Your entry is kept; tap Save again.' : e.message, 'error');
    }
  }
}

// ---------- results of one board in other games ----------
// Boards this phone may see other tables' results for: boards its own pair
// (or the table it is sitting at) has already entered in this session.
// Returns null for the organiser, who sees everything.
function seenBoards() {
  if (state.admin) return null;
  return playedBoards();
}
// Boards this phone's pair (or the table it sits at) has played in this session.
function playedBoards() {
  const m = mine();
  const names = store.get('prefs', {}).names;
  const me = names?.[0] && names?.[1] ? pairKey(names[0], names[1]) : null;
  const seen = new Set();
  for (const s of state.data?.sessions || []) {
    const ours = s.id === m?.sessionId || (me && (pairKey(s.nsP1, s.nsP2) === me || pairKey(s.ewP1, s.ewP2) === me));
    if (ours) for (const d of s.deals) seen.add(d.boardNum);
  }
  return seen;
}
const canSee = (board) => { const seen = seenBoards(); return !seen || seen.has(board); };
const HIDDEN_NOTE = 'You’ll see the other tables’ results for this board once you’ve entered your own.';

function playsOfBoard(board, sessions) {
  const out = [];
  for (const s of sessions) for (const d of s.deals) if (d.boardNum === board) out.push({ s, d, sc: scoredAt(s, d) });
  return out;
}

// Result-entry screen: other tables stay hidden until THIS table has saved this board
// (applies to everyone, organiser included). Organiser still sees all on Other results.
function entryOthers(s, n) {
  if (!s.deals.some((d) => d.dealNo === n)) return `<p class="muted">${HIDDEN_NOTE}</p>`;
  return othersOnBoard(boardNumberFor(n, s.startBoard), s.id);
}

function othersOnBoard(board, mySessionId) {
  if (!canSee(board)) return `<p class="muted">${HIDDEN_NOTE}</p>`;
  const plays = playsOfBoard(board, state.data.sessions).filter((p) => p.s.id !== mySessionId);
  if (!plays.length) return '<p class="muted none-yet">No others have recorded this board yet.</p>';
  return `<p class="muted">${plays.length} other table${plays.length > 1 ? 's' : ''}</p>` + plays.map((p) => playCard(p)).join('');
}

// Short result for board cards, so "N/S vul · Made +3" fits on one line: Made exactly / Made +3 / Down 2.
function shortOutcome(d) {
  const diff = d.tricks - (d.level + 6);
  return diff > 0 ? `Made +${diff}` : diff === 0 ? 'Made exactly' : `Down ${-diff}`;
}

// Round compass for a board card: the declarer's seat shows the contract (2 Dec).
function boardCompass(d) {
  const seats = ['N', 'E', 'S', 'W'];
  if (d.passedOut) return `<div class="bcomp pass" role="img" aria-label="Passed out"><span class="bc-mid" aria-hidden="true">Passed<br>out</span></div>`;
  const res = madeClass(d);
  const label = `${contractText(d)} by ${seatName(d.declarer)}, ${res === 'made' ? 'made' : 'went down'}`;
  const contract = `${d.level}${d.strain === 'NT' ? 'NT' : suitHtml(d.strain)}${d.doubled || ''}`;
  return `<div class="bcomp ${res}" role="img" aria-label="${esc(label)}">
    ${seats.map((x) => `<span class="bc-p ${x} ${x === d.declarer ? 'bc-decl' : ''}" aria-hidden="true">${x === d.declarer ? contract : x}</span>`).join('')}</div>`;
}

function playCard({ s, d, sc }, highlight = false) {
  // Only the declaring pair's names are coloured: green if made, red if down.
  const declSide = d.passedOut ? null : sideOf(d.declarer);
  const nm = (side) => (side === declSide ? madeClass(d) : '');
  return `<div class="play res-${madeClass(d) || 'pass'} ${highlight ? 'mine' : ''}">
    ${highlight ? '<span class="pill">Your table</span>' : ''}
    <div class="pl-top2">
      <div class="pl-left">
        <p class="pl-names"><span class="tag ns">N/S</span> <span class="nm ${nm('NS')}">${esc(pairLabel(s.nsP1, s.nsP2))}</span><br><span class="tag ew">E/W</span> <span class="nm ${nm('EW')}">${esc(pairLabel(s.ewP1, s.ewP2))}</span></p>
        ${d.passedOut ? '' : `<p class="pl-res">${d.tricks} tricks · lead ${leadHtml(d)}</p>`}
      </div>
      ${boardCompass(d)}
    </div>
    <p class="muted pl-vul">${isRubber(s) ? 'Rubber · ' : ''}${esc(sc.vul ? vulShort(sc.vul) : sc.vulText)}${d.passedOut ? '' : ` · <span class="oc ${madeClass(d)}">${shortOutcome(d)}</span>`}</p>
    <div class="scores">${scorePair(sc.nsScore)}</div></div>`;
}

// =============================================================
//  Other results — every board played on a day
// =============================================================
// ---------- session picker (shown on Play, Other results and Day summary) ----------
function fmtStart(e) {
  const d = new Date(e.startedAt);
  const day = d.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  return `${day}, ${time}`;
}
function sessionPicker(labelled = true) {
  const d = state.data;
  return `${labelled ? '<label class="lbl small" for="sessPick">Session (date and start time)</label>' : ''}
    <select id="sessPick" class="input" aria-label="Session">${d.events.map((e) => `<option value="${e.id}" ${e.id === d.event.id ? 'selected' : ''}>${esc(fmtStart(e))}${e.id === d.latestId ? ' – newest' : ''}</option>`).join('')}</select>`;
}
function wireSessionPicker() {
  const el = document.getElementById('sessPick');
  if (!el) return;
  el.onchange = async () => {
    if (el.value === state.data.latestId) store.del('event');
    else store.set('event', { id: el.value, pickedAt: Date.now() });
    state.data = null;
    await render();
  };
}
const logoutButton = () => '<button class="btn ghost block logout" id="logout">Log out</button>';
const wireLogout = () => {
  document.getElementById('logout')?.addEventListener('click', () => confirmLogout());
  document.getElementById('restart')?.addEventListener('click', () => confirmRestart());
};
// "Start again": puts this phone back to a known state. Saved results and the login are kept.
const restartButton = () => '<button class="btn ghost block restart" id="restart" type="button">↺ Start again on this phone</button>';
function confirmRestart() {
  sheet(`<h2>Start again on this phone?</h2>
    <p>Use this if the app is confusing or showing the wrong table.</p>
    <ul class="small">
      <li><strong>Kept:</strong> every saved result, and you stay logged in.</li>
      <li><strong>Forgotten on this phone:</strong> which table you’re at, your names, unsaved half-entered boards, and any earlier session you picked.</li>
    </ul>
    <p>You’ll go to the Play screen, where you can set up a table or tap your table to join it again.</p>
    <button class="btn primary big block" id="restartYes">Yes, start again</button>`, (root) => {
    root.querySelector('#restartYes').onclick = async () => {
      closeSheet();
      try {
        logEvent('start_again', { screen: location.hash }); flushLog();
        Object.keys(localStorage).filter((k) => k.startsWith('chi:') && k !== 'chi:device')
          .forEach((k) => localStorage.removeItem(k));
      } catch { /* private mode */ }
      state.entry = null; state.scrollToNext = false;
      toast('Started again. Saved results are safe.');
      try { await loadDay(); } catch { /* render shows any error */ }
      go('#/play');
    };
  });
}

async function renderOthers() {
  const data = state.data;
  const boards = new Map();
  for (const s of data.sessions) for (const d of s.deals) boards.set(d.boardNum, (boards.get(d.boardNum) || 0) + 1);
  const m = mine();
  const myBoards = new Set(m ? (sessionById(m.sessionId)?.deals || []).map((d) => d.boardNum) : []);
  const list = [...boards.entries()].sort((a, b) => a[0] - b[0]);
  $app.innerHTML = shell('others', `
    <header class="top"><a href="${mine() ? `#/s/${mine().sessionId}` : '#/play'}" class="back">‹ ${mine() ? 'Back to the table' : 'Back'}</a><h1>Other results</h1>${sessionPicker()}</header>
    <p class="muted">Tap a board to compare every table’s result for that board.${playedBoards().size ? ' Boards your pair has played are <span class="played-key">gold with a ✓</span>.' : ''}</p>
    ${list.length ? `<div class="boardgrid">${(() => { const played = playedBoards(); return list.map(([b, c]) => `<a class="bcell ${played.has(b) || myBoards.has(b) ? 'mine' : ''}" href="#/board/${b}" aria-label="Board ${b}, ${c} table${c > 1 ? 's' : ''}${played.has(b) ? ', you have played it' : ''}">${played.has(b) ? '<span class="played-tick" aria-hidden="true">✓</span>' : ''}<span class="blbl">Board</span><strong>${b}</strong><span>${c} table${c > 1 ? 's' : ''}</span></a>`).join(''); })()}</div>`
      : '<div class="card"><p class="muted">No boards recorded in this session yet.</p></div>'}
    ${logoutButton()}`);
  wireSessionPicker(); wireLogout();
}

async function renderBoard(r) {
  const data = state.data;
  const board = Number(r.a);
  const m = mine();
  const plays = playsOfBoard(board, data.sessions);
  plays.sort((a, b) => (b.s.id === m?.sessionId) - (a.s.id === m?.sessionId));
  // Opened from the results-entry screen ("See previous Board Ns")? Then go back there.
  const ret = /^([0-9a-f-]{36}):([1-4])$/i.exec(r.b || '');
  const retT = /^t:([0-9a-f-]{36})$/i.exec(r.b || '');
  const retSess = (ret && sessionById(ret[1])) || (retT && sessionById(retT[1]));
  const back = retSess && ret
    ? `<a href="#/deal/${ret[1]}/${ret[2]}" class="back">‹ Return to Board ${boardNumberFor(Number(ret[2]), retSess.startBoard)}</a>`
    : retSess ? `<a href="#/s/${retSess.id}" class="back">‹ Return to the table</a>`
    : '<a href="#/others" class="back">‹ All boards</a>';
  // Arrows to step through every board that has a result this session (keeps the same return link).
  const all = [...new Set(data.sessions.flatMap((x) => x.deals.map((d) => d.boardNum)))].sort((a, b) => a - b);
  const prevB = [...all].reverse().find((b) => b < board), nextB = all.find((b) => b > board);
  const suffix = r.b ? `/${r.b}` : '';
  const arrow = (b, label, cls) => b != null
    ? `<a class="bstep ${cls}" href="#/board/${b}${suffix}" aria-label="Board ${b}">${label}</a>`
    : `<span class="bstep ${cls} off" aria-hidden="true">${label}</span>`;
  const stepper = all.length > 1 || (all.length && !all.includes(board)) ? `<nav class="boardstep" aria-label="Step through boards">
      ${arrow(prevB, `‹ Board ${prevB ?? ''}`, 'prev')}<span class="muted small">${all.includes(board) ? `${all.indexOf(board) + 1} of ${all.length}` : ''}</span>${arrow(nextB, `Board ${nextB ?? ''} ›`, 'next')}</nav>` : '';
  $app.innerHTML = shell(retSess ? 'play' : 'others', `
    <header class="top">${back}<h1>Board ${board}</h1><p class="muted">${esc(fmtStart(data.event))}${` · ${plays.length} table${plays.length === 1 ? '' : 's'}`}</p></header>
    ${stepper}
    <section class="card">${plays.length ? plays.map((p) => playCard(p, p.s.id === m?.sessionId)).join('') : '<p class="muted">Nobody has recorded this board yet.</p>'}</section>
    ${plays.length > 2 ? stepper : ''}`);
}

// =============================================================
//  Day summary
// =============================================================
async function renderDay() {
  const data = state.data;
  // N/S and E/W are ranked separately (21 Nov): each pair's points and matchpoint % count only
  // the tables where it sat that direction, and boards are only compared within a direction.
  const mpAll = dayMatchpoints(data.sessions);
  const totalsFn = dayTotalsFn(data.sessions);
  const nsRows = daySummary(data.sessions, totalsFn, mpAll, 'NS');
  const ewRows = daySummary(data.sessions, totalsFn, mpAll, 'EW');
  const rows = nsRows.length + ewRows.length ? [1] : [];
  const games = data.sessions.length;
  // Casual rubber games are listed for the organiser only, apart from the rankings.
  let rgames = [], rerr = '';
  if (state.admin) {
    try { rgames = await rubber.listGames(); } catch (e) { rerr = e.message; }
    if (route().name !== 'day') return;   // moved on while loading
  }
  // This phone's own pair: the side it is sitting at, else the names it last played as.
  const m = mine(), t = m && sessionById(m.sessionId);
  const my = t ? (m.side === 'NS' ? [t.nsP1, t.nsP2] : [t.ewP1, t.ewP2]) : store.get('prefs', {}).names;
  const myKey = my?.[0] && my?.[1] ? pairKey(my[0], my[1]) : null;
  $app.innerHTML = shell('day', `
    <header class="top"><a href="${mine() ? `#/s/${mine().sessionId}` : '#/play'}" class="back">‹ ${mine() ? 'Back to the table' : 'Back'}</a><h1>Day summary</h1>${sessionPicker()}</header>
    <details class="input explain" id="rankHelp">
      <summary>How the ranking works</summary>
      <div class="explain-body">
        <p>North / South pairs and East / West pairs are ranked <strong>separately</strong>, each with its own points and percentage. A pair that sat both ways appears in both lists, with only the tables it played in that direction.</p>
        <p>Pairs are ranked by <strong>matchpoints</strong>. On each board, your score is compared with every pair who held the same cards (same board, same direction) at the other tables: <strong>2</strong> for each one you beat, <strong>1</strong> for a tie.</p>
        <p>Each board becomes a percentage, and your figure is the average of them. <strong>50% is average.</strong></p>
        <p>A board played at only one table has nothing to compare with, so it isn’t counted (it still counts in your points).</p>
        <p>Under each pair: boards and tables played, then the <strong>total points</strong> won. Tap a pair to see each board’s points and %.</p>
        <p><strong>“2 won”</strong> (after the tables) is how many of that pair’s tables they won: all four boards played, and more points than their opponents at that table.</p>
      </div>
    </details>
    ${games ? `<details class="input explain" id="tableList">
      <summary>${games} table${games === 1 ? '' : 's'} in this session</summary>
      <div class="explain-body"><ul class="table-list">${data.sessions.map((g) => `<li><strong>${esc(pairLabel(g.nsP1, g.nsP2))}</strong> <span class="muted">(N/S)</span> v <strong>${esc(pairLabel(g.ewP1, g.ewP2))}</strong> <span class="muted">(E/W)</span><br>
        <span class="muted small">Boards ${g.startBoard}–${g.startBoard + 3} · ${g.deals.length} of 4 entered</span></li>`).join('')}</ul></div>
    </details>` : '<p class="muted">No tables in this session yet.</p>'}
    ${rows.length ? `<p class="list-hint">Pairs <span class="muted">(tap a pair to see its boards)</span></p>` : ''}
    ${rows.length ? [['NS', 'North / South', nsRows], ['EW', 'East / West', ewRows]].map(([side, title, list]) => `
      <h2 class="dir-head ${side === 'NS' ? 'ns' : 'ew'}">${title}</h2>
      ${list.length ? list.map((x) => `<a class="card rank ${x.key === myKey ? 'me' : ''}" href="#/pair/${encodeURIComponent(x.key)}/${side}" ${x.key === myKey ? 'aria-current="true"' : ''}>
        <span class="rk">${x.rank}</span>
        <span class="rn"><strong>${esc(x.label)}${x.key === myKey ? ' <span class="you-pill">You</span>' : ''}</strong>
          <span class="muted">${x.boards} board${x.boards === 1 ? '' : 's'} · ${x.games} table${x.games === 1 ? '' : 's'}${x.gamesWon ? `, ${x.gamesWon} won` : ''}</span>
          ${x.mpBoards !== x.boards ? `<span class="muted small">${x.boards - x.mpBoards} board${x.boards - x.mpBoards === 1 ? '' : 's'} not compared (no other table played ${x.boards - x.mpBoards === 1 ? 'it' : 'them'})</span>` : ''}
          <span class="muted"><strong>${x.points}</strong> points</span></span>
        <span class="rv">${x.mpPct == null ? '—' : `${x.mpPct.toFixed(1)}%`}<span class="chev" aria-hidden="true">›</span></span></a>`).join('')
        : `<div class="card"><p class="muted">No ${title} results yet.</p></div>`}`).join('')
      : `<div class="card"><p class="muted">No ${rgames.length ? 'duplicate ' : ''}results yet in this session.</p></div>`}
    ${rerr ? `<p class="err">Rubber games couldn’t be loaded: ${esc(rerr)}</p>` : rubber.daySection(rgames)}
    ${state.admin ? organiserPanel(data, rgames.length) : logoutButton()}`);
  wireSessionPicker(); wireLogout();
  if (state.admin) {
    wireOrganiser(data, rgames.length);
    rubber.wireDay(rgames, async (msg) => { toast(msg); await loadDay(); await rerenderKeepScroll(); });
  }
}

// Matchpoints for the Day summary and pair pages: Chicago tables only (rubber
// scores carry from board to board, so their boards can't be compared).
function dayMatchpoints(sessions) {
  return matchpoints(sessions, (s) => !isRubber(s));
}

// ---------- organiser (super-user) tools: only on phones logged in with the organiser code ----------
function organiserPanel(data, rubberCount) {
  const games = data.sessions;
  const what = clearWhat(games.length, rubberCount);
  return `<section class="card organiser">
    <h2>Organiser</h2>
    <p class="muted">Only phones logged in with the organiser code see this.</p>
    <button class="btn primary big block" id="newSession">Start a new session</button>
    <p class="muted small">Showing the session started ${esc(fmtStart(data.event))}${data.event.id === data.latestId ? ' (the newest)' : ''}</p>
    ${rubberPhone() ? '' : `<div class="org-row vul-switch"><span><strong>Vulnerability ${vulLocked() ? 'locked 🔒' : 'unlocked'}</strong><br>
      <span class="muted small">${vulLocked() ? 'Each board uses the vulnerability printed on it. Players can’t change it.' : 'Players can change the vulnerability on any board.'}</span></span>
      <button class="btn small-btn ${vulLocked() ? 'ghost' : 'primary'}" id="vulLockBtn">${vulLocked() ? 'Unlock' : 'Lock'}</button></div>`}
    <button class="btn ghost block" id="manageNames">Edit names…</button>
    <button class="btn ghost block" id="activityLog">Activity log…</button>
    <h3 class="org-sub">Tables in this session</h3>
    ${games.length ? `<div class="stack">${games.map((g) => `<div class="org-row">
        <span><strong>${esc(pairLabel(g.nsP1, g.nsP2))}</strong> v <strong>${esc(pairLabel(g.ewP1, g.ewP2))}</strong><br>
        <span class="muted">Boards ${g.startBoard}–${g.startBoard + 3} · ${g.deals.length} of 4 entered</span></span>
        <button class="btn danger small-btn" data-delgame="${g.id}">Delete</button></div>`).join('')}</div>`
      : '<p class="muted">No tables in this session.</p>'}
    ${what ? `<button class="btn danger big block" id="clearDay">Clear ${what} in this session</button>` : ''}
    <button class="btn ghost block" id="leaveOrg">Leave organiser mode (log out)</button>
  </section>`;
}

// "2 tables and 1 rubber game" (empty when there is nothing to clear).
function clearWhat(tables, rubberGames) {
  return [tables && `${tables} table${tables === 1 ? '' : 's'}`, rubberGames && `${rubberGames} rubber game${rubberGames === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
}

// Organiser: remove names from (or return them to) the set-up screen's suggestions.
// Game results keep their names; this only affects the suggestion list.
function namesSheet() {
  const shown = state.data.names || [], hidden = state.data.hiddenNames || [];
  const sorted = [...shown].sort((a, b) => a.localeCompare(b));
  sheet(`<div class="sheet-head"><h2>Edit names</h2><button class="btn primary" id="namesTop">Done</button></div>
    <p class="muted">These names are suggested when setting up a table. Adding or removing a name doesn’t change any results. If a removed name is used in a new game, it’s suggested again.</p>
    <form id="addNameForm" class="add-name" autocomplete="off">
      <label class="lbl" for="newName">Add a name</label>
      <div class="add-row"><input id="newName" class="input" maxlength="40" autocapitalize="words" placeholder="First name and surname" enterkeyhint="done">
        <button class="btn primary" id="addBtn" type="submit">Add</button></div>
      <p class="err small" id="addErr" role="alert"></p>
    </form>
    ${sorted.length ? `<div class="name-rows">${sorted.map((n) => `<div class="org-row"><span><strong>${esc(n)}</strong></span>
      <span class="row-btns"><button class="btn ghost small-btn" data-fix="${esc(n)}">Fix spelling</button>
      <button class="btn danger small-btn" data-hide="${esc(n)}">Remove</button></span></div>`).join('')}</div>`
      : '<p class="muted">No names yet.</p>'}
    ${hidden.length ? `<h3>Removed</h3><div class="name-rows">${hidden.map((n) => `<div class="org-row"><span class="muted">${esc(n)}</span>
      <button class="btn ghost small-btn" data-unhide="${esc(n)}">Put back</button></div>`).join('')}</div>` : ''}
    <button class="btn primary big block" id="namesDone">Done</button>`, (root) => {
    const act = async (btn, action, name) => {
      // Show straight away that the tap registered; block other taps until done.
      const hiding = action === 'hideName';
      const row = btn.closest('.org-row');
      root.querySelectorAll('button').forEach((x) => (x.disabled = true));
      row.classList.add('working');
      btn.innerHTML = `<span class="spin" aria-hidden="true"></span>${hiding ? 'Removing…' : 'Putting back…'}`;
      const scroll = root.querySelector('.sheet').scrollTop;
      try {
        await api('admin', { method: 'POST', body: { action, name } });
        // Update the lists here rather than reloading everything from the server.
        const key = name.toLowerCase();
        const d = state.data;
        if (hiding) {
          d.names = (d.names || []).filter((n) => n.toLowerCase() !== key);
          d.hiddenNames = [...(d.hiddenNames || []), name];
        } else {
          d.hiddenNames = (d.hiddenNames || []).filter((n) => n.toLowerCase() !== key);
          d.names = [name, ...(d.names || [])];
        }
        namesSheet();
        document.querySelector('#sheet .sheet').scrollTop = scroll;
        toast(hiding ? `Removed ${name}` : `Put back ${name}`);
      } catch (e) {
        toast(e.message, 'error');
        namesSheet();
      }
    };
    const f = root.querySelector('#addNameForm'), inp = root.querySelector('#newName'), err = root.querySelector('#addErr');
    inp.oninput = () => { err.textContent = ''; };
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      const name = inp.value.trim().replace(/\s+/g, ' ');
      if (!name) { err.textContent = 'Please type a name.'; return; }
      const key = name.toLowerCase();
      const d = state.data;
      if ((d.names || []).some((n) => n.toLowerCase() === key)) { err.textContent = `${name} is already in the list.`; return; }
      const btn = root.querySelector('#addBtn');
      root.querySelectorAll('button').forEach((x) => (x.disabled = true));
      btn.innerHTML = '<span class="spin" aria-hidden="true"></span>Adding…';
      try {
        await api('admin', { method: 'POST', body: { action: 'addName', name } });
        d.hiddenNames = (d.hiddenNames || []).filter((n) => n.toLowerCase() !== key);
        d.names = [name, ...(d.names || [])];
        namesSheet();
        toast(`Added ${name}`);
        document.getElementById('newName')?.focus();
      } catch (e) {
        root.querySelectorAll('button').forEach((x) => (x.disabled = false));
        btn.textContent = 'Add';
        err.textContent = e.message;
      }
    };
    root.querySelectorAll('[data-fix]').forEach((b) => (b.onclick = () => fixSpellingSheet(b.dataset.fix)));
    root.querySelectorAll('[data-hide]').forEach((b) => (b.onclick = () => act(b, 'hideName', b.dataset.hide)));
    root.querySelectorAll('[data-unhide]').forEach((b) => (b.onclick = () => act(b, 'unhideName', b.dataset.unhide)));
    const done = () => { closeSheet(); rerenderKeepScroll(); };
    root.querySelector('#namesDone').onclick = done;
    root.querySelector('#namesTop').onclick = done;
    root.querySelector('#sheetClose').remove();   // Done does the same job
  });
}

// Organiser: correct a misspelt name at every table on every day. If the
// correct spelling is already in use, the two people's scores merge.
function fixSpellingSheet(wrong) {
  const others = (state.data.names || []).filter((n) => n.toLowerCase() !== wrong.toLowerCase());
  sheet(`<div class="sheet-head"><h2>Fix spelling</h2><button class="btn ghost" id="fixBack">Back</button></div>
    <p>Change <strong>${esc(wrong)}</strong> to the correct spelling. This changes it at every table and rubber game on every day.</p>
    <p class="muted">If the correct name is already in the list, pick it: the two sets of scores are combined into one person.</p>
    <form id="fixForm" class="stack" autocomplete="off">
      <label class="lbl" for="fixTo">Correct spelling</label>
      <div class="ac"><input name="fixTo" id="fixTo" class="input" maxlength="40" autocapitalize="words" value="${esc(wrong)}"></div>
      <p class="err small" id="fixErr" role="alert"></p>
      <button class="btn primary big block" id="fixGo" type="submit">Continue</button>
    </form>`, (root) => {
    root.querySelector('#sheetClose').remove();
    root.querySelector('#fixBack').onclick = () => namesSheet();
    const f = root.querySelector('#fixForm'), inp = f.elements.fixTo, err = root.querySelector('#fixErr');
    nameSuggest(f, ['fixTo'], others);
    inp.oninput = () => { err.textContent = ''; };
    setTimeout(() => { inp.focus(); inp.select(); }, 50);
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      const to = inp.value.trim().replace(/\s+/g, ' ');
      if (!to) { err.textContent = 'Please type the correct spelling.'; return; }
      if (to === wrong) { err.textContent = 'That’s the same spelling. Change it first.'; return; }
      const btn = root.querySelector('#fixGo');
      btn.disabled = true; btn.innerHTML = '<span class="spin" aria-hidden="true"></span>Checking…';
      try {
        const { tables, games } = await api('admin', { method: 'POST', body: { action: 'renameName', from: wrong, to, dryRun: true } });
        const merge = others.some((n) => n.toLowerCase() === to.toLowerCase());
        confirmFix(wrong, to, tables, games, merge);
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Continue';
        err.textContent = e.message;
      }
    };
  });
}
function confirmFix(wrong, to, tables, games, merge) {
  sheet(`<h2>${merge ? 'Combine these names?' : 'Change this name?'}</h2>
    <p><strong>${esc(wrong)}</strong> → <strong>${esc(to)}</strong></p>
    <p>${tables || games ? `This changes <strong>${clearWhat(tables, games)}</strong> (all days).` : 'No table uses this spelling yet; only the list of names changes.'}
    ${merge ? ` ${esc(wrong)}’s scores will be added to ${esc(to)}’s in the results.` : ''}</p>
    <p class="muted">The board scores themselves don’t change. ${merge ? 'Once combined, the two can’t be separated again.' : 'You can fix the spelling again later if needed.'}</p>
    <button class="btn primary big block" id="fixYes">Yes, change ${esc(wrong)} to ${esc(to)}</button>`, (root) => {
    root.querySelector('#sheetClose').onclick = () => namesSheet();
    root.querySelector('#fixYes').onclick = async (ev) => {
      const btn = ev.currentTarget;
      root.querySelectorAll('button').forEach((x) => (x.disabled = true));
      btn.innerHTML = '<span class="spin" aria-hidden="true"></span>Changing…';
      try {
        const out = await api('admin', { method: 'POST', body: { action: 'renameName', from: wrong, to } });
        await loadDay();
        toast(`${wrong} changed to ${to}${out.tables || out.games ? ` in ${clearWhat(out.tables, out.games)}` : ''}`);
        namesSheet();
      } catch (e) {
        toast(e.message, 'error');
        namesSheet();
      }
    };
  });
}

function wireOrganiser(data, rubberCount) {
  const after = async (msg) => {
    toast(msg);
    const m = mine();
    await loadDay();
    if (m && !sessionById(m.sessionId)) store.del('my');
    rerenderKeepScroll();
  };
  $app.querySelectorAll('[data-delgame]').forEach((b) => (b.onclick = () => {
    const g = data.sessions.find((x) => x.id === b.dataset.delgame);
    sheet(`<h2>Delete this table?</h2>
      <p><strong>${esc(pairLabel(g.nsP1, g.nsP2))}</strong> v <strong>${esc(pairLabel(g.ewP1, g.ewP2))}</strong>, boards ${g.startBoard}–${g.startBoard + 3}.</p>
      <p>Its ${g.deals.length} saved board${g.deals.length === 1 ? '' : 's'} will be removed for everyone. This can’t be undone.</p>
      ${data.sessions.length === 1 && !rubberCount && data.event.id !== data.latestId ? '<p class="muted">It’s the last table in this session, so the session will also be removed from the session history.</p>' : ''}
      <button class="btn danger big block" id="yes">Yes, delete this table</button>`, (root) => {
      root.querySelector('#yes').onclick = async () => {
        closeSheet();
        try {
          const out = await api('admin', { method: 'POST', body: { action: 'deleteGame', id: g.id } });
          if (out.sessionRemoved) store.del('event');
          await after(out.sessionRemoved ? 'Table deleted · the empty session was removed from the history' : 'Table deleted');
        }
        catch (e) { toast(e.message, 'error'); }
      };
    });
  }));
  document.getElementById('clearDay')?.addEventListener('click', () => {
    const n = data.sessions.length, boards = data.sessions.reduce((t, g) => t + g.deals.length, 0);
    sheet(`<h2>Clear everything in this session?</h2>
      <p>${esc(fmtStart(data.event))}</p>
      <p>This deletes <strong>${clearWhat(n, rubberCount)}</strong>${boards ? ` (${boards} saved board${boards === 1 ? '' : 's'})` : ''} for everyone. This can’t be undone.</p>
      <p class="muted">${data.event.id === data.latestId ? 'This is the newest session, so it stays (empty) for play to carry on in.' : 'The empty session will then be removed from the session history.'}</p>
      <button class="btn danger big block" id="yes">Yes, clear everything</button>`, (root) => {
      root.querySelector('#yes').onclick = async () => {
        closeSheet();
        try {
          const out = await api('admin', { method: 'POST', body: { action: 'clearSession', eventId: data.event.id } });
          if (out.sessionRemoved) store.del('event');
          await after(`Cleared ${clearWhat(out.deletedGames, out.deletedRubber) || 'the session'}${out.sessionRemoved ? ' · the session was removed from the history' : ''}`);
        }
        catch (e) { toast(e.message, 'error'); }
      };
    });
  });
  document.getElementById('newSession').onclick = () => {
    sheet(`<h2>Start a new session?</h2>
      <p>Every phone moves to the new session and all tables start empty. Earlier sessions are kept and can still be chosen from the Session list.</p>
      <button class="btn primary big block" id="yes">Yes, start a new session</button>`, (root) => {
      root.querySelector('#yes').onclick = async () => {
        closeSheet();
        try {
          await api('admin', { method: 'POST', body: { action: 'newSession' } });
          store.del('event'); store.del('my'); store.del('lastSession');
          state.data = null;
          toast('New session started');
          await render();
        } catch (e) { toast(e.message, 'error'); }
      };
    });
  };
  document.getElementById('manageNames').onclick = () => namesSheet();
  const vulBtn = document.getElementById('vulLockBtn');   // not shown on a rubber phone
  if (vulBtn) vulBtn.onclick = async (ev) => {
    const btn = ev.currentTarget, locked = !vulLocked();
    btn.disabled = true; btn.innerHTML = `<span class="spin" aria-hidden="true"></span>${locked ? 'Locking…' : 'Unlocking…'}`;
    try {
      await api('admin', { method: 'POST', body: { action: 'setVulLock', locked } });
      state.data.settings = { ...(state.data.settings || {}), vulLocked: locked };
      toast(locked ? 'Vulnerability locked for everyone' : 'Vulnerability unlocked');
      rerenderKeepScroll();
    } catch (e) { toast(e.message, 'error'); rerenderKeepScroll(); }
  };
  document.getElementById('activityLog').onclick = () => showActivityLog();
  document.getElementById('leaveOrg').onclick = async () => {
    try { await api('login', { method: 'DELETE' }); } catch { /* ignore */ }
    store.del('my'); store.del('lastSession');
    state.admin = false; state.data = null;
    go('#/login');
  };
}

async function renderPair(r) {
  const data = state.data;
  const key = r.a;
  const mp = dayMatchpoints(data.sessions);
  // Opened from a Day summary list (#/pair/<key>/NS or /EW): the header shows that direction's rank, points and %.
  const dir = r.b === 'NS' || r.b === 'EW' ? r.b : null;
  const row = daySummary(data.sessions, dayTotalsFn(data.sessions), mp, dir).find((x) => x.key === key);
  const items = [];
  for (const s of data.sessions) {
    const side = pairKey(s.nsP1, s.nsP2) === key ? 'NS' : pairKey(s.ewP1, s.ewP2) === key ? 'EW' : null;
    if (!side) continue;
    const rub = isRubber(s) ? rubberTable(s) : null;
    const scored = s.deals.map((d) => ({ d, sc: rub ? rub.deals[d.dealNo] : scoreDeal(d, s.firstDealer) }));
    const t = rub ? rubberTotals(rub) : sessionTotals(scored.map((x) => x.sc));
    const opp = side === 'NS' ? pairLabel(s.ewP1, s.ewP2) : pairLabel(s.nsP1, s.nsP2);
    const us = side === 'NS' ? t.nsPoints : t.ewPoints, them = side === 'NS' ? t.ewPoints : t.nsPoints;
    items.push(`<section class="card">
      <div class="pl-top"><strong>v ${esc(opp)}</strong><span class="pill ${side === 'NS' ? 'ns' : 'ew'}">${short(side)}</span></div>
      <p class="muted">${t.played} of 4 boards · Won ${us} · Opponents ${them}${t.complete ? (us > them ? ' · <strong class="oc made">Won</strong>' : us < them ? ' · <strong class="oc down">Lost</strong>' : ' · All square') : ''}</p>
      <table class="mini"><tbody>${scored.map(({ d, sc }) => {
        const pts = side === 'NS' ? sc.nsPoints : sc.ewPoints;
        const bm = mp.byDeal.get(`${s.id}:${d.dealNo}`);
        const pct = bm ? (side === 'NS' ? bm.ns : bm.ew) : null;
        return `<tr><td>Bd ${d.boardNum}</td><td>${contractHtml(d)}${d.passedOut ? '' : ' ' + d.declarer}</td><td>${outcomeHtml(d, sc)}</td><td class="num ${pts ? 'pos' : 'muted'}">${pts}</td><td class="num mp" title="${bm ? `Compared with ${bm.tables - 1} other table${bm.tables === 2 ? '' : 's'}` : 'Only table to play this board'}">${pct == null ? '<span class="muted">—</span>' : `${Math.round(pct)}%`}</td></tr>`;
      }).join('')}${rub ? rub.extras.filter((x) => x.side === side).map((x) =>
        `<tr><td colspan="3">End of round: ${esc(x.why)}</td><td class="num pos">${x.points}</td></tr>`).join('') : ''}</tbody></table></section>`);
  }
  $app.innerHTML = shell('day', `
    <header class="top"><a href="#/day" class="back">‹ Day summary</a><h1>${esc(row?.label || 'Pair')}</h1>
    ${row ? `<p class="muted">${dir ? `${dir === 'NS' ? 'North / South' : 'East / West'} · ` : ''}Rank ${row.rank} ·${row.mpPct == null ? 'no boards compared' : `${row.mpPct.toFixed(1)}% matchpoints`} · ${row.points} points · ${row.boards} boards</p>
      <p class="muted small">Each board shows the points won, then the matchpoint % against pairs who held the same cards at other tables (— = no other table played it).</p>` : ''}</header>
    ${items.join('') || '<p class="muted">No boards found.</p>'}`);
}

// ---------- organiser: activity log ----------
const LOG_WORDS = {
  login: 'Logged in', login_failed: 'Wrong access code', logout: 'Logged out', table_set_up: 'Set up a table',
  table_changed: 'Changed the table', board_numbers_changed: 'Changed board numbers', board_saved: 'Saved a board',
  board_corrected: 'Corrected a board', refused: 'Refused', error: 'Server error', phone_error: 'Phone error',
  no_connection: 'No connection', screen: 'Went to', start_again: 'Start again', joined_table: 'Joined a table',
  swapped_side: 'Swapped side', stay_awake_refused: 'Phone refused to stay awake', stay_awake_not_supported: 'Phone can’t be kept awake (old browser)', asked_before_changing_other_phone: 'Asked before changing the other phone’s result',
  changed_other_phone_result: 'Chose Save my change (over the other phone’s result)', other_phone_changed_board_seen: 'Saw the other phone change this board',
  edit_older_than_saved: 'Opened an unsaved edit older than the saved board', same_result_other_phone: 'Same result as the other phone (no conflict)',
  saved_on_other_phone_shown: 'Told “Saved on another phone”', saved_again_over_other_phone: 'Chose Save again (over the other phone)',
  rubber_game_started: 'Started a rubber game', rubber_add: 'Rubber: saved a hand', rubber_edit: 'Rubber: corrected a hand',
  rubber_removeLast: 'Rubber: removed the last hand', rubber_partners: 'Rubber: changed partners', rubber_finish: 'Rubber: finished', rubber_reopen: 'Rubber: reopened',
  organiser_deleteRubber: 'Organiser: deleted a rubber game',
  kept_other_phone_result: 'Chose Cancel (kept the other phone’s result)', name_entered_twice: 'Name entered twice (stopped on the phone)', joined_instead_of_duplicate: 'Joined the table already set up', left_table: 'Left the table', stale_board_numbers_fixed: 'Board numbers caught up',
};
const screenName = (h) => {
  const [n, a, b] = String(h || '').replace(/^#\//, '').split('/');
  const t = a && sessionById(a);
  const tbl = t ? ` (${pairLabel(t.nsP1, t.nsP2)} v ${pairLabel(t.ewP1, t.ewP2)})` : '';
  return ({ play: 'Play start screen', home: 'app start', new: 'Set up a new round', edit: `Change names${tbl}`, s: `Table${tbl}`,
    deal: `Scoring deal ${b}${tbl}`, others: 'Other results', board: `Board ${a} results`, day: 'Day summary', pair: 'Pair page', login: 'Login',
    rnew: 'Set up a rubber game', rubber: 'Rubber game', rreview: 'Past games' })[n] || h;
};
function logLine(x) {
  const d = x.detail || {};
  const t = new Date(x.at || d.phoneTime).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const what = x.kind === 'screen' ? `Went to ${screenName(d.to)}` : (LOG_WORDS[x.kind] || x.kind.replace(/^organiser_/, 'Organiser: ').replace(/_/g, ' '));
  const bits = [];
  if (d.boards) bits.push(`Boards ${d.boards}`);
  if (d.ns) bits.push(`${d.ns} v ${d.ew}`);
  if (d.typed) bits.push(`typed as: ${d.typed}`);
  if (d.board) bits.push(`Board ${d.board}`);
  if (d.result) bits.push(d.result);
  if (d.nsScore != null) bits.push(d.nsScore > 0 ? `N/S +${d.nsScore}` : d.nsScore < 0 ? `E/W +${-d.nsScore}` : 'no score');
  if (d.start_board) bits.push(`first board ${d.start_board}`);
  for (const k of ['ns_p1', 'ns_p2', 'ew_p1', 'ew_p2', 'first_dealer']) if (d[k]) bits.push(d[k]);
  if (x.kind.startsWith('rubber_')) {
    if (d.players) bits.push(d.players);
    if (d.hands != null) bits.push(`${d.hands} hand${d.hands === 1 ? '' : 's'}`);
  }
  if (d.deletedRubber) bits.push(`${d.deletedRubber.players}, ${d.deletedRubber.hands.length} hands (copy kept)`);
  if (d.message) bits.push(d.message);
  if (d.call) bits.push(d.call);
  if (d.side || d.now) bits.push(d.side || d.now);
  if (d.as) bits.push(d.as);
  if (d.deletedTable) bits.push(`${d.deletedTable.ns_p1} & ${d.deletedTable.ns_p2} v ${d.deletedTable.ew_p1} & ${d.deletedTable.ew_p2}, Boards ${d.deletedTable.start_board}–${d.deletedTable.start_board + 3}, ${(d.deletedTable.chi_deals || []).length} results (copy kept)`);
  if (x.kind !== 'screen' && (d.name || d.from)) bits.push([d.from || d.name, d.to].filter(Boolean).join(' → '));
  const who = x.who || (x.device ? `phone ${x.device.slice(0, 4)}` : '—');
  const bad = ['refused', 'error', 'phone_error', 'no_connection', 'login_failed'].includes(x.kind);
  return `<li class="lg ${bad ? 'bad' : ''} ${x.kind === 'screen' ? 'nav' : ''}"><span class="lg-t">${t}</span>
    <span class="lg-w">${esc(who)}${x.role === 'admin' ? ' (organiser)' : ''}<small>${x.device ? ' · ' + esc(x.device.slice(0, 4)) : ''}</small></span>
    <span class="lg-x"><strong>${esc(what)}</strong>${bits.length ? ' · ' + esc(bits.join(' · ')) : ''}</span></li>`;
}
async function showActivityLog() {
  sheet('<h2>Activity log</h2><p class="muted">Loading…</p>');
  try {
    const out = await api(`log?event=${encodeURIComponent(curEventId())}&limit=500`);
    const all = out.entries || [];
    const draw = (root, nav) => {
      const rows = all.filter((x) => nav || x.kind !== 'screen');
      root.querySelector('#lgList').innerHTML = rows.length ? rows.map(logLine).join('') : '<li class="muted">Nothing logged yet.</li>';
    };
    sheet(`<h2>Activity log</h2>
      <p class="muted small">Newest first, for the session shown on Day summary. Each phone has a short code (e.g. ${esc(deviceId().slice(0, 4))} is this phone).</p>
      <label class="small lg-opt"><input type="checkbox" id="lgNav"> Also show every screen each phone went to</label>
      <ul class="loglist" id="lgList"></ul>`, (root) => {
      draw(root, false);
      root.querySelector('#lgNav').onchange = (ev) => draw(root, ev.target.checked);
    });
  } catch (e) { closeSheet(); toast(e.message, 'error'); }
}

// ---------- bottom sheet ----------
function sheet(html, wire) {
  closeSheet();
  const el = document.createElement('div');
  el.className = 'sheet-wrap'; el.id = 'sheet';
  el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true">${html}<button class="btn ghost block" id="sheetClose">Cancel</button></div>`;
  el.onclick = (e) => { if (e.target === el) closeSheet(); };
  document.body.appendChild(el);
  el.querySelector('#sheetClose').onclick = closeSheet;
  wire?.(el);
}
function closeSheet() { document.getElementById('sheet')?.remove(); }

function fmtDate(d) {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
}

// ---------- keep results fresh (other games' results arrive every 20s) ----------
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(() => refresh(), 20000);
async function refresh() {
  if (document.hidden || !state.data || document.getElementById('sheet')) return;
  const r = route();
  if (r.name === 'login' || r.name === 'new' || r.name === 'edit' || r.name === 'rnew') return;
  try {
    const seq = state.saveSeq;
    await loadDay();
    if (seq !== state.saveSeq) return;   // a save happened meanwhile: this data may be older
    if (r.name === 'deal') {
      const s = sessionById(r.a);
      // The other phone changed this board while this one is looking at it.
      const cur = s && state.entry && s.deals.find((d) => d.dealNo === state.entry.n);
      if (cur && !state.entry.saving && state.entry.expectedUpdatedAt !== cur.updatedAt && state.entry.sessionId === s.id) {
        const dirty = !!store.get(state.entry.draftKey);
        const what = `${contractText(cur)}${cur.passedOut ? '' : ` by ${seatName(cur.declarer)}, ${cur.tricks} tricks`}`;
        logEvent('other_phone_changed_board_seen', { sessionId: s.id, dealNo: state.entry.n, dirty });
        if (!dirty) {
          // Nothing unsaved here: just show the new result.
          toast(`The other phone has just changed this board to ${what}`);
          const y = window.scrollY; await render(); window.scrollTo(0, y); return;
        }
        if (!state.entry.warnedOther) {
          state.entry.warnedOther = true;
          toast(`The other phone has just saved this board as ${what}. Check before saving yours.`, 'error');
        }
      }
      if (s && state.entry && state.entry.shownStart !== s.startBoard) {
        // Board numbers were changed on another phone: redraw (the half-entered result is kept).
        toast(`This table is now Boards ${s.startBoard}–${s.startBoard + 3}`);
        if (!state.entry.justSaved) { const y = window.scrollY; await render(); window.scrollTo(0, y); return; }
        state.entry.shownStart = s.startBoard;
        const h = document.querySelector('.entry-head .bnum.big'); if (h) h.textContent = `Board ${boardNumberFor(Number(r.b), s.startBoard)}`;
        drawPreview(s);
      }
      const o = document.getElementById('others');
      if (s && o) o.innerHTML = state.entry?.justSaved ? othersOnBoard(boardNumberFor(Number(r.b), s.startBoard), s.id) : entryOthers(s, Number(r.b));
    } else {
      const y = window.scrollY; await render(); window.scrollTo(0, y);
    }
  } catch { /* offline — try again next time */ }
}

// ---------- keep the phone awake while the app is open ----------
// Uses the browser's Screen Wake Lock. The lock drops whenever the app is hidden
// (another app, screen off), so it is asked for again on return and on any tap.
let wakeLock = null, wakeLogged = false;
async function keepAwake() {
  if (!('wakeLock' in navigator) || document.hidden || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) {
    wakeLock = null;
    if (!wakeLogged) { wakeLogged = true; logEvent('stay_awake_refused', { message: String(e?.message || e).slice(0, 200) }); }
  }
}
if (!('wakeLock' in navigator)) logEvent('stay_awake_not_supported', { browser: navigator.userAgent.slice(0, 160) });
document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });
document.addEventListener('pointerdown', () => keepAwake(), { passive: true });
keepAwake();

// ---------- dim the screen when nobody is touching it (11 Nov) ----------
// The phone is kept awake (above), so after DIM_AFTER_MS without a touch the app
// covers the screen with near-black to save battery. A web page can't turn the
// backlight down itself; black saves a lot on OLED screens (most recent phones),
// less on older LCD ones. Tap anywhere to wake: that tap does nothing else.
const DIM_AFTER_MS = 60 * 1000;
const dimmer = document.createElement('div');
dimmer.id = 'dimmer'; dimmer.setAttribute('aria-hidden', 'true');
dimmer.innerHTML = '<span>Tap to wake</span>';
document.body.appendChild(dimmer);
let dimTimer = null;
const dimNow = () => { if (!document.hidden) dimmer.classList.add('on'); };
const undim = () => {
  clearTimeout(dimTimer);
  dimTimer = setTimeout(dimNow, DIM_AFTER_MS);
};
dimmer.addEventListener('pointerdown', (e) => {
  e.preventDefault(); e.stopPropagation();
  dimmer.classList.remove('on');
  // Keep catching taps a moment longer so the waking tap doesn't press a button underneath.
  dimmer.style.pointerEvents = 'auto';
  setTimeout(() => { dimmer.style.pointerEvents = ''; }, 450);
  undim();
});
dimmer.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
for (const ev of ['pointerdown', 'keydown', 'touchmove', 'wheel']) document.addEventListener(ev, undim, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { dimmer.classList.remove('on'); undim(); } });
undim();

// ---------- start ----------
(async () => {
  setSplash(true); $app.innerHTML = splashHtml('<p class="splash-wait">Loading…</p>');
  try {
    const { ok, admin } = await api('login');
    state.admin = !!admin;
    if (!ok) return go('#/login');
  } catch (e) {
    setSplash(false); $app.innerHTML = `<main class="screen">${errorBlock(e.message)}</main>`;
    return;
  }
  if (!location.hash || location.hash === '#/login' || location.hash === '#/play') location.hash = '#/home';
  render();
})();
