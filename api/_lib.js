// Shared server helpers for the /api functions (not itself a route —
// Vercel ignores files in /api that start with an underscore).
import crypto from 'node:crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://jykxfndrmdbgwbdedgzg.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
const ACCESS_CODE = (process.env.ACCESS_CODE || 'golf').trim().toLowerCase();
export const TIME_ZONE = process.env.APP_TIME_ZONE || 'Australia/Melbourne';
const COOKIE = 'chi_auth';
const COOKIE_DAYS = 30;

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

// ---------- request / response ----------

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return req.body ? JSON.parse(req.body) : {};
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function handler(methods) {
  return async (req, res) => {
    try {
      const fn = methods[req.method];
      if (!fn) throw new HttpError(405, 'Method not allowed');
      if (!SERVICE_KEY) throw new HttpError(500, 'Server is not configured: SUPABASE_SERVICE_ROLE_KEY is missing in Vercel.');
      if (keyKind() === 'public') throw new HttpError(500, 'Server is not configured: SUPABASE_SERVICE_ROLE_KEY in Vercel holds the PUBLIC (anon/publishable) key. It needs the secret service_role key.');
      await fn(req, res);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      // Log refusals and failures (not "please log in"), so problems can be traced later.
      if (status !== 401 && !req.skipLog) {
        await logEvent(req, status >= 500 ? 'error' : 'refused', {
          path: (req.url || '').split('?')[0], method: req.method, status, message: e.message || String(e),
          ...(e.extra?.logDetail || {}),
        }, { sessionId: req.logSessionId });
      }
      const { logDetail, ...extra } = e.extra || {};
      send(res, status, { error: e.message || 'Something went wrong', ...extra });
    }
  };
}

// Which kind of Supabase key is configured — never reveals the key itself.
export function keyKind() {
  if (SERVICE_KEY.startsWith('sb_secret_')) return 'secret';
  if (SERVICE_KEY.startsWith('sb_publishable_')) return 'public';
  if (SERVICE_KEY.startsWith('eyJ')) {
    try {
      const role = JSON.parse(Buffer.from(SERVICE_KEY.split('.')[1], 'base64url').toString()).role;
      return role === 'service_role' ? 'secret' : 'public';
    } catch { return 'unknown'; }
  }
  return 'unknown';
}

// ---------- activity log (chi_log) ----------
// Never lets logging break or slow the app: gives up after 1.5 s, ignores failures.
const hdr = (req, k) => String(req.headers?.[k] || '');
export const deviceOf = (req) => (/^[A-Za-z0-9-]{4,64}$/.test(hdr(req, 'x-device')) ? hdr(req, 'x-device') : null);
export async function logEvent(req, kind, detail = {}, { sessionId = null, eventId = null, source = 'server', at = null } = {}) {
  const json = JSON.stringify(detail ?? {});
  let who = hdr(req, 'x-who');
  try { who = decodeURIComponent(who); } catch { /* keep raw */ }
  const row = {
    device: deviceOf(req), who: cleanName(who, 80) || null, role: authRole(req) || 'none',
    kind: cleanName(kind, 60) || 'unknown', session_id: /^[0-9a-f-]{36}$/i.test(sessionId || '') ? sessionId : null,
    event_id: /^[0-9a-f-]{36}$/i.test(eventId || '') ? eventId : null, source,
    ...(at ? { at } : {}),
    detail: json.length > 4000 ? { truncated: true, start: json.slice(0, 3800) } : JSON.parse(json),
  };
  try {
    const write = db('chi_log', { method: 'POST', body: row }).catch(() => {});   // a late failure is ignored too
    await Promise.race([write, new Promise((r) => setTimeout(r, 1500))]);
  } catch { /* the log must never get in the way */ }
}

// ---------- access code + session cookie ----------

const signingKey = () => crypto.createHash('sha256').update('chi-cookie:' + SERVICE_KEY).digest();
const sign = (s) => crypto.createHmac('sha256', signingKey()).update(s).digest('base64url');

// Organiser (super-user) code: set ADMIN_CODE in Vercel. If it is not set,
// organiser mode is switched off. It must differ from the players' code.
const ADMIN_CODE = (process.env.ADMIN_CODE || '').trim().toLowerCase();

