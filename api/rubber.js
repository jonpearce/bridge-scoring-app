// Casual rubber bridge games (chi_rubber_games). Separate from the duplicate
// tables, so rankings and matchpoints never see them.
// GET   /api/rubber?event=ID   → rubber games in that session
// GET   /api/rubber?id=ID      → one game
// POST  /api/rubber { eventId, players:{N,E,S,W}, clientToken }
// PATCH /api/rubber { id, version, action, ... }
//   action: 'add' {hand} · 'edit' {index, hand} · 'removeLast'
//           'partners' {players} · 'finish' · 'reopen'
import { handler, send, readJson, requireAuth, db, HttpError, resolveEvent, cleanName, logEvent } from './_lib.js';
import { SEAT_ORDER, scoreRubberGame } from '../lib/rubber.js';
import { knownSpellings } from './sessions.js';

const UUID = /^[0-9a-f-]{36}$/i;
const toGame = (g) => ({ id: g.id, eventId: g.event_id, players: g.players, hands: g.hands || [], finished: !!g.finished, version: g.version, createdAt: g.created_at });

function cleanSeats(p) {
  const out = Object.fromEntries(SEAT_ORDER.map((k) => [k, cleanName(p?.[k])]));
  const keys = Object.values(out).map((n) => n.toLowerCase());
  if (keys.some((k) => !k)) throw new HttpError(400, 'Please enter all four player names.');
  if (new Set(keys).size !== 4) throw new HttpError(400, 'Each player needs a different name.');
  return out;
}
function cleanHand(h, seats) {
  const dealer = SEAT_ORDER.includes(h?.dealer) ? { dealer: h.dealer } : {};
  if (h?.passedOut) return { seats, ...dealer, passedOut: true };
  return { seats, ...dealer, passedOut: false, level: Number(h?.level), strain: h?.strain, doubled: h?.doubled || '', declarer: h?.declarer, tricks: Number(h?.tricks) };
}
const find = async (id) => (UUID.test(id || '') ? (await db(`chi_rubber_games?id=eq.${id}&select=*`))[0] : null);

export default handler({
  GET: async (req, res) => {
    requireAuth(req);
    const url = new URL(req.url, 'http://x');
    if (url.searchParams.get('id')) {
      const g = await find(url.searchParams.get('id'));
      if (!g) throw new HttpError(404, 'That rubber bridge game could not be found.');
      return send(res, 200, { game: toGame(g) });
    }
    const ev = await resolveEvent(url.searchParams.get('event'));
    const rows = await db(`chi_rubber_games?event_id=eq.${ev.id}&select=*&order=created_at.asc`);
    send(res, 200, { games: rows.map(toGame) });
  },

  POST: async (req, res) => {
    requireAuth(req);
    const b = await readJson(req);
    const spell = await knownSpellings();
    const players = cleanSeats(Object.fromEntries(SEAT_ORDER.map((k) => [k, spell(b.players?.[k])])));
    const token = UUID.test(b.clientToken || '') ? b.clientToken : null;
    // A double tap returns the game already made.
    const again = token && (await db(`chi_rubber_games?client_token=eq.${token}&select=*`))[0];
    if (again) return send(res, 201, { game: toGame(again) });
    const ev = await resolveEvent(b.eventId);
    const made = await db('chi_rubber_games?select=*', {
      method: 'POST', prefer: 'return=representation',
      body: { event_id: ev.id, players, hands: [], finished: false, version: 1, client_token: token },
    });
    await logEvent(req, 'rubber_game_started', { players: Object.values(players).join(', ') }, { eventId: ev.id });
    send(res, 201, { game: toGame(made[0]) });
  },

  PATCH: async (req, res) => {
    requireAuth(req);
    const b = await readJson(req);
    const g = await find(b.id);
    if (!g) throw new HttpError(404, 'That rubber bridge game could not be found.');
    const stale = () => new HttpError(409, 'Another phone has just changed this game. Check the score pad and try again.', { game: toGame(g) });
    if (Number(b.version) !== g.version) throw stale();
    let hands = (g.hands || []).slice(), players = g.players, finished = g.finished;
    if (finished && b.action !== 'reopen') throw new HttpError(409, 'This game is finished. Reopen it to change it.');
    if (b.action === 'add') hands.push(cleanHand(b.hand, players));
    else if (b.action === 'edit') {
      const i = Number(b.index);
      if (!hands[i]) throw new HttpError(400, 'That hand could not be found.');
      hands[i] = cleanHand(b.hand, hands[i].seats);
    } else if (b.action === 'removeLast') hands.pop();
    else if (b.action === 'partners') {
      if (!scoreRubberGame(hands).betweenRubbers) throw new HttpError(409, 'Partners can change once this rubber is finished.');
      const next = cleanSeats(b.players);
      const same = Object.values(next).map((n) => n.toLowerCase()).sort().join() === Object.values(players).map((n) => n.toLowerCase()).sort().join();
      if (!same) throw new HttpError(400, 'Changing partners must keep the same four players.');
      players = next;
    } else if (b.action === 'finish') finished = true;
    else if (b.action === 'reopen') finished = false;
    else throw new HttpError(400, 'Unknown action');
    // After removing hands, the seats follow the rubber still in play.
    if (b.action === 'removeLast' && !scoreRubberGame(hands).betweenRubbers) players = hands[hands.length - 1].seats;
    try { scoreRubberGame(hands, finished); } catch (e) { throw new HttpError(400, e.message); }
    const upd = await db(`chi_rubber_games?id=eq.${g.id}&version=eq.${g.version}&select=*`, {
      method: 'PATCH', prefer: 'return=representation',
      body: { hands, players, finished, version: g.version + 1, updated_at: new Date().toISOString() },
    });
    if (!upd.length) throw stale();
    await logEvent(req, `rubber_${cleanName(b.action, 20)}`, { gameId: g.id, hands: hands.length }, { eventId: g.event_id });
    send(res, 200, { game: toGame(upd[0]) });
  },
});
