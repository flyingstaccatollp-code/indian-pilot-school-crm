// Standalone CRM server: shared sign-in, document store, Google Forms webhook, phone notifications.
// Runs on Cloudflare Workers with a D1 (SQLite) database. No other services are required.

const TEAM = ['Rahul', 'Deepak', 'Dheeraj', 'Utkarsh', 'Vamsi'];
const COLLECTIONS = new Set(['leads', 'students', 'orgs', 'forms', 'settings']);
const COURSES = ['cpl', 'atpl', 'flying', 'airline', 'tr', 'rtr'];
const SUBJ_RE = [[/nav/i, 'Air Navigation'], [/meteor/i, 'Aviation Meteorology'], [/regul/i, 'Air Regulations'], [/tech\w*\s+gen/i, 'Technical General'], [/tech\w*\s+spec/i, 'Technical Specific'], [/rtr/i, 'RTR (A)']];

let ready = false;
const cache = {};

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const rand = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const enc = s => new TextEncoder().encode(s);

async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS docs (c TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, u INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (c, id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS docs_u ON docs (u)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, name TEXT, u INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body TEXT, u INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, u INTEGER NOT NULL)'),
  ]);
  ready = true;
}
async function getMeta(env, k) {
  if (cache[k] !== undefined) return cache[k];
  const r = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first();
  if (r) cache[k] = r.v;
  return r ? r.v : null;
}
async function setMeta(env, k, v) {
  await env.DB.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, v).run();
  cache[k] = v;
}
async function metaOrCreate(env, k, make) {
  let v = await getMeta(env, k);
  if (v === null) { v = await make(); await env.DB.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').bind(k, v).run(); delete cache[k]; v = await getMeta(env, k); }
  return v;
}

/* sign-in: one shared team password, kept as a salted hash */
async function hashPw(salt, pw) { return hex(await crypto.subtle.digest('SHA-256', enc(salt + ':' + pw))); }
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc(msg)));
}
function sameText(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
async function sessionCookie(env) {
  const secret = await metaOrCreate(env, 'secret', async () => rand(32));
  const exp = Date.now() + 90 * 864e5;
  return 's=' + exp + '.' + (await hmac(secret, String(exp))) + '; Path=/; Max-Age=' + 90 * 86400 + '; HttpOnly; Secure; SameSite=Lax';
}
async function isAuthed(env, request) {
  const m = /(?:^|;\s*)s=(\d+)\.([0-9a-f]+)/.exec(request.headers.get('cookie') || '');
  if (!m || +m[1] < Date.now()) return false;
  const secret = await getMeta(env, 'secret');
  return !!secret && sameText(await hmac(secret, m[1]), m[2]);
}

/* documents */
const validId = s => /^[A-Za-z0-9_.~:@+-]{1,200}$/.test(s);
function merge(a, b) {
  for (const k in b) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object' && !Array.isArray(a[k])) merge(a[k], b[k]);
    else a[k] = b[k];
  }
  return a;
}
async function putDoc(env, c, id, data) {
  const u = Date.now();
  await env.DB.prepare('INSERT INTO docs (c, id, data, u, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(c, id) DO UPDATE SET data = excluded.data, u = excluded.u, deleted = 0').bind(c, id, JSON.stringify(data), u).run();
  return u;
}
async function getDoc(env, c, id) {
  const r = await env.DB.prepare('SELECT data FROM docs WHERE c = ? AND id = ? AND deleted = 0').bind(c, id).first();
  return r ? JSON.parse(r.data) : null;
}

/* phone notifications: Web Push without a payload; the app's service worker fetches the text */
async function vapid(env) {
  return JSON.parse(await metaOrCreate(env, 'vapid', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
    return JSON.stringify({ priv, pub });
  }));
}
async function notify(env, title, body) {
  await env.DB.prepare('INSERT INTO notices (title, body, u) VALUES (?, ?, ?)').bind(String(title).slice(0, 120), String(body || '').slice(0, 300), Date.now()).run();
  const subs = (await env.DB.prepare('SELECT endpoint FROM subs ORDER BY u DESC LIMIT 30').all()).results || [];
  if (!subs.length) return 0;
  const v = await vapid(env);
  const key = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = o => b64u(enc(JSON.stringify(o)));
  const tokens = {};
  let sent = 0;
  await Promise.all(subs.map(async s => {
    try {
      const aud = new URL(s.endpoint).origin;
      if (!tokens[aud]) {
        const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:admin@indianpilotschool.com' });
        tokens[aud] = unsigned + '.' + b64u(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(unsigned))));
      }
      const r = await fetch(s.endpoint, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', 'Content-Length': '0', Authorization: 'vapid t=' + tokens[aud] + ', k=' + v.pub } });
      if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM subs WHERE endpoint = ?').bind(s.endpoint).run();
      else if (r.ok) sent++;
    } catch (e) { /* one failed phone must not block the others */ }
  }));
  return sent;
}

