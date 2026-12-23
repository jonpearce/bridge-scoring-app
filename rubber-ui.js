// Casual rubber bridge screens: set-up, playing (keypad + score pad), review.
import { scoreRubberGame } from './lib/rubber.js';
import { strainSymbol, seatName, sideOf, contractText, outcomeText } from './lib/chicago.js';

export function rubberScreens(app) {
  const { $app, esc, shell, errorBlock, api, go, toast, store, uuid, sheet, closeSheet, state, sessionPicker, wireSessionPicker, logoutButton, wireLogout } = app;
  let entry = null;   // the hand being entered: { gameId, index|null, e }

  const nkey = (n) => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const pair = (p) => p.map(esc).join(' &amp; ');
  const myIds = () => store.get('rgames', []);
  const remember = (id) => { if (!myIds().includes(id)) store.set('rgames', [...myIds(), id].slice(-50)); store.set('rgame', id); };
  const isMine = (g) => {
    if (myIds().includes(g.id)) return true;
    const names = (store.get('prefs', {}).names || []).map(nkey);
    const have = Object.values(g.players).map(nkey);
    return names.length === 2 && names.every((n) => have.includes(n));
  };
  const listGames = async () => (await api(`rubber?event=${state.data.event.id}`)).games;
  const getGame = async (id) => (await api(`rubber?id=${encodeURIComponent(id)}`)).game;

  // ---------- score pad ----------
  const sheetBid = (bid) => esc(bid).replace(/^(\d)(♣|♦|♥|♠|NT)/, (m, l, s) => `${l} ${'♣♦♥♠'.includes(s) ? `<span class="sp-suit">${s}</span>` : s}`);
  const num = (x) => `<span class="sp-n">${x.pts}${x.tag ? `<small>${esc(x.tag)}</small>` : `<small class="sp-bid">${sheetBid(x.bid)}</small>`}</span>`;
  const col = (list) => `<div class="sp-col">${list.map(num).join('')}</div>`;
  // Newest rubber on top. Between rubbers, an empty sheet shows who is now partnering whom.
  function pad(game, sc) {
    const list = sc.rubbers.slice();
    if (!list.length || (sc.betweenRubbers && !game.finished)) {
      const p = game.players;
      list.push({ no: list.length + 1, pairs: { NS: [p.N, p.S], EW: [p.E, p.W] }, above: { NS: [], EW: [] }, games: [], ended: false });
    }
    return `<section class="score-paper rpad" aria-label="Rubber score pad">${list.reverse().map((r) => `<div class="sp-sheet">
      <div class="sp-head rhead"><span>${pair(r.pairs.NS)}</span><span>${pair(r.pairs.EW)}</span></div>
      <div class="sp-above">${col(r.above.NS)}${col(r.above.EW)}</div>
      <div class="sp-below">${r.games.filter((g) => g.NS.length || g.EW.length || g.done).map((g) => `<div class="sp-game ${g.done ? 'done' : ''}">${col(g.NS)}${col(g.EW)}</div>`).join('')}</div>
      ${r.ended ? `<div class="sp-total"><span>${r.total.NS}</span><span>${r.total.EW}</span></div>` : ''}
      <div class="sp-tail" aria-hidden="true"><span></span><span></span></div>
      <p class="sp-cap">Rubber ${r.no}${r.winner ? ` — to ${pair(r.pairs[r.winner])} ${r.score}` : r.ended ? ' — unfinished' : ' — in play'}</p>
    </div>`).join('')}</section>`;
  }
  function totals(sc) {
    const list = Object.entries(sc.totals).sort((a, b) => b[1] - a[1]);
    return list.length ? `<section class="card"><h2 class="kh">Running totals</h2>${list.map(([n, p]) => `<div class="rtot"><span>${esc(n)}</span><strong>${p}</strong></div>`).join('')}</section>` : '';
  }
  function loadFont() {
    if (document.getElementById('sheetFont')) return;
    const l = document.createElement('link');
    l.id = 'sheetFont'; l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Caveat:wght@500;700&display=swap';
    document.head.appendChild(l);
  }
  function fullPad(game, sc) {
    const el = document.createElement('div');
    el.className = 'padfull'; el.id = 'sheet';   // id "sheet" pauses the 20-second refresh
    el.innerHTML = `<button class="btn big block" id="padClose">Close full screen</button>${pad(game, sc)}`;
    document.body.appendChild(el);
    el.querySelector('#padClose').onclick = () => el.remove();
  }

  // ---------- set-up ----------
  async function renderNew() {
    const names = state.data.names || [];
    const mineNames = store.get('prefs', {}).names || [];
    let games = [];
    try { games = (await listGames()).filter((g) => !g.finished); } catch (e) { $app.innerHTML = shell('play', errorBlock(e.message)); return; }
    const box = (n, label, val) => `<label class="lbl" for="${n}">${label}</label><input id="${n}" name="${n}" class="input" list="rnames" value="${esc(val || '')}" required maxlength="40" autocomplete="off" autocapitalize="words">`;
    $app.innerHTML = shell('play', `
      <header class="top"><a href="#/play" class="back">‹ Back</a><h1>Rubber bridge</h1></header>
      <form id="rf" class="stack" autocomplete="off">
        <section class="card stack">
          <p class="note"><strong>Enter the names in order around the table</strong>, clockwise, starting with whoever deals first. The app then knows who deals, and opens the bidding, each hand. Partners sit opposite (1st with 3rd, 2nd with 4th).</p>
          ${box('p1', '1st: deals first', mineNames[0])}${box('p2', '2nd: on the dealer’s left')}${box('p3', '3rd: partner of 1st', mineNames[1])}${box('p4', '4th: partner of 2nd')}
          <datalist id="rnames">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></section>
        <p class="err" id="rerr" role="alert"></p>
        <button class="btn go big block" type="submit">Start playing</button>
      </form>
      ${games.length ? `<section class="card"><h2>…or join a game already started</h2><div class="stack">${games.map((g) => `<button class="row-btn" data-rjoin="${g.id}"><span class="rb-names"><span>${pair([g.players.N, g.players.S])}</span><span>v ${pair([g.players.E, g.players.W])}</span></span><span class="pill">${g.hands.length} hand${g.hands.length === 1 ? '' : 's'}</span></button>`).join('')}</div></section>` : ''}`);
    const f = document.getElementById('rf'), token = uuid();
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = f.querySelector('[type=submit]'); btn.disabled = true;
      try {
        const { game } = await api('rubber', { method: 'POST', body: { eventId: state.data.event.id, clientToken: token,
          players: { N: f.p1.value, E: f.p2.value, S: f.p3.value, W: f.p4.value } } });
        store.set('prefs', { names: [game.players.N, game.players.S] });
        remember(game.id);
        go(`#/rubber/${game.id}`);
      } catch (e) { btn.disabled = false; document.getElementById('rerr').textContent = e.message; }
    };
    $app.querySelectorAll('[data-rjoin]').forEach((b) => (b.onclick = () => { remember(b.dataset.rjoin); go(`#/rubber/${b.dataset.rjoin}`); }));
  }

  // ---------- playing ----------
  async function renderGame(r) {
    let game;
    try { game = await getGame(r.a); } catch (e) { $app.innerHTML = shell('play', errorBlock(e.message)); return; }
    remember(game.id);
    draw(game);
  }

  const blank = () => ({ passedOut: false, level: null, strain: null, doubled: '', declarer: null, diff: 0 });
  function draw(game) {
    const sc = scoreRubberGame(game.hands, game.finished);
    // Also start afresh if the hand being corrected has been removed on another phone.
    if (entry?.gameId !== game.id || (entry.index != null && !game.hands[entry.index])) entry = { gameId: game.id, index: null, e: blank() };
    const { index } = entry, e = entry.e;
    const seats = index == null ? game.players : game.hands[index].seats;
    const vul = index == null ? sc.state.vul : sc.hands[index].vul;
    const handNo = index == null ? game.hands.length + 1 : index + 1;
    const dealerSeat = entry.dealer || (index == null ? sc.nextDealer : sc.hands[index].dealer);
    const dealer = seats[dealerSeat];
    const vulText = vul.ns && vul.ew ? 'both pairs vulnerable' : vul.ns || vul.ew ? `${[seats[vul.ns ? 'N' : 'E'], seats[vul.ns ? 'S' : 'W']].map(esc).join(' & ')} vulnerable` : 'nobody vulnerable';
    const btn = (attr, val, label, on, cls = '') => `<button type="button" class="key ${cls} ${on ? 'on' : ''}" data-${attr}="${val}" aria-pressed="${on}">${label}</button>`;
    const need = e.level ? e.level + 6 : null, tricks = need == null ? null : need + e.diff;
    const res = need == null ? 'Choose the contract first' : e.diff === 0 ? 'Made exactly' : e.diff > 0 ? `Made +${e.diff}` : `Down ${-e.diff}`;
    const ready = e.passedOut || (e.level && e.strain && e.declarer);
    const keypad = game.finished ? '' : `
      <p class="bline"><span class="bnum">Hand ${handNo}</span> <span class="muted"><button type="button" class="link dlink" data-act="dealer" aria-label="Change the dealer">${esc(dealer)}</button> deals · ${vulText}</span></p>
      ${index == null ? '' : '<p class="note">Correcting an earlier hand. <button class="link" data-act="cancel">Cancel</button></p>'}
      ${e.passedOut ? '<section class="card center"><p class="passed">Passed in</p><button class="btn" data-act="unpass">Undo, it was played</button></section>' : `
      <section class="card keys"><h2 class="kh">Contract</h2>
        <div class="grid seven">${[1, 2, 3, 4, 5, 6, 7].map((l) => btn('level', l, l, e.level === l)).join('')}</div>
        <div class="grid five">${['C', 'D', 'H', 'S', 'NT'].map((s) => btn('strain', s, s === 'NT' ? 'NT' : `<span class="suit ${s === 'H' || s === 'D' ? 'red' : ''}">${strainSymbol(s)}</span>`, e.strain === s, 'suitkey')).join('')}</div>
        <div class="grid three dbl">${[['', 'Not doubled'], ['X', 'Doubled'], ['XX', 'Redoubled']].map(([v, l]) => btn('dbl', v || 'none', l, e.doubled === v, 'small')).join('')}</div></section>
      <section class="card keys"><h2 class="kh">Who played it?</h2>
        <div class="grid two">${['N', 'E', 'S', 'W'].map((d) => btn('decl', d, esc(seats[d]), e.declarer === d, `rdecl ${sideOf(d) === 'NS' ? 'ns' : 'ew'}`)).join('')}</div></section>
      <section class="card keys"><h2 class="kh">Tricks taken</h2><div class="tricks">
        <button type="button" class="key round" data-trick="-1" aria-label="One trick fewer" ${need == null || tricks <= 0 ? 'disabled' : ''}>−</button>
        <div class="tval"><strong>${tricks ?? '—'}</strong><span>${res}</span></div>
        <button type="button" class="key round" data-trick="1" aria-label="One trick more" ${need == null || tricks >= 13 ? 'disabled' : ''}>+</button></div></section>
      `}
      <div class="ractions">${e.passedOut ? '' : '<button type="button" class="btn ghost" data-act="pass">Passed in</button>'}
      <button type="button" class="btn go" data-act="save" ${ready ? '' : 'disabled'}>${index == null ? 'Save hand' : 'Save correction'}</button></div>`;
    const between = sc.betweenRubbers && game.hands.length && !game.finished;
    $app.innerHTML = shell('play', `<div id="rg">
      ${between ? '<section class="card rbetween"><strong>Rubber finished.</strong> <button type="button" class="btn" data-act="partners">Change partners</button></section>' : ''}
      ${game.finished ? '<p class="note">This game is finished. <button class="link" data-act="reopen">Reopen it</button></p>' : ''}
      ${keypad}
      ${pad(game, sc)}
      ${sc.rubbers.length ? '<button type="button" class="btn block" data-act="full">Show score pad full screen</button>' : ''}
      ${totals(sc)}
      ${game.hands.length && !game.finished ? `<button type="button" class="btn ghost block" data-act="hands">Correct a hand…</button>
        <button type="button" class="btn block" data-act="finish">Finish for today</button>` : ''}
      </div>`);
    loadFont();

    const send = async (body) => {
      try {
        const out = await api('rubber', { method: 'PATCH', body: { id: game.id, version: game.version, ...body } });
        entry = null; closeSheet();
        const y = window.scrollY; draw(out.game); window.scrollTo(0, y);
      } catch (err) {
        closeSheet(); toast(err.message, 'error');
        if (err.body?.game) draw(err.body.game);
      }
    };
    document.getElementById('rg').onclick = (ev) => {
      const b = ev.target.closest('button'); if (!b || b.disabled) return;
      const d = b.dataset;
      if (d.level) { e.level = Number(d.level); e.diff = Math.max(-(e.level + 6), Math.min(7 - e.level, e.diff)); }
      else if (d.strain) e.strain = d.strain;
      else if (d.dbl) e.doubled = d.dbl === 'none' ? '' : d.dbl;
      else if (d.decl) e.declarer = d.decl;
      else if (d.trick) e.diff += Number(d.trick);
      else if (d.act === 'pass') e.passedOut = true;
      else if (d.act === 'unpass') e.passedOut = false;
      else if (d.act === 'cancel') entry = null;
      else if (d.act === 'dealer') return dealerSheet(seats, (seat) => { entry.dealer = seat; closeSheet(); draw(game); });
      else if (d.act === 'save') {
        b.disabled = true;
        const hand = { ...e, dealer: dealerSeat, tricks: e.level ? e.level + 6 + e.diff : null };
        return send(index == null ? { action: 'add', hand } : { action: 'edit', index, hand });
      } else if (d.act === 'reopen') return send({ action: 'reopen' });
      else if (d.act === 'full') return fullPad(game, sc);
      else if (d.act === 'partners') return partnerSheet(game, send);
      else if (d.act === 'hands') return handsSheet(game, sc, send);
      else if (d.act === 'finish') {
        return sheet(`<h2>Finish for today?</h2><p>A rubber still in play scores +300 for a game up and +100 for a part-score.</p>
          <button class="btn primary big block" id="rfin">Yes, finish</button>`, (root) => { root.querySelector('#rfin').onclick = () => send({ action: 'finish' }); });
      } else return;
      const y = window.scrollY; draw(game); window.scrollTo(0, y);
    };
  }

  function dealerSheet(seats, choose) {
    sheet(`<h2>Who is dealing this hand?</h2><p class="muted">The deal carries on round the table from them.</p>${['N', 'E', 'S', 'W'].map((s) => `<button class="btn big block" data-seat="${s}">${esc(seats[s])}</button>`).join('')}`,
      (root) => root.querySelectorAll('[data-seat]').forEach((b) => (b.onclick = () => choose(b.dataset.seat))));
  }

  function partnerSheet(game, send) {
    const p = game.players;
    // The three ways four people can pair up. Each player keeps a seat opposite their partner.
    const options = [{ N: p.N, S: p.E, E: p.S, W: p.W }, { N: p.N, S: p.W, E: p.E, W: p.S }];
    sheet(`<h2>Choose the new partners</h2><p class="muted">Then swap chairs so partners sit opposite.</p>${options.map((o, i) => `<button class="btn big block" data-opt="${i}">${pair([o.N, o.S])}<br>v ${pair([o.E, o.W])}</button>`).join('')}`,
      (root) => root.querySelectorAll('[data-opt]').forEach((b) => (b.onclick = () => send({ action: 'partners', players: options[b.dataset.opt] }))));
  }

  function handsSheet(game, sc, send) {
    const label = (h) => (h.passedOut ? 'Passed in' : `${contractText(h)} by ${esc(h.seats[h.declarer])}, ${outcomeText(h)}`);
    sheet(`<h2>Which hand?</h2><div class="stack rhands">${sc.hands.map((h, i) => `<button class="row-btn" data-hand="${i}"><span>Hand ${i + 1}: ${label(h)}</span></button>`).join('')}</div>
      <button class="btn ghost block" id="rlast">Remove the last hand</button>`, (root) => {
      root.querySelectorAll('[data-hand]').forEach((b) => (b.onclick = () => {
        const i = Number(b.dataset.hand), h = game.hands[i];
        entry = { gameId: game.id, index: i, e: { ...blank(), ...h, doubled: h.doubled || '', diff: h.passedOut ? 0 : h.tricks - h.level - 6 } };
        closeSheet(); draw(game); window.scrollTo(0, 0);
      }));
      root.querySelector('#rlast').onclick = () => send({ action: 'removeLast' });
    });
  }

  // ---------- past games: this phone's games in the chosen session ----------
  async function renderReview() {
    let games = [];
    try { games = (await listGames()).filter(isMine); } catch (e) { $app.innerHTML = shell('others', errorBlock(e.message)); return; }
    const at = (g) => new Date(g.createdAt).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
    $app.innerHTML = shell('others', `
      <header class="top"><h1>Past games</h1>${sessionPicker()}</header>
      ${games.length ? `<p class="muted">Tap a game to see its score pad.</p>${games.slice().reverse().map((g) => {
        const sc = scoreRubberGame(g.hands, g.finished);
        return `<details class="input explain rgame-row" id="rg-${g.id}">
          <summary>${at(g)} · ${pair([g.players.N, g.players.S])} v ${pair([g.players.E, g.players.W])} · ${g.hands.length} hand${g.hands.length === 1 ? '' : 's'} · ${g.finished ? 'finished' : 'in play'}</summary>
          <div class="stack">${pad(g, sc)}${totals(sc)}<a class="btn block" href="#/rubber/${g.id}">${g.finished ? 'Open this game ›' : 'Carry on playing ›'}</a></div></details>`;
      }).join('')}` : '<div class="card"><p class="muted">No rubber games for your players in this session yet.</p></div>'}
      <a class="btn ghost block" href="#/others">Duplicate board results ›</a>
      ${logoutButton()}`);
    loadFont(); wireSessionPicker(); wireLogout();
  }

  return { renderNew, renderGame, renderReview };
}