function sameText(code, target) {
  const a = Buffer.from(String(code || '').trim().toLowerCase());
  const b = Buffer.from(target);
  return target.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 'admin' for the organiser code, 'player' for the players' code, else null. */
export function roleForCode(code) {
  if (ADMIN_CODE && ADMIN_CODE !== ACCESS_CODE && sameText(code, ADMIN_CODE)) return 'admin';
  if (sameText(code, ACCESS_CODE)) return 'player';
  return null;
}
export const codeMatches = (code) => roleForCode(code) !== null;
export const adminEnabled = () => !!ADMIN_CODE && ADMIN_CODE !== ACCESS_CODE;

export function setAuthCookie(res, role = 'player') {
  const exp = Date.now() + COOKIE_DAYS * 864e5;
  const value = `${exp}.${role}.${sign(`${exp}.${role}`)}`;
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`);
}

export function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}

/** Returns 'admin', 'player' or null. */
export function authRole(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  const parts = m[1].split('.');
  let exp, role, sig, signed;
  if (parts.length === 2) { [exp, sig] = parts; role = 'player'; signed = exp; }        // cookies issued before 13 Oct
  else if (parts.length === 3) { [exp, role, sig] = parts; signed = `${exp}.${role}`; }
  else return null;
  if (!exp || !sig || Number(exp) < Date.now() || !['player', 'admin'].includes(role)) return null;
  const good = sign(signed);
  if (!(sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good)))) return null;
  if (role === 'admin' && !adminEnabled()) return 'player';
  return role;
}
export const isAuthed = (req) => authRole(req) !== null;

export function requireAuth(req) {
  if (!isAuthed(req)) throw new HttpError(401, 'Please enter the access code.');
}

export function requireAdmin(req) {
  requireAuth(req);
  if (authRole(req) !== 'admin') throw new HttpError(403, 'Only the organiser can do this.');
}

export const DB_DOWN_MESSAGE = "Hi. I am the Flinders Bridge database. Unfortunately I am asleep right now - I'll be back later - but if you need me sooner, contact my friend Jon (jonjp@mac.com).";

// ---------- Supabase REST (server-side only, secret key never leaves here) ----------

export async function db(path, { method = 'GET', body, prefer } = {}) {
  const headers = { apikey: SERVICE_KEY, 'Content-Type': 'application/json' };
  if (SERVICE_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SERVICE_KEY}`;
  if (prefer) headers.Prefer = prefer;
  let r;
  try {
    r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new HttpError(503, DB_DOWN_MESSAGE, { dbDown: true });
  }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 200) }; }
  if (!r.ok) {
    console.error('Supabase error', r.status, data);
    if (r.status >= 500) throw new HttpError(503, DB_DOWN_MESSAGE, { dbDown: true });
    throw new HttpError(400, data?.message || 'Database error');
  }
  return data;
}

// ---------- dates ----------

export function todayLocal() {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function validDate(d) {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));
}

// ---------- playing sessions ----------
// A "session" is one row in chi_events. The organiser starts a new one and
// every table then starts empty. Phones follow the newest session unless the
// player picks an earlier one from the list.
const EVENT_COLS = 'id,play_date,name,created_at';
export const toEvent = (e) => e && { id: e.id, playDate: e.play_date, startedAt: e.created_at };
const UUID_RE = /^[0-9a-f-]{36}$/i;

export async function listEvents(limit = 40) {
  const rows = await db(`chi_events?select=${EVENT_COLS}&order=created_at.desc&limit=${limit}`);
  return rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

export async function getEvent(id) {
  if (!UUID_RE.test(id || '')) return null;
  return (await db(`chi_events?id=eq.${id}&select=${EVENT_COLS}`))[0] || null;
}

export async function createEvent() {
  const made = await db(`chi_events?select=${EVENT_COLS}`, {
    method: 'POST',
    body: { play_date: todayLocal(), name: `Session ${new Date().toISOString()}` },
    prefer: 'return=representation',
  });
  return made[0];
}

/**
 * Removes playing sessions that have no tables, so they drop out of the
 * session history. The newest session is always kept (it's the one phones
 * are on), as is `keepId` if given. Returns the ids removed.
 */
export async function pruneEmptyEvents(keepId = null) {
  const [events, used, rubber] = await Promise.all([
    db(`chi_events?select=id,created_at&order=created_at.desc`),
    db('chi_sessions?select=event_id'),
    db('chi_rubber_games?select=event_id'),
  ]);
  const busy = new Set([...used, ...rubber].map((r) => r.event_id));
  const newest = [...events].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0]?.id;
  const gone = events.filter((e) => !busy.has(e.id) && e.id !== newest && e.id !== keepId).map((e) => e.id);
  for (const id of gone) await db(`chi_events?id=eq.${id}`, { method: 'DELETE' });
  return gone;
}

/** The chosen session, else the newest one; creates the first ever session if none exist. */
export async function resolveEvent(id) {
  const chosen = id ? await getEvent(id) : null;
  if (chosen) return chosen;
  const latest = (await listEvents(1))[0];
  return latest || createEvent();
}

// ---------- shape conversion ----------

export const toDeal = (r) => ({
  dealNo: r.deal_no,
  boardNum: r.board_num,
  passedOut: r.passed_out,
  level: r.level,
  strain: r.strain,
  doubled: r.doubled,
  declarer: r.declarer,
  tricks: r.tricks,
  leadSuit: r.lead_suit,
  leadRank: r.lead_rank,
  vulNs: r.vul_ns ?? undefined,
  vulEw: r.vul_ew ?? undefined,
  nsScore: r.ns_score,
  updatedAt: r.updated_at,
  savedBy: r.saved_by || null,   // which phone last saved it
});

export const toSession = (s) => ({
  id: s.id,
  location: s.location,
  startBoard: s.start_board,
  firstDealer: s.first_dealer,
  scoring: s.scoring === 'rubber' ? 'rubber' : 'chicago',   // fixed when the table is set up
  nsP1: s.ns_p1, nsP2: s.ns_p2, ewP1: s.ew_p1, ewP2: s.ew_p2,
  createdAt: s.created_at,
  updatedAt: s.updated_at,
  deals: (s.chi_deals || []).map(toDeal).sort((a, b) => a.dealNo - b.dealNo),
});

// App-wide switches set by the organiser. Missing = default.
export async function getSettings() {
  const rows = await db('chi_settings?select=key,value');
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    vulLocked: v.vul_locked !== false,                          // locked unless the organiser has unlocked it
    scoringMode: v.scoring_mode === 'rubber' ? 'rubber' : 'chicago',   // for tables set up from now on
  };
}

export const cleanName = (s, max = 40) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