/* Google Forms rows into leads or flying schools */
const phoneKey = p => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
const cell = (row, i) => i < 0 ? '' : String(row[i] == null ? '' : row[i]).trim();
const slug = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
function guessCourses(t) { const o = []; if (/cpl/i.test(t) || (/ground/i.test(t) && !/atpl/i.test(t))) o.push('cpl'); if (/atpl/i.test(t)) o.push('atpl'); if (/flying|fto|cadet/i.test(t)) o.push('flying'); if (/airline|akasa|indigo|air india|interview|crash/i.test(t)) o.push('airline'); if (/type rat|trto|\bsim/i.test(t)) o.push('tr'); if (/\brtr\b/i.test(t)) o.push('rtr'); return o; }
function guessAirline(t) { return /akasa/i.test(t) ? 'Akasa Air' : /indigo/i.test(t) ? 'IndiGo' : /air india express/i.test(t) ? 'Air India Express' : /air india/i.test(t) ? 'Air India' : ''; }
function parseTs(v) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(String(v || ''));
  if (!m) return Date.now();
  let dd = +m[1], mm = +m[2]; if (mm > 12) { const x = dd; dd = mm; mm = x; }
  const t = Date.UTC(+m[3], mm - 1, dd, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 5.5 * 3600e3; // sheet times are India time
  return isNaN(t) ? Date.now() : t;
}
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const pairs = (head, row, max) => { const a = []; head.forEach((x, i) => { const v = cell(row, i); if (i && v && a.length < max) a.push({ q: String(x).slice(0, 80), a: v.slice(0, 300) }); }); return a; };
function rowToLead(form, head, row) {
  const find = (re, not) => head.findIndex(x => re.test(x) && !(not && not.test(x)));
  const iName = find(/name/i, /fto|school|father|mother|guardian/i), iWa = find(/whats\s*app/i), iPh = find(/mobile|phone|contact/i, /whats\s*app|person/i), iEm = find(/e-?mail/i), iCity = find(/city/i), iState = find(/state/i, /city/i);
  const wa = cell(row, iWa), ph = cell(row, iPh);
  const interest = head.map((x, i) => /interested|course|applying|program/i.test(x) ? cell(row, i) : '').filter(Boolean).join(' | ');
  let courses = form.fixed ? (form.courses || []).slice() : guessCourses(interest);
  if (!courses.length) courses = (form.courses || []).slice();
  courses = courses.filter(c => COURSES.includes(c));
  let subjects = [];
  if (courses.includes('cpl') && !/complete|all (six|6)/i.test(interest)) {
    const st = head.map((x, i) => /subject/i.test(x) ? cell(row, i) : '').join(' ');
    subjects = SUBJ_RE.filter(x => x[0].test(st)).map(x => x[1]); if (subjects.length === 6) subjects = [];
  }
  const airline = courses.includes('airline') ? (guessAirline(interest) || form.airline || guessAirline(form.title || '')) : '';
  return { name: cell(row, iName).slice(0, 80), phone: (phoneKey(wa) ? wa : ph).slice(0, 24), email: cell(row, iEm).slice(0, 120), city: [cell(row, iCity), cell(row, iState)].filter(Boolean).join(', ').slice(0, 80), courses, subjects, airline, form: pairs(head, row, 24) };
}
// When a form is renamed in Google, keep its earlier names so old history lines can show the new one.
function renameForm(form, name) { if (form.title && form.title !== name) form.aka = [...new Set([...(form.aka || []), form.title])].slice(-8); form.title = name; }
async function formsList(env, list) {
  // The Google script sends the list of all forms on every run, so new forms and their share links show up by themselves.
  const now = Date.now(), stmts = [];
  const link = u => /^https:\/\//.test(String(u || '')) ? String(u).slice(0, 300) : '';
  for (const f of list.slice(0, 30)) {
    const id = String((f && f.id) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
    if (!id) continue;
    const name = String(f.name || 'Google Form').slice(0, 120), formTitle = String(f.title || '').slice(0, 160);
    let form = await getDoc(env, 'forms', id);
    if (!form) form = { mode: /fto|trto|flying club/i.test(name + ' ' + formTitle) ? (/trto/i.test(name + ' ' + formTitle) ? 'trtos' : 'clubs') : 'leads', rows: 0, lastTs: 0, courses: guessCourses(name), airline: guessAirline(name), fixed: false, foundAt: now };
    const sig = o => JSON.stringify([o.title, o.formTitle, o.url, o.editUrl, o.open, o.total]);
    const before = sig(form);
    renameForm(form, name);
    Object.assign(form, { formTitle, url: link(f.url), editUrl: link(f.editUrl), open: f.open !== false, total: Math.max(0, +f.responses || 0) });
    if (sig(form) !== before) { form.updatedAt = now; stmts.push(env.DB.prepare('INSERT INTO docs (c, id, data, u, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(c, id) DO UPDATE SET data = excluded.data, u = excluded.u, deleted = 0').bind('forms', id, JSON.stringify(form), now)); }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, changed: stmts.length });
}
async function formHook(env, body) {
  if (Array.isArray(body.forms)) return formsList(env, body.forms);
  const sheetId = String(body.sheetId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
  const head = (Array.isArray(body.headers) ? body.headers : []).map(x => String(x == null ? '' : x).trim());
  const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 25);
  if (!sheetId || !head.length) return json({ error: 'sheetId and headers are required' }, 400);
  const title = String(body.form || 'Google Form').slice(0, 120);
  let form = await getDoc(env, 'forms', sheetId);
  if (!form) form = { title, mode: head.some(x => /fto name|trto name/i.test(x)) ? (/trto/i.test(title) ? 'trtos' : 'clubs') : 'leads', rows: 0, total: 0, lastTs: 0, courses: guessCourses(title), airline: guessAirline(title), fixed: false, foundAt: Date.now() };
  renameForm(form, title);
  const added = [], stmts = [], now = Date.now();
  if (form.removed) return json({ ok: true, added: 0 });
  if (form.mode === 'leads') {
    const existing = (await env.DB.prepare("SELECT id, data FROM docs WHERE c = 'leads' AND deleted = 0").all()).results || [];
    const ids = new Set(existing.map(r => r.id)), byPhone = new Map();
    for (const r of existing) { const k = phoneKey(JSON.parse(r.data).phone); if (k && !byPhone.has(k)) byPhone.set(k, r); }
    for (const r of rows) {
      const n = +r.n, vals = Array.isArray(r.values) ? r.values : [];
      if (!(n > 1) || !vals.some(c => String(c == null ? '' : c).trim())) continue;
      const ts = parseTs(vals[0]); if (ts > (form.lastTs || 0)) form.lastTs = ts;
      const id = 'g' + sheetId.slice(0, 24) + '-' + n; if (ids.has(id)) continue;
      const d = rowToLead(form, head, vals); if (!d.name && !d.phone) continue;
      const k = phoneKey(d.phone), dup = k ? byPhone.get(k) : null;
      if (dup) {
        const old = JSON.parse(dup.data), text = 'Also filled the form: ' + title;
        if (!(old.log || []).some(x => x.text === text)) { old.log = [...(old.log || []), { t: now, by: '', text }].slice(-40); old.updatedAt = now; stmts.push(env.DB.prepare('UPDATE docs SET data = ?, u = ? WHERE c = ? AND id = ?').bind(JSON.stringify(old), now, 'leads', dup.id)); dup.data = JSON.stringify(old); }
        continue;
      }
      const lead = { ...d, source: 'Google Form', formId: sheetId, formTitle: title, status: 'new', owner: '', nextFollowUp: todayIST(), lostReason: '', studentId: '', log: [{ t: now, by: '', text: 'Came in through the form: ' + title }], createdAt: ts, updatedAt: now };
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO docs (c, id, data, u, deleted) VALUES (?, ?, ?, ?, 0)').bind('leads', id, JSON.stringify(lead), now));
      ids.add(id); if (k) byPhone.set(k, { id, data: JSON.stringify(lead) }); added.push(lead.name || lead.phone);
    }
  } else if (form.mode === 'clubs' || form.mode === 'trtos') {
    const find = (re, not) => head.findIndex(x => re.test(x) && !(not && not.test(x)));
    const iN = find(/name/i, /person/i);
    for (const r of rows) {
      const vals = Array.isArray(r.values) ? r.values : [], name = cell(vals, iN).slice(0, 100);
      if (!name || !slug(name)) continue;
      const ts = parseTs(vals[0]); if (ts > (form.lastTs || 0)) form.lastTs = ts;
      const id = 'g' + sheetId.slice(0, 24) + '-' + slug(name), info = pairs(head, vals, 30), status = cell(vals, find(/communication status|^status/i)).slice(0, 60);
      const old = await getDoc(env, 'orgs', id);
      const org = old ? { ...old, formInfo: info, status, updatedAt: now } : { type: form.mode === 'trtos' ? 'trto' : 'club', name, city: [cell(vals, find(/city/i)), cell(vals, find(/country/i))].filter(Boolean).join(', ').slice(0, 80), contact: cell(vals, find(/contact person|point of contact/i)).slice(0, 80), phone: cell(vals, find(/number|phone|mobile/i)).slice(0, 30), email: cell(vals, find(/e-?mail/i)).slice(0, 120), fleet: cell(vals, find(/fleet/i)).slice(0, 200), aircraft: 0, students: 0, notes: '', status, formInfo: info, formId: sheetId, formTitle: title, createdAt: now, updatedAt: now };
      stmts.push(env.DB.prepare('INSERT INTO docs (c, id, data, u, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(c, id) DO UPDATE SET data = excluded.data, u = excluded.u, deleted = 0').bind('orgs', id, JSON.stringify(org), now));
      if (!old) added.push(name);
    }
  }
  const maxN = rows.reduce((m, r) => Math.max(m, +r.n || 0), 0);
  form.total = Math.max(+form.total || 0, maxN - 1); form.rows = form.total; form.lastSync = now; form.updatedAt = now;
  stmts.push(env.DB.prepare('INSERT INTO docs (c, id, data, u, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(c, id) DO UPDATE SET data = excluded.data, u = excluded.u, deleted = 0').bind('forms', sheetId, JSON.stringify(form), now));
  await env.DB.batch(stmts);
  if (added.length && body.quiet !== true) {
    const what = form.mode === 'leads' ? 'lead' : 'school';
    await notify(env, added.length === 1 ? 'New ' + what + ': ' + added[0] : added.length + ' new ' + what + 's', 'From the form: ' + title);
  }
  return json({ ok: true, added: added.length });
}

async function api(request, env, url) {
  await init(env);
  const path = url.pathname.slice(5), method = request.method;
  const read = async () => { try { return await request.json(); } catch (e) { return {}; } };

  if (path === 'hook/form' && method === 'POST') {
    const key = await getMeta(env, 'hook');
    if (!key || !sameText(key, url.searchParams.get('key') || '')) return json({ error: 'wrong key' }, 403);
    return formHook(env, await read());
  }
  if (path === 'state' && method === 'GET') return json({ hasPassword: !!(await getMeta(env, 'pw')), authed: await isAuthed(env, request) });
  if (path === 'setup' && method === 'POST') {
    if (await getMeta(env, 'pw')) return json({ error: 'already set up' }, 409);
    const pw = String((await read()).password || '');
    if (pw.length < 6) return json({ error: 'Use at least 6 characters.' }, 400);
    const salt = rand(16);
    await env.DB.prepare('INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)').bind('pw', salt + ':' + (await hashPw(salt, pw))).run();
    delete cache.pw;
    if (!(await getDoc(env, 'settings', 'app'))) await putDoc(env, 'settings', 'app', { brand: 'Indian Pilot School', team: TEAM, templates: [], updatedAt: Date.now() });
    await metaOrCreate(env, 'hook', async () => rand(20));
    return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env) });
  }
  if (path === 'login' && method === 'POST') {
    const stored = await getMeta(env, 'pw'), pw = String((await read()).password || '');
    const [salt, hash] = String(stored || ':').split(':');
    if (!stored || !sameText(await hashPw(salt, pw), hash)) { await scheduler.wait(700); return json({ error: 'That password is not right.' }, 401); }
    return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env) });
  }

  if (!(await isAuthed(env, request))) return json({ error: 'sign in first' }, 401);

  if (path === 'logout' && method === 'POST') return json({ ok: true }, 200, { 'set-cookie': 's=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' });
  if (path === 'password' && method === 'POST') {
    const b = await read(), stored = await getMeta(env, 'pw'), [salt, hash] = String(stored || ':').split(':');
    if (!sameText(await hashPw(salt, String(b.old || '')), hash)) { await scheduler.wait(700); return json({ error: 'The current password is not right.' }, 401); }
    if (String(b.new || '').length < 6) return json({ error: 'Use at least 6 characters.' }, 400);
    const s2 = rand(16); await setMeta(env, 'pw', s2 + ':' + (await hashPw(s2, String(b.new))));
    await setMeta(env, 'secret', rand(32)); // signs every phone out
    return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env) });
  }
  if (path === 'sync' && method === 'GET') {
    const since = Math.max(0, +url.searchParams.get('since') || 0);
    const q = since ? env.DB.prepare('SELECT c, id, data, u, deleted FROM docs WHERE u > ? ORDER BY u LIMIT 5000').bind(since)
      : env.DB.prepare('SELECT c, id, data, u, deleted FROM docs WHERE deleted = 0 ORDER BY u LIMIT 20000');
    const rows = (await q.all()).results || [];
    return json({ now: rows.length ? rows[rows.length - 1].u : since, docs: rows.map(r => ({ c: r.c, id: r.id, u: r.u, deleted: !!r.deleted, data: r.deleted ? null : JSON.parse(r.data) })) });
  }
  const m = /^doc\/([a-z]+)\/([^/]+)$/.exec(path);
  if (m) {
    const c = m[1], id = decodeURIComponent(m[2]);
    if (!COLLECTIONS.has(c) || !validId(id)) return json({ error: 'bad path' }, 400);
    if (method === 'DELETE') {
      const u = Date.now();
      await env.DB.prepare("UPDATE docs SET deleted = 1, data = '{}', u = ? WHERE c = ? AND id = ?").bind(u, c, id).run();
      return json({ ok: true, u });
    }
    const raw = await request.text();
    if (raw.length > 250000) return json({ error: 'too large' }, 413);
    let data; try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return json({ error: 'body must be an object' }, 400);
    if (method === 'PUT') return json({ ok: true, u: await putDoc(env, c, id, data) });
    if (method === 'PATCH') {
      const old = await getDoc(env, c, id);
      if (!old) return json({ error: 'not found' }, 404);
      return json({ ok: true, u: await putDoc(env, c, id, merge(old, data)) });
    }
  }
  if (path === 'file' && method === 'POST') {
    const mime = (request.headers.get('content-type') || '').split(';')[0];
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) return json({ error: 'only images' }, 400);
    const buf = await request.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 1000000) return json({ error: 'too large' }, 413);
    const id = rand(12);
    await env.DB.prepare('INSERT INTO files (id, mime, data, u) VALUES (?, ?, ?, ?)').bind(id, mime, buf, Date.now()).run();
    return json({ id });
  }
  const fm = /^file\/([a-f0-9]{8,40})$/.exec(path);
  if (fm && method === 'GET') {
    const r = await env.DB.prepare('SELECT mime, data FROM files WHERE id = ?').bind(fm[1]).first();
    if (!r) return json({ error: 'not found' }, 404);
    return new Response(r.data instanceof ArrayBuffer ? r.data : new Uint8Array(r.data), { headers: { 'content-type': r.mime, 'cache-control': 'private, max-age=31536000, immutable' } });
  }
  if (path === 'push/key' && method === 'GET') return json({ key: (await vapid(env)).pub });
  if (path === 'push/sub' && method === 'POST') {
    const b = await read(), ep = String(b.endpoint || '');
    if (!/^https:\/\/[^\s]{10,1000}$/.test(ep)) return json({ error: 'bad endpoint' }, 400);
    await env.DB.prepare('INSERT INTO subs (endpoint, name, u) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET name = excluded.name, u = excluded.u').bind(ep, String(b.name || '').slice(0, 40), Date.now()).run();
    return json({ ok: true });
  }
  if (path === 'push/test' && method === 'POST') return json({ ok: true, sent: await notify(env, 'Notifications are working', 'You will be told when a new lead comes in.') });
  if (path === 'notice' && method === 'GET') {
    const r = await env.DB.prepare('SELECT title, body FROM notices ORDER BY id DESC LIMIT 1').first();
    return json(r || {});
  }
  if (path === 'hook/info' && method === 'GET') return json({ key: await metaOrCreate(env, 'hook', async () => rand(20)) });
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url); }
      catch (e) { console.error(e); return json({ error: 'Something went wrong on the server.' }, 500); }
    }
    return env.ASSETS.fetch(request);
  },
};
