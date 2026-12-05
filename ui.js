/* FLOWTRACK UI. Talks to FTCore; persists through the artifact database
 * (private per-user path) with a device-only fallback. */
{
const P = window.FTParser, Core = window.FTCore;
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 2) => n == null || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const money = (n, c = 'ETB') => n == null ? '—' : fmt(n) + ' ' + c;
const mask = n => { if (!n) return '—'; const d = String(n).replace(/\D/g, ''); return d.length >= 4 ? '••••' + d.slice(-4) : n; };
const today = () => Core.ymd(new Date());

/* ------------------------------------------------------------ platform */
// Website build sets window.FT_WEB = {api, sms, appUrl}. The Claude build leaves it unset.
const WEB = window.FT_WEB || null;
const SITE_URL = 'https://jotd22.github.io/flowtrack/';

/* ------------------------------------------------------------ storage */
const mem = new Map();
let backend = 'local', col = null, renderTimer = null, dirty = new Set(), flushTimer = null, flushing = false, syncErr = null;
const Store = {
  get: id => { const v = mem.get(id); return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); },
  list: p => { const o = []; for (const [k, v] of mem) if (k.startsWith(p)) o.push(v); return o; },
  put: (id, body) => { mem.set(id, JSON.parse(JSON.stringify(body))); persist(id); },
  del: id => { mem.delete(id); persist(id); }
};
function persist(id) {
  dirty.add(id);
  if (backend === 'api') { clearTimeout(flushTimer); flushTimer = setTimeout(apiFlush, 400); setSync(); return; }
  if (backend === 'local') { clearTimeout(flushTimer); flushTimer = setTimeout(saveLocal, 250); }
  else if (!flushTimer) flushTimer = setTimeout(flush, 250);
  setSync();
}
function saveLocal() {
  try { localStorage.setItem('flowtrack.docs', JSON.stringify(Object.fromEntries(mem))); dirty.clear(); syncErr = null; }
  catch (e) { syncErr = 'Could not save on this device: ' + e.message; }
  setSync();
}
async function flush() {
  flushTimer = null;
  if (flushing) { flushTimer = setTimeout(flush, 300); return; }
  flushing = true;
  const ids = [...dirty]; dirty.clear();
  const work = ids.slice();
  async function worker() {
    while (work.length) {
      const id = work.shift();
      try {
        const v = mem.get(id);
        if (v === undefined) await col.doc(id).delete(); else await col.doc(id).set(v);
        syncErr = null;
      } catch (e) {
        if (e && (e.code === 'unavailable' || e.code === 'resource_exhausted')) dirty.add(id);
        else if (e && e.code === 'quota_exceeded') { syncErr = 'Storage is full: ' + e.message + ' — export a backup and delete old original messages in Settings.'; }
        else if (e && e.code === 'revoked') { syncErr = 'Access to your saved data was withdrawn in this view.'; }
        else { syncErr = 'Save failed for ' + id + ': ' + (e && e.message || e); dirty.add(id); }
      }
      setSync();
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  flushing = false;
  if (dirty.size) flushTimer = setTimeout(flush, 1500);
  setSync();
}
function setSync() {
  const el = $('#sync'); if (!el) return;
  const pending = dirty.size + (flushing ? 1 : 0);
  el.textContent = syncErr ? '⚠ ' + syncErr : backend === 'api' ? (pending ? 'Saving ' + pending + '…' : 'Saved to your FLOWTRACK server') : backend === 'cloud' ? (pending ? 'Saving ' + pending + '…' : 'Saved to your private FLOWTRACK database') : 'Saved on this device only';
  el.style.color = syncErr ? 'var(--out)' : '';
}
window.addEventListener('beforeunload', e => { if (dirty.size && (backend === 'cloud' || backend === 'api')) { e.preventDefault(); e.returnValue = ''; } });


/* ---- website backend: FLOWTRACK API on Supabase (password login) ---- */
let apiToken = null, apiSince = null, apiFlushing = false, apiPollTimer = null, apiStatus = null;
try { apiToken = localStorage.getItem('flowtrack.token'); } catch (e) { apiToken = null; }
async function api(path, opts = {}) {
  const r = await fetch(WEB.api + path, { method: opts.method || 'GET', headers: Object.assign({ 'Content-Type': 'application/json' }, apiToken ? { Authorization: 'Bearer ' + apiToken } : {}), body: opts.body ? JSON.stringify(opts.body) : undefined });
  let j = {}; try { j = await r.json(); } catch (e) { j = {}; }
  if (r.status === 401 && j.status === 'signed_out') { signOutLocal(); throw Object.assign(new Error('Signed out'), { code: 'signed_out' }); }
  if (!r.ok && !(path === '/login' || path === '/password')) throw Object.assign(new Error(j.message || ('Server error ' + r.status)), { code: 'http_' + r.status });
  return j;
}
function signOutLocal() { apiToken = null; try { localStorage.removeItem('flowtrack.token'); } catch (e) { } showLogin(); }
async function apiFlush() {
  flushTimer = null;
  if (apiFlushing) { flushTimer = setTimeout(apiFlush, 500); return; }
  apiFlushing = true;
  const ids = [...dirty]; dirty.clear();
  try {
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const put = part.filter(id => mem.has(id)).map(id => ({ id, body: mem.get(id) }));
      const del = part.filter(id => !mem.has(id));
      try { await api('/docs', { method: 'POST', body: { put, del } }); syncErr = null; }
      catch (e) { part.forEach(id => dirty.add(id)); syncErr = e.code === 'signed_out' ? null : 'Not saved yet (' + e.message + ') — retrying.'; break; }
    }
  } finally { apiFlushing = false; }
  if (dirty.size) flushTimer = setTimeout(apiFlush, 3000);
  setSync();
}
async function apiPull() {
  try {
    const j = await api('/docs' + (apiSince ? '?since=' + encodeURIComponent(apiSince) : ''));
    let changed = false;
    (j.docs || []).forEach(d => {
      if (dirty.has(d.id)) return;
      if (d.deleted) { if (mem.has(d.id)) { mem.delete(d.id); changed = true; } }
      else { mem.set(d.id, d.body); changed = true; }
    });
    apiSince = j.now || apiSince;
    if (changed && apiSince) scheduleRender();
    return true;
  } catch (e) { if (e.code !== 'signed_out') { syncErr = 'Cannot reach the FLOWTRACK server — showing what was loaded. ' + e.message; setSync(); } return false; }
}
async function apiRefreshStatus() { try { apiStatus = await api('/status'); softStatus(); } catch (e) { } }
function startPolling() {
  if (apiPollTimer) return;
  apiPollTimer = setInterval(() => { if (document.visibilityState === 'visible') { apiPull(); apiRefreshStatus(); } }, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { apiPull(); apiRefreshStatus(); } });
}
let loginResolve = null;
function showLogin(mode) {
  const st = window.__ftAuthState || {};
  const setup = mode === 'setup' || (!st.has_password && mode !== 'login');
  document.body.classList.add('locked');
  let el = document.getElementById('login');
  if (!el) { el = document.createElement('div'); el.id = 'login'; document.body.appendChild(el); }
  el.innerHTML = `<div class="loginbox"><div class="brand" style="padding:0 0 14px"><i></i>FLOWTRACK</div>
   ${setup ? `<h1 style="font-size:26px">${st.has_password ? 'Reset your password' : 'Create your password'}</h1>
     <p class="small mut">Use your FLOWTRACK key (it starts with <code>ft_</code>) to prove it's you. It's on the Phone setup page in the Claude version, or in the link you pasted into your iPhone automation (the part after <code>k=</code>).</p>
     <form id="setupForm"><label>FLOWTRACK key</label><input name="key" autocomplete="off" required placeholder="ft_…">
     <label>New password (at least 8 characters)</label><input name="password" type="password" autocomplete="new-password" required minlength="8">
     <label>Repeat password</label><input name="password2" type="password" autocomplete="new-password" required minlength="8">
     <button class="btn pri" style="width:100%;margin-top:14px">Save password and sign in</button></form>
     ${st.has_password ? '<p class="small"><a href="#" data-act="loginMode">Back to sign in</a></p>' : ''}`
   : `<h1 style="font-size:26px">Sign in</h1><form id="loginForm"><label>Password</label><input name="password" type="password" autocomplete="current-password" required autofocus>
     <button class="btn pri" style="width:100%;margin-top:14px">Sign in</button></form>
     <p class="small"><a href="#" data-act="setupMode">Forgot password? Reset it with your FLOWTRACK key</a></p>`}
   <p class="small warn" id="loginMsg"></p></div>`;
}
function hideLogin() { document.body.classList.remove('locked'); const el = document.getElementById('login'); if (el) el.remove(); }
async function webLogin(password) {
  const r = await api('/login', { method: 'POST', body: { password } });
  if (r.status === 'ok') { apiToken = r.token; try { localStorage.setItem('flowtrack.token', apiToken); } catch (e) { } return true; }
  $('#loginMsg').textContent = r.status === 'locked' ? 'Too many wrong attempts. Try again in 15 minutes.' : r.status === 'no_password' ? 'No password yet — create one.' : 'Wrong password.';
  return false;
}
async function afterLogin() {
  hideLogin();
  mem.clear(); apiSince = null;
  $('#main').innerHTML = '<div class="empty"><p class="mut">Loading your ledger…</p></div>';
  await apiPull();
  backend = 'api';
  api('/process', { method: 'POST' }).then(() => setTimeout(apiPull, 800)).catch(() => {});
  apiRefreshStatus(); startPolling();
  if (loginResolve) { const f = loginResolve; loginResolve = null; f(); } else { applyTheme(); render(); }
}
async function initWeb() {
  try { window.__ftAuthState = await api('/state'); } catch (e) { window.__ftAuthState = {}; }
  if (apiToken) {
    backend = 'api';
    if (await apiPull()) { api('/process', { method: 'POST' }).then(() => setTimeout(apiPull, 800)).catch(() => {}); apiRefreshStatus(); startPolling(); return; }
    if (apiToken) return; // server unreachable but signed in: show what we have (nothing) with the error banner
  }
  await new Promise(res => { loginResolve = res; showLogin(); });
}

async function initStorage() {
  if (WEB) { await initWeb(); return; }
  let db = null, user = null, id = null;
  try {
    if (window.claude && window.claude.use) {
      [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
      if (user) id = await user.id();
    }
  } catch (e) { db = null; }
  if (db && id) {
    col = db.collection('data/users/' + id);
    const ok = await new Promise(res => {
      let first = true;
      const timer = setTimeout(() => { if (first) { first = false; res(false); } }, 12000);
      col.onSnapshot(snap => {
        if (first) {
          first = false; clearTimeout(timer);
          snap.docs.forEach(d => mem.set(d.id, JSON.parse(JSON.stringify(d.data()))));
          res(true);
        } else {
          let changed = false;
          snap.docChanges().forEach(ch => {
            if (dirty.has(ch.doc.id)) return;
            if (ch.type === 'removed') mem.delete(ch.doc.id); else mem.set(ch.doc.id, JSON.parse(JSON.stringify(ch.doc.data())));
            changed = true;
          });
          if (changed) scheduleRender();
        }
      }, err => { syncErr = 'Live sync stopped (' + err.code + '). Reload to reconnect.'; setSync(); if (first) { first = false; clearTimeout(timer); res(false); } });
    });
    if (ok) { backend = 'cloud'; return; }
  }
  backend = 'local';
  try { const raw = localStorage.getItem('flowtrack.docs'); if (raw) Object.entries(JSON.parse(raw)).forEach(([k, v]) => mem.set(k, v)); } catch (e) { }
}

/* ------------------------------------------------------------ core + UI state */
let bulk = false;
const core = new Core(Store, { onNotify: n => { if (!bulk) toast(n.text); } });
const ui = { period: 'month', from: '', to: '', txq: '', txDir: '', txAcct: '', txCat: '', txStatus: '', txSort: 'date-desc', txPage: 0, preview: [], chat: [], reportPeriod: 'month', confirmDel: null };
let downloads = null;

const ROUTES = [
  ['dashboard', 'Dashboard', '◧'], ['add', 'Add SMS', '+'], ['review', 'Needs review', '!'], ['transactions', 'Transactions', '≡'],
  ['accounts', 'Accounts', '▤'], ['income', 'Income', '↓'], ['expenses', 'Expenses', '↑'], ['categories', 'Categories', '◇'],
  ['contacts', 'Contacts', '☺'], ['reports', 'Reports', '▦'], ['assistant', 'AI assistant', '?'], ['alerts', 'Notifications', '◔'],
  ['phone', 'Phone setup', '▯'], ['collection', 'Integrations', '⇄'], ['prefs', 'Settings', '⚙']
];
const route = () => { const h = location.hash.replace('#', ''); return ROUTES.some(r => r[0] === h) || h === 'more' ? h : 'dashboard'; };

function nav() {
  const r = route(), rq = core.reviewQueue().length, unread = core.notifs().filter(n => !n.read).length;
  const badge = id => id === 'review' && rq ? `<span class="badge">${rq}</span>` : id === 'alerts' && unread ? `<span class="badge">${unread}</span>` : '';
  $('#nav').innerHTML = ROUTES.map(([id, label]) => `<a href="#${id}" class="${r === id ? 'on' : ''}">${label}${badge(id)}</a>`).join('');
  const tabs = [['dashboard', 'Home', '◧'], ['transactions', 'Ledger', '≡'], ['add', 'Add', '+'], ['review', 'Review', '!'], ['more', 'More', '⋯']];
  $('#tabbar').innerHTML = tabs.map(([id, l, ic]) => `<a href="#${id}" class="${r === id ? 'on' : ''} ${id === 'add' ? 'add' : ''}"><span class="ic">${ic}</span>${l}${badge(id)}</a>`).join('');
}

function toast(msg, ms = 3800) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function scheduleRender() { clearTimeout(renderTimer); renderTimer = setTimeout(render, 30); }

function applyTheme() {
  const th = core.settings().theme;
  const de = document.documentElement;
  if (th === 'light' || th === 'dark') { de.setAttribute('data-theme', th); de.dataset.ftSet = '1'; }
  else if (de.dataset.ftSet) { de.removeAttribute('data-theme'); delete de.dataset.ftSet; }
}

/* ------------------------------------------------------------ shared bits */
const acctName = id => (core.account(id) || {}).name || '—';
function sides(t) {
  const who = core.contactName(t), ac = acctName(t.accountId);
  return t.direction === 'in' ? [who, ac] : [ac, who];
}
function amtCell(t) {
  const sign = t.direction === 'in' ? '+' : t.direction === 'out' ? '−' : '';
  const cls = t.type === 'transfer' ? '' : t.direction === 'in' ? 'in' : 'out';
  return `<span class="${cls}">${t.amount == null ? '<span class="warn">amount missing</span>' : sign + fmt(t.amount)}</span>`;
}
function statusTag(t) {
  if (t.type === 'transfer') return '<span class="tag tr">Transfer</span>';
  return core.needsReview(t) ? '<span class="tag rv">Review</span>' : '<span class="tag ok">Recorded</span>';
}
function txRow(t) {
  const [from, to] = sides(t);
  const who = t.direction === 'in' ? from : to;
  return `<div class="tx" data-act="open" data-id="${esc(t.id)}">
    <div><div class="who">${esc(who)}</div><div class="meta">${esc(t.date || '')} ${esc((t.time || '').slice(0, 5))} · ${esc(acctName(t.accountId))} · ${esc(t.category || 'Uncategorised')}</div></div>
    <div><div class="amt">${amtCell(t)}</div><div class="meta" style="text-align:right">${statusTag(t)}${t.chargesTotal ? ' <span class="small">+' + fmt(t.chargesTotal) + ' fees</span>' : ''}</div></div></div>`;
}
function bars(rows, cls = '', cur = 'ETB', limit = 8) {
  if (!rows.length) return '<p class="mut small">Nothing recorded for this period.</p>';
  const max = Math.max(...rows.map(r => Math.abs(r.value))) || 1;
  return '<div class="bars">' + rows.slice(0, limit).map(r => `<div class="b"><span class="lb" title="${esc(r.key)}">${esc(r.label || r.key)}</span><span class="t"><i class="${cls}" style="width:${Math.max(2, Math.abs(r.value) / max * 100)}%"></i></span><span class="num">${fmt(r.value)}</span></div>`).join('') + '</div>';
}
function periodChips(key = 'period') {
  const opts = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['month', 'This month'], ['lastmonth', 'Last month'], ['3months', '3 months'], ['year', 'This year'], ['all', 'All'], ['custom', 'Custom']];
  const cur = ui[key];
  return `<div class="chips">${opts.map(([k, l]) => `<button class="chip ${cur === k ? 'on' : ''}" data-act="period" data-key="${key}" data-v="${k}">${l}</button>`).join('')}</div>
   ${cur === 'custom' ? `<div class="f2" style="max-width:420px"><div><label>From</label><input type="date" data-bind="from" value="${esc(ui.from)}"></div><div><label>To</label><input type="date" data-bind="to" value="${esc(ui.to)}"></div></div>` : ''}`;
}
const range = key => core.period(ui[key], ui.from, ui.to);
function catOptions(dir, sel) {
  const c = core.categories(), list = dir === 'in' ? c.income : dir === 'out' ? c.expense : c.income.concat(c.expense);
  return `<option value="">Choose category…</option>` + list.map(x => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');
}


/* ------------------------------------------------------------ cloud SMS inbox (Supabase) */
const SB = { server: 'Supabase', project: 'baupteqnoydfgxpdfjtu', endpoint: 'https://baupteqnoydfgxpdfjtu.supabase.co/functions/v1/flowtrack-ingest' };
let mcp = null, syncing = false, autoSync = true, newKey = null, keyBusy = false;
const inbox = { status: 'idle', at: null, got: 0, code: null, msg: null };
function sqlRows(payload) {
  // The Supabase connector's reply can arrive as an array, {result: array},
  // {result: "text with <untrusted-data-…>[json]</untrusted-data-…>"}, or that text alone.
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.result)) return payload.result;
  const txt = typeof payload === 'string' ? payload : payload && typeof payload.result === 'string' ? payload.result : JSON.stringify(payload == null ? '' : payload);
  const m = /<untrusted-data-[^>]+>\s*([\s\S]*?)\s*<\/untrusted-data/.exec(txt);
  const inner = m ? m[1] : txt;
  try {
    const v = JSON.parse(inner);
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.result)) return v.result;
    if (v && typeof v.result === 'string' && v.result !== txt) return sqlRows(v.result);
  } catch (e) { /* fall through */ }
  const a = inner.indexOf('['), b = inner.lastIndexOf(']');
  if (a >= 0 && b > a) {
    const s = inner.slice(a, b + 1);
    try { return JSON.parse(s); } catch (e) { /* maybe escaped */ }
    try { return JSON.parse(JSON.parse('"' + s + '"')); } catch (e) { /* give up */ }
  }
  throw Object.assign(new Error('Unexpected reply from Supabase: ' + String(txt).slice(0, 160)), { code: 'parse' });
}
const replyOf = r => r && r.payload !== undefined ? r.payload : r && r.structuredContent !== undefined ? r.structuredContent : r && r.content && r.content[0] && r.content[0].text;
const sqlRaw = q => mcp.callTool(SB.server, 'execute_sql', { project_id: SB.project, query: q }, { cache: false });
const sql = q => sqlRaw(q).then(r => sqlRows(replyOf(r)));
async function syncInbox(manual) {
  if (!mcp) { if (manual) toast('The Supabase connection is not available in this view.'); return; }
  if (syncing || (!manual && !autoSync)) return;
  syncing = true; inbox.status = 'syncing'; softStatus();
  try {
    const rows = await sql('select id, body, sender, device_time, received_at from flowtrack.sms_inbox where imported_at is null order by id limit 200');
    let summary = 'No new messages.';
    if (rows.length) {
      const block = rows.map(x => '@@ ' + (x.device_time || x.received_at) + '\n' + String(x.body)).join('\n---\n');
      const res = saveMessages(block, 'shortcut-live');
      const ids = rows.map(x => Number(x.id)).filter(Number.isInteger);
      if (ids.length) await sql('update flowtrack.sms_inbox set imported_at = now() where id in (' + ids.join(',') + ')');
      summary = res.added.length + ' new, ' + res.duplicates.length + ' already recorded';
    } else if (manual) toast('Inbox checked: no new messages.');
    Object.assign(inbox, { status: 'ok', at: new Date().toISOString(), got: rows.length, code: null, msg: summary });
    autoSync = true;
  } catch (e) {
    const code = (e && e.code) || 'error';
    const help = {
      server_not_connected: 'Supabase is not connected to your Claude account. Add it in claude.ai Settings → Connectors.',
      needs_reauth: 'Your Supabase connection expired. Reconnect it in claude.ai Settings → Connectors.',
      approval_required: 'FLOWTRACK needs your permission to read your SMS inbox. Tap "Sync now" and choose Allow.',
      not_in_manifest: 'Access to Supabase was declined for FLOWTRACK. Tap "Sync now" to be asked again.',
      selection_required: 'You have more than one Supabase connection. Choose one when Claude asks.',
      blocked_by_policy: 'Your organisation blocks this Supabase tool.',
      tool_error: 'Supabase reported an error: ' + (e.message || ''),
      server_unavailable: 'Supabase did not answer. It will retry automatically.'
    }[code] || ('Sync failed (' + code + '). ' + (e && e.message || ''));
    Object.assign(inbox, { status: 'error', code, msg: help });
    autoSync = !!(e && e.retryable);
  }
  syncing = false; render();
}
async function rotateKey() {
  if (WEB) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const key = 'ft_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    keyBusy = true; render();
    try {
      const r = await api('/key', { method: 'POST', body: { key } });
      if (r.status !== 'ok') throw new Error(r.status);
      core.saveSettings({ ingestKey: key, ingestKeyAt: new Date().toISOString() }); newKey = key;
      toast('New key created. Update the link in each iPhone automation.', 6000);
    } catch (e) { toast('Could not create the key: ' + e.message); }
    keyBusy = false; render(); return;
  }
  if (!mcp) return toast('Open FLOWTRACK inside Claude to create a key.');
  // The key is generated here and saved first; Supabase only ever stores its hash.
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const key = 'ft_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  const prev = core.settings().ingestKey || null;
  core.saveSettings({ ingestKey: key, ingestKeyAt: new Date().toISOString(), ingestKeyPending: true, ingestKeyPrev: prev });
  newKey = key; keyBusy = true; render();
  try {
    await sqlRaw("with rev as (update flowtrack.ingest_tokens set revoked_at = now() where revoked_at is null returning 1) insert into flowtrack.ingest_tokens (token_hash, label) select encode(extensions.digest('" + key + "', 'sha256'), 'hex'), 'iPhone Shortcut' where (select count(*) from rev) >= 0");
    let ok = true;
    try { const v = await sql("select count(*)::int as n from flowtrack.ingest_tokens where revoked_at is null and token_hash = encode(extensions.digest('" + key + "', 'sha256'), 'hex')"); ok = !v[0] || Number(v[0].n) === 1; } catch (e) { /* the write already succeeded */ }
    if (!ok) throw new Error('the key was not found after saving');
    core.saveSettings({ ingestKeyPending: false });
    toast('Key created. Copy it into your Shortcut.');
  } catch (e) {
    const code = e && e.code;
    const why = code === 'approval_required' || code === 'not_in_manifest' ? 'FLOWTRACK needs permission to use Supabase — tap the button again and choose Allow.'
      : code === 'server_not_connected' || code === 'needs_reauth' ? 'Reconnect Supabase in claude.ai Settings → Connectors, then try again.'
      : 'Supabase said: ' + ((e && e.message) || e);
    core.saveSettings({ ingestKey: prev, ingestKeyPending: false });
    newKey = null;
    toast('Could not create the key. ' + why, 8000);
  }
  keyBusy = false; render();
}
function softStatus() { const el = document.getElementById('inboxStatus'); if (el) el.innerHTML = inboxLine(); }
function inboxLine() {
  if (WEB) {
    const s = apiStatus;
    if (!s) return 'Live iPhone inbox: recorded automatically as messages arrive.';
    return `Live iPhone inbox: recorded automatically · ${s.received_total || 0} received${s.last_received ? ', last ' + esc(new Date(s.last_received).toLocaleString()) : ''}${Number(s.pending) ? ` · <span class="warn">${s.pending} waiting</span> <button class="btn sm" data-act="processNow">Record now</button>` : ''}`;
  }
  if (!mcp) return '<span class="mut">Live iPhone inbox: open FLOWTRACK inside Claude to sync.</span>';
  if (inbox.status === 'syncing') return 'Checking your iPhone inbox…';
  if (inbox.status === 'error') return `<span class="warn">${esc(inbox.msg)}</span> <button class="btn sm" data-act="syncNow">Sync now</button>`;
  return `Live iPhone inbox: ${inbox.at ? 'checked ' + esc(new Date(inbox.at).toLocaleTimeString()) + ' · ' + esc(inbox.msg) : 'not checked yet'} <button class="btn sm" data-act="syncNow">Sync now</button>`;
}

/* ------------------------------------------------------------ pages */
const PAGES = {};

PAGES.dashboard = () => {
  const all = core.txs();
  if (!all.length) return `<div class="top"><h1>Your money, recorded for you</h1></div>
    <div class="card empty"><h2>Start with one SMS</h2><p class="mut">Copy a CBE or telebirr transaction message and paste it here. FLOWTRACK reads the amount, fees, sender, recipient and balance for you.</p>
    <div class="row" style="justify-content:center"><a class="btn y" href="#add">Paste a transaction SMS</a><a class="btn" href="#phone">Set up iPhone auto-capture</a></div></div>`;
  const rg = range('period'), inP = core.inRange(all, rg), sum = core.summarize(inP), s = sum.ETB || core.summarize([]).ETB || { income: 0, expenses: 0, net: 0, charges: 0, expensePrincipal: 0, countIn: 0, countOut: 0 };
  const accts = core.accounts().filter(a => a.owned !== false);
  const balByCur = {};
  accts.forEach(a => { const b = core.accountBalance(a), v = b.reported != null ? b.reported : b.calculated; if (v != null) balByCur[a.currency] = (balByCur[a.currency] || 0) + v; });
  const rq = core.reviewQueue();
  const months = core.monthly(6), mx = Math.max(1, ...months.flatMap(m => [m.income, m.expenses]));
  const others = Object.keys(sum).filter(c => c !== 'ETB');
  const contactsOut = core.groupBy(inP.filter(t => core.isExpense(t)), t => core.contactName(t), t => t.amount);
  const contactsIn = core.groupBy(inP.filter(t => core.isIncome(t)), t => core.contactName(t), t => t.amount);
  const rec = core.recurringPayments();
  const lastRaw = core.raws().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
  return `<div class="top"><h1>Dashboard</h1><a class="btn y" href="#add">+ Add SMS</a></div>
  ${(core.settings().lastImport || {})['shortcut-live'] ? '' : '<a class="banner w" style="display:block;text-decoration:none" href="#phone"><b>Finish setup on your iPhone</b> so bank messages arrive automatically — tap for the 5-minute guide.</a>'}
  <div class="banner" id="inboxStatus">${inboxLine()}</div>
  ${periodChips('period')}
  <div style="height:10px"></div>
  ${(() => { const mm = core.balanceMismatches(); return mm.length ? `<a class="banner w" style="display:block;text-decoration:none" href="#accounts"><b>Balance check: ${mm.map(x => esc(x.account.name) + ' is ' + fmt(Math.abs(x.b.diff)) + (x.b.diff > 0 ? ' below' : ' above') + ' the bank').join(' · ')}</b> — tap to find and fix it.</a>` : ''; })()}
  ${rq.length ? `<a class="banner w" style="display:block;text-decoration:none" href="#review"><b>${rq.length} transaction${rq.length > 1 ? 's' : ''} need${rq.length > 1 ? '' : 's'} your review</b> — tap to resolve.</a>` : ''}
  <div class="hero"><div><div class="lbl">Net cash flow · income − expenses</div><div class="big">${s.net < 0 ? '−' : ''}${fmt(Math.abs(s.net))} <span style="font-size:.45em">ETB</span></div></div>
   <div class="lbl">Internal transfers excluded · bank charges included${s.unresolvedCount ? ` · ${s.unresolvedCount} with missing amount not counted` : ''}</div></div>
  <div class="kpis">
   <div class="kpi"><span>Income</span><b class="in">${fmt(s.income)}</b><span>${s.countIn} incoming</span></div>
   <div class="kpi"><span>Expenses</span><b class="out">${fmt(s.expenses)}</b><span>incl. ${fmt(s.charges)} charges</span></div>
   <div class="kpi"><span>Account balances</span><b>${Object.keys(balByCur).length ? Object.entries(balByCur).map(([c, v]) => fmt(v) + ' ' + c).join(' · ') : '—'}</b><span>${accts.length} account${accts.length === 1 ? '' : 's'}</span></div>
   <div class="kpi"><span>Transactions</span><b>${s.countIn + s.countOut}</b><span>${s.countIn} in · ${s.countOut} out</span></div>
   <div class="kpi"><span>Unreviewed</span><b class="${rq.length ? 'warn' : ''}">${rq.length}</b><span>${lastRaw ? 'last SMS ' + esc(new Date(lastRaw.createdAt).toLocaleString()) : 'no SMS yet'}</span></div>
  </div>
  ${others.length ? `<div class="banner">Other currencies kept separate (never combined without an exchange rate): ${others.map(c => `${esc(c)} income ${fmt(sum[c].income)} / expenses ${fmt(sum[c].expenses)}`).join(' · ')}</div>` : ''}
  <div class="grid">
   <div class="card"><h2>Income vs expenses · 6 months</h2><div class="legend"><span><i style="background:var(--in)"></i>Income</span><span><i style="background:var(--out)"></i>Expenses</span></div>
    <div class="cols">${months.map(m => `<div class="m" title="${m.month}: income ${fmt(m.income)}, expenses ${fmt(m.expenses)}"><div class="pair"><i style="height:${m.income / mx * 100}%;background:var(--in)"></i><i style="height:${m.expenses / mx * 100}%;background:var(--out)"></i></div><small>${m.month.slice(5)}/${m.month.slice(2, 4)}</small></div>`).join('')}</div>
    <div class="small mut" style="margin-top:6px">Net this period: ${money(s.net)} · monthly cash flow ${months.map(m => fmt(m.net, 0)).join(' → ')}</div></div>
   <div class="card"><h2>Where the money went</h2>${bars(core.expenseByCategory(inP), 'o')}</div>
   <div class="card"><h2>Where it came from</h2>${bars(core.incomeByCategory(inP), 'g')}</div>
   <div class="card"><h2>Account balances</h2>${bars(accts.map(a => { const b = core.accountBalance(a); return { key: a.name, value: b.reported != null ? b.reported : (b.calculated || 0) }; }))}</div>
   <div class="card"><h2>Top recipients</h2>${bars(contactsOut, 'o', 'ETB', 6)}</div>
   <div class="card"><h2>Top senders</h2>${bars(contactsIn, 'g', 'ETB', 6)}</div>
   <div class="card"><h2>Recurring payments</h2>${rec.length ? rec.slice(0, 6).map(r => `<div class="tx" style="cursor:default"><div><div class="who">${esc(r.name)}</div><div class="meta">${r.count} payments over ${r.months} months · last ${esc(r.last)}</div></div><div class="amt">~${fmt(r.average)}</div></div>`).join('') : '<p class="mut small">Payments to the same contact in two or more months will show here.</p>'}</div>
   <div class="card"><h2>Recent transactions</h2>${all.sort((a, b) => ((b.date || '') + (b.time || '')).localeCompare((a.date || '') + (a.time || ''))).slice(0, 8).map(txRow).join('')}<a class="btn sm" href="#transactions" style="margin-top:8px">All transactions</a></div>
  </div>`;
};

PAGES.more = () => `<div class="top"><h1>More</h1></div><div class="card">${ROUTES.map(([id, l]) => `<a href="#${id}" class="tx" style="text-decoration:none"><div class="who">${l}</div><div class="amt mut">›</div></a>`).join('')}</div><div class="sync" id="sync2"></div>`;

/* --- add / paste --- */
PAGES.add = () => {
  const accts = core.accounts();
  return `<div class="top"><h1>Add transactions</h1></div>
  <div class="card"><h2>Paste transaction SMS</h2>
   <p class="mut small" style="margin-top:0">On iPhone: in Messages, press and hold the bank message → <b>Copy</b>, then tap the box below → <b>Paste</b>. You can paste several messages at once, separated by a blank line.</p>
   <textarea id="smsBox" placeholder="Paste a CBE, telebirr or other bank message here…">${esc(ui.draft || '')}</textarea>
   <div class="row" style="margin-top:10px"><button class="btn pri" data-act="saveSms" ${ui.preview.length ? '' : 'disabled'}>Save ${ui.preview.length > 1 ? ui.preview.length + ' transactions' : 'transaction'}</button><button class="btn" data-act="clearSms">Clear</button>
   <span class="small mut">${core.settings().autoSave ? 'Auto-save is on: confident messages save the moment you paste.' : 'Auto-save is off.'}</span></div>
   <div id="preview">${previewHtml()}</div></div>
  <div class="grid">
   <div class="card"><h2>Import iPhone inbox file</h2><p class="mut small" style="margin-top:0">The iPhone automation (see <a href="#collection">Integrations</a>) appends every bank SMS to <code>FLOWTRACK/inbox.txt</code> in iCloud Drive. Pick that file here; anything already recorded is skipped, so you never need to empty it.</p>
    <input type="file" accept=".txt,text/plain" data-act="inboxFile"></div>
   <div class="card"><h2>Import bank statement</h2><p class="mut small" style="margin-top:0">CSV or Excel (.xlsx). You map the columns once per import. PDF statements: open them and save/export as CSV or Excel first.</p>
    <input type="file" accept=".csv,.xlsx,.xls,text/csv" data-act="stmtFile"><div id="stmtMap">${ui.stmt ? stmtMapHtml() : ''}</div></div>
  </div>
  <div class="card"><h2>Manual entry</h2><form id="manual" class="f2">
   <div><label>Account</label><select name="accountId" required>${accts.length ? accts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('') : '<option value="">Create an account first</option>'}</select></div>
   <div><label>Direction</label><select name="direction"><option value="out">Money out (expense)</option><option value="in">Money in (income)</option></select></div>
   <div><label>Amount</label><input name="amount" inputmode="decimal" required></div>
   <div><label>Charges (optional)</label><input name="charges" inputmode="decimal"></div>
   <div><label>Date</label><input name="date" type="date" value="${today()}"></div>
   <div><label>Sender / recipient</label><input name="counterparty"></div>
   <div><label>Category</label><select name="category">${catOptions('')}</select></div>
   <div><label>Reference (optional)</label><input name="reference"></div>
   <div style="grid-column:1/-1"><label>Notes</label><input name="notes"></div>
   <div style="grid-column:1/-1;margin-top:10px"><button class="btn pri" ${accts.length ? '' : 'disabled'}>Save manual transaction</button> ${accts.length ? '' : '<a class="btn" href="#accounts">Add an account</a>'}</div></form></div>`;
};
function parsePreview(text) {
  ui.draft = text;
  ui.preview = P.splitMessages(text).map(m => ({ text: m, p: P.parseMessage(m, { receivedAt: new Date().toISOString() }) }));
}
function previewHtml() {
  return ui.preview.map(({ text, p }) => {
    const dup = core.raws().some(r => r.id === 'raw_' + P.hash(P.normalizeForHash(text)));
    return `<div class="pv"><div class="row" style="justify-content:space-between"><b>${esc(p.providerName)} · ${p.direction === 'in' ? '<span class="in">Money in</span>' : p.direction === 'out' ? '<span class="out">Money out</span>' : 'Direction unknown'}</b>
    <span class="tag ${p.confidence >= .8 ? 'ok' : 'rv'}">${Math.round(p.confidence * 100)}% confident</span></div>
    <dl class="kv" style="margin-top:8px">
     <dt>Amount</dt><dd><b>${p.amount == null ? '<span class="warn">not in message</span>' : money(p.amount, p.currency)}</b></dd>
     ${p.charges.length ? `<dt>Charges</dt><dd>${p.charges.map(c => esc(c.label) + (c.rate ? ' (' + c.rate + '%)' : '') + ' ' + fmt(c.amount)).join(' · ')} = ${fmt(p.chargesTotal)}</dd>` : ''}
     ${p.total != null && (p.charges.length || p.amount == null) ? `<dt>Total account movement</dt><dd>${money(p.total)}</dd>` : ''}
     <dt>${p.direction === 'in' ? 'From' : 'To'}</dt><dd>${esc(p.counterparty.name || p.counterparty.id || '—')}${p.counterparty.id ? ' · ID ' + esc(p.counterparty.id) : ''}${p.originalSenderKnown === false ? ' <span class="tag rv">intermediary — original sender unknown</span>' : ''}</dd>
     <dt>Account</dt><dd>${esc(p.account.number ? mask(p.account.number) : p.account.last4 ? '••••' + p.account.last4 : '—')}${p.account.holder ? ' · ' + esc(p.account.holder) : ''}</dd>
     <dt>Date</dt><dd>${esc(p.date || '—')} ${esc(p.time || '')}${p.dateSource === 'received' ? ' <span class="small mut">(time received — not in message)</span>' : ''}</dd>
     <dt>Reference</dt><dd>${esc(p.reference || '—')}</dd>
     <dt>Balance after</dt><dd>${p.balanceAfter == null ? '—' : money(p.balanceAfter)}</dd>
     ${p.details.plate ? `<dt>Vehicle plate</dt><dd>${esc(p.details.plate)}</dd>` : ''}
     <dt>Category</dt><dd>${esc(p.categoryHint || 'will ask you')}</dd></dl>
    ${p.issues.length ? `<ul class="small warn" style="margin:8px 0 0;padding-left:18px">${p.issues.map(i => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
    ${dup ? '<p class="small warn" style="margin:6px 0 0">Already recorded — saving will skip it.</p>' : ''}</div>`;
  }).join('');
}
function saveMessages(text, method) {
  bulk = true;
  let res;
  try { res = core.ingestBlock(text, method); } finally { bulk = false; }
  const a = res.added.length, d = res.duplicates.length, r = res.review.length, u = res.unrecognised.length;
  const parts = [];
  if (a) parts.push(`Saved ${a}`);
  if (r) parts.push(`${r} need review`);
  if (d) parts.push(`${d} duplicate${d > 1 ? 's' : ''} skipped`);
  if (u) parts.push(`${u} not recognised (kept under Integrations)`);
  const linked = res.added.filter(x => x.linked).length;
  if (linked) parts.push(`${linked} internal transfer${linked > 1 ? 's' : ''} matched`);
  toast(parts.join(' · ') || 'Nothing new found.', 5000);
  if (method === 'shortcut' || method === 'statement' || method === 'shortcut-live') { const st = core.settings(); st.lastImport = st.lastImport || {}; st.lastImport[method] = { at: new Date().toISOString(), added: a, dup: d }; core.saveSettings({ lastImport: st.lastImport }); }
  return res;
}

/* --- statement import --- */
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true; else if (c === ',' || c === ';' || c === '\t') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x.trim())) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some(x => x.trim())) rows.push(row);
  return rows;
}
function loadScript(src) { return new Promise((res, rej) => { if (document.querySelector(`script[src="${src}"]`)) return res(); const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s); }); }
const XLSX_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
const JSPDF_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
const AUTOTABLE_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js';
function guessCol(h, re) { const i = h.findIndex(x => re.test(x)); return i < 0 ? '' : String(i); }
function stmtMapHtml() {
  const s = ui.stmt, h = s.rows[0].map(String), opt = sel => `<option value="">—</option>` + h.map((x, i) => `<option value="${i}" ${String(sel) === String(i) ? 'selected' : ''}>${esc(x || 'Column ' + (i + 1))}</option>`).join('');
  const m = s.map;
  return `<p class="small mut">${s.rows.length - 1} rows in <b>${esc(s.name)}</b>. Match the columns:</p><div class="f2">
   ${[['date', 'Date'], ['desc', 'Description'], ['amount', 'Amount (signed)'], ['debit', 'Debit / money out'], ['credit', 'Credit / money in'], ['balance', 'Balance'], ['ref', 'Reference']].map(([k, l]) => `<div><label>${l}</label><select data-stmt="${k}">${opt(m[k])}</select></div>`).join('')}
   <div><label>Into account</label><select data-stmt="account">${core.accounts().map(a => `<option value="${esc(a.id)}" ${m.account === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
   <div><label>Date order</label><select data-stmt="dateOrder"><option value="dmy" ${m.dateOrder === 'dmy' ? 'selected' : ''}>Day/Month/Year</option><option value="mdy" ${m.dateOrder === 'mdy' ? 'selected' : ''}>Month/Day/Year</option></select></div></div>
   <div class="row" style="margin-top:10px"><button class="btn pri" data-act="stmtImport" ${core.accounts().length ? '' : 'disabled'}>Import rows</button><button class="btn" data-act="stmtCancel">Cancel</button>${core.accounts().length ? '' : '<span class="small warn">Create the account first.</span>'}</div>`;
}
function stmtDate(v, order) {
  if (v instanceof Date) return Core.ymd(v);
  if (typeof v === 'number' && v > 20000 && v < 80000) return Core.ymd(new Date(Math.round((v - 25569) * 864e5)));
  v = String(v || '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/.exec(v);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; const [d, mo] = order === 'mdy' ? [m[2], m[1]] : [m[1], m[2]]; return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`; }
  const dt = P.findDateTime(v); return dt ? dt.date : null;
}
const numv = v => { if (typeof v === 'number') return v; const s = String(v || '').replace(/[^0-9.\-()]/g, ''); if (!s) return null; const n = parseFloat(s.replace(/[()]/g, '')); return isNaN(n) ? null : (/\(.*\)/.test(s) ? -n : n); };
function stmtImport() {
  const s = ui.stmt, m = s.map; let added = 0, skipped = 0, bad = 0;
  s.rows.slice(1).forEach((r, i) => {
    let amt = null;
    if (m.amount !== '' && m.amount != null) amt = numv(r[m.amount]);
    else { const d = m.debit !== '' ? numv(r[m.debit]) : null, c = m.credit !== '' ? numv(r[m.credit]) : null; amt = c ? Math.abs(c) : d ? -Math.abs(d) : null; }
    const date = m.date !== '' ? stmtDate(r[m.date], m.dateOrder) : null;
    if (amt == null || amt === 0 || !date) { bad++; return; }
    const desc = m.desc !== '' ? String(r[m.desc] || '') : '';
    const key = 'stmt:' + m.account + ':' + date + ':' + amt + ':' + (m.ref !== '' ? r[m.ref] : desc) + ':' + (m.balance !== '' ? r[m.balance] : i);
    const hint = P.categoryHint(desc), cats = core.categories();
    const cat = hint && (amt > 0 ? cats.income : cats.expense).includes(hint) ? hint : null;
    const tx = core.addManual({ accountId: m.account, direction: amt > 0 ? 'in' : 'out', amount: Math.abs(amt), date, description: desc, counterparty: desc ? desc.slice(0, 60) : null, reference: m.ref !== '' ? String(r[m.ref] || '') || null : null, balanceAfter: m.balance !== '' ? numv(r[m.balance]) : null, category: cat, method: 'statement', importKey: key });
    tx ? added++ : skipped++;
  });
  ui.stmt = null;
  const st = core.settings(); st.lastImport = st.lastImport || {}; st.lastImport.statement = { at: new Date().toISOString(), added, dup: skipped }; core.saveSettings({ lastImport: st.lastImport });
  toast(`Statement: ${added} imported, ${skipped} already present, ${bad} rows without a date/amount skipped.`, 6000);
}

/* --- review --- */
PAGES.review = () => {
  const q = core.reviewQueue(), pendingAccts = core.accounts().filter(a => a.owned == null);
  return `<div class="top"><h1>Needs review</h1><span class="mut">${q.length} open</span></div>
  ${pendingAccts.map(a => `<div class="card"><h3>Is “${esc(a.name)}” your account?</h3><p class="small mut" style="margin:0 0 8px">${esc(a.institution)} ${a.number ? mask(a.number) : a.last4 ? '••••' + esc(a.last4) : ''}${a.holder ? ' · holder ' + esc(a.holder) : ''}. Confirming lets FLOWTRACK match transfers between your accounts automatically.</p>
   <div class="row"><button class="btn sm pri" data-act="own" data-id="${esc(a.id)}" data-v="1">Yes, it's mine</button><button class="btn sm" data-act="own" data-id="${esc(a.id)}" data-v="0">No</button></div></div>`).join('')}
  ${q.length ? q.map(reviewCard).join('') : '<div class="card empty"><h2>All clear</h2><p class="mut">Every transaction is identified and categorised.</p></div>'}`;
};
function reviewCard(t) {
  const rs = core.reviewReasons(t), codes = rs.map(r => r.code), raw = t.rawId ? core.s.get(t.rawId) : null;
  const tr = rs.find(r => r.code === 'transfer'), other = tr && core.tx(tr.candidate.id);
  const [from, to] = sides(t);
  return `<div class="card" id="rv-${esc(t.id)}">
   <div class="row" style="justify-content:space-between"><b style="font-size:18px">${amtCell(t)} <span class="small mut">${esc(t.currency)}</span></b><span class="small mut">${esc(t.date || '')} ${esc(t.time || '')} · ${esc(t.providerName)}</span></div>
   <div class="small" style="margin:2px 0 8px">${esc(from)} → ${esc(to)}${t.chargesTotal ? ' · charges ' + fmt(t.chargesTotal) : ''}${t.total != null ? ' · total ' + fmt(t.total) : ''}</div>
   <div class="row" style="margin-bottom:8px">${rs.map(r => `<span class="tag rv">${esc(r.label)}</span>`).join('')}</div>
   ${other ? `<div class="pv"><b>Looks like the other side of this transfer:</b><div class="small">${esc(other.providerName)} · ${esc(acctName(other.accountId))} · ${other.direction === 'in' ? '+' : '−'}${fmt(other.amount)} on ${esc(other.date)} ${esc(other.time || '')}</div><div class="small mut">Why: ${esc(tr.candidate.why.join(', '))}</div>
     <div class="row" style="margin-top:8px"><button class="btn sm pri" data-act="link" data-a="${esc(t.id)}" data-b="${esc(other.id)}">Link — both are my accounts</button><button class="btn sm" data-act="notTransfer" data-id="${esc(t.id)}">Not a transfer</button></div></div>` : ''}
   ${codes.includes('incomplete') ? `<div class="pv"><b>Amount is not in the message.</b> ${t.principalSuggestion != null ? `<div class="small">Total ${fmt(t.total)} minus charges ${fmt(t.chargesTotal)} = ${fmt(t.principalSuggestion)}.</div>` : ''}
     <div class="row" style="margin-top:6px">${t.principalSuggestion != null ? `<button class="btn sm" data-act="useSuggest" data-id="${esc(t.id)}">Use ${fmt(t.principalSuggestion)}</button>` : ''}<input style="max-width:160px" inputmode="decimal" placeholder="Enter amount" id="amt-${esc(t.id)}"><button class="btn sm" data-act="setAmt" data-id="${esc(t.id)}">Set</button></div></div>` : ''}
   ${codes.includes('duplicate') ? `<div class="pv"><b>Possible duplicate</b> of <a href="#" data-act="open" data-id="${esc(t.dupOf)}">this transaction</a> (same account, amount and resulting balance).<div class="row" style="margin-top:6px"><button class="btn sm danger" data-act="del" data-id="${esc(t.id)}">${ui.confirmDel === t.id ? 'Tap again to delete' : 'Delete this copy'}</button><button class="btn sm" data-act="notDup" data-id="${esc(t.id)}">Not a duplicate</button></div></div>` : ''}
   <div class="f2">
    ${t.type !== 'transfer' ? `<div><label>Category</label><select data-act="cat" data-id="${esc(t.id)}">${catOptions(t.direction, t.category)}</select></div>` : ''}
    <div><label>${t.direction === 'in' ? 'Who sent it?' : 'Who received it?'}</label><div class="row" style="flex-wrap:nowrap"><input id="who-${esc(t.id)}" placeholder="${esc(core.contactName(t))}"><button class="btn sm" data-act="who" data-id="${esc(t.id)}">Save</button></div></div>
    <div><label>Notes</label><input data-act="note" data-id="${esc(t.id)}" value="${esc(t.notes || '')}"></div>
   </div>
   <div class="row" style="margin-top:10px">
    ${t.type !== 'transfer' ? `<button class="btn sm" data-act="mark" data-id="${esc(t.id)}" data-v="in">Mark income</button><button class="btn sm" data-act="mark" data-id="${esc(t.id)}" data-v="out">Mark expense</button>
    <select class="btn sm" style="width:auto" data-act="markTransfer" data-id="${esc(t.id)}"><option value="">Mark as transfer ${t.direction === 'in' ? 'from' : 'to'}…</option>${core.accounts().filter(a => a.id !== t.accountId).map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select>` : ''}
    <button class="btn sm pri" data-act="confirm" data-id="${esc(t.id)}">Confirm</button>
    <button class="btn sm" data-act="open" data-id="${esc(t.id)}">Details</button></div>
   <label style="margin-top:10px">A category picked here is remembered for this contact and applied to their future transactions.</label>
   ${raw ? `<details><summary class="small mut">Original message</summary><pre class="sms">${esc(raw.text)}</pre></details>` : ''}</div>`;
}

/* --- transactions --- */
function filteredTxs(fixedDir) {
  const rg = range('period');
  let list = core.inRange(core.txs(), rg).concat(ui.period === 'all' ? core.txs().filter(t => !t.date) : []);
  const dir = fixedDir || ui.txDir, q = ui.txq.trim().toLowerCase();
  if (dir === 'in' || dir === 'out') list = list.filter(t => t.direction === dir && (fixedDir ? t.type !== 'transfer' : true));
  if (dir === 'transfer') list = list.filter(t => t.type === 'transfer');
  if (ui.txAcct) list = list.filter(t => t.accountId === ui.txAcct);
  if (ui.txCat) list = list.filter(t => (t.category || 'Uncategorised') === ui.txCat);
  if (ui.txStatus === 'review') list = list.filter(t => core.needsReview(t)); else if (ui.txStatus === 'ok') list = list.filter(t => !core.needsReview(t));
  if (q) list = list.filter(t => [t.reference, t.providerName, acctName(t.accountId), core.contactName(t), t.counterpartyName, t.description, t.category, t.notes, t.amount, t.details && t.details.plate].join(' ').toLowerCase().includes(q));
  const [k, d] = ui.txSort.split('-'), sgn = d === 'desc' ? -1 : 1;
  list.sort((a, b) => k === 'amount' ? sgn * ((a.amount || 0) - (b.amount || 0)) : sgn * ((a.date || '') + (a.time || '')).localeCompare((b.date || '') + (b.time || '')));
  return list;
}
function txTable(list) {
  const per = 25, pages = Math.max(1, Math.ceil(list.length / per)); ui.txPage = Math.min(ui.txPage, pages - 1);
  const page = list.slice(ui.txPage * per, ui.txPage * per + per);
  return `<div class="card"><table class="stack"><thead><tr><th>Date</th><th>Reference</th><th>Provider</th><th>Account</th><th>Sender</th><th>Recipient</th><th>Description</th><th>Category</th><th>Dir</th><th class="num">Amount</th><th class="num">Charges</th><th class="num">Total movement</th><th>Status</th></tr></thead><tbody>
  ${page.map(t => { const [f, to] = sides(t), mv = core.movement(t); return `<tr class="click" data-act="open" data-id="${esc(t.id)}"><td>${esc(t.date || '—')}<div class="small mut">${esc((t.time || '').slice(0, 5))}</div></td><td>${esc(t.reference || '')}</td><td>${esc(t.providerName)}</td><td>${esc(acctName(t.accountId))}</td><td>${esc(f)}</td><td>${esc(to)}</td><td>${esc(t.description || (t.details && t.details.goods) || '')}</td><td>${esc(t.category || '—')}</td><td>${t.type === 'transfer' ? '⇄' : t.direction === 'in' ? '<span class="in">In</span>' : '<span class="out">Out</span>'}</td><td class="num">${amtCell(t)}</td><td class="num">${t.chargesTotal ? fmt(t.chargesTotal) : ''}</td><td class="num">${mv == null ? '—' : (mv > 0 ? '+' : '−') + fmt(Math.abs(mv))}</td><td>${statusTag(t)}</td></tr>`; }).join('') || '<tr><td colspan="13" class="mut">No transactions match.</td></tr>'}
  </tbody></table>
  <div class="row" style="justify-content:space-between;margin-top:10px"><span class="small mut">${list.length} transactions · page ${ui.txPage + 1} of ${pages}</span><span class="row"><button class="btn sm" data-act="page" data-v="-1" ${ui.txPage ? '' : 'disabled'}>‹ Prev</button><button class="btn sm" data-act="page" data-v="1" ${ui.txPage < pages - 1 ? '' : 'disabled'}>Next ›</button></span></div></div>`;
}
function txFilters(fixedDir) {
  const cats = [...new Set(core.txs().map(t => t.category || 'Uncategorised'))].sort();
  return `${periodChips('period')}<div class="f2" style="margin:10px 0">
   <div><label>Search</label><input data-bind="txq" value="${esc(ui.txq)}" placeholder="Name, reference, amount, plate…"></div>
   ${fixedDir ? '' : `<div><label>Direction</label><select data-bind="txDir"><option value="">All</option><option value="in" ${ui.txDir === 'in' ? 'selected' : ''}>Money in</option><option value="out" ${ui.txDir === 'out' ? 'selected' : ''}>Money out</option><option value="transfer" ${ui.txDir === 'transfer' ? 'selected' : ''}>Internal transfers</option></select></div>`}
   <div><label>Account</label><select data-bind="txAcct"><option value="">All accounts</option>${core.accounts().map(a => `<option value="${esc(a.id)}" ${ui.txAcct === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
   <div><label>Category</label><select data-bind="txCat"><option value="">All</option>${cats.map(c => `<option ${ui.txCat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
   <div><label>Status</label><select data-bind="txStatus"><option value="">All</option><option value="review" ${ui.txStatus === 'review' ? 'selected' : ''}>Needs review</option><option value="ok" ${ui.txStatus === 'ok' ? 'selected' : ''}>Recorded</option></select></div>
   <div><label>Sort</label><select data-bind="txSort">${[['date-desc', 'Newest first'], ['date-asc', 'Oldest first'], ['amount-desc', 'Largest amount'], ['amount-asc', 'Smallest amount']].map(([v, l]) => `<option value="${v}" ${ui.txSort === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>`;
}
PAGES.transactions = () => { const list = filteredTxs(), trash = core.trash(); return `<div class="top"><h1>Transactions</h1><span class="row"><button class="btn sm" data-act="exportTx" data-fmt="csv">Export CSV</button><button class="btn sm" data-act="exportTx" data-fmt="xlsx">Export Excel</button></span></div>${txFilters()}${txTable(list)}
  <details class="card"${ui.showTrash ? ' open' : ''}><summary style="cursor:pointer;font-weight:700">Recently deleted · ${trash.length}</summary>
   ${trash.length ? trash.slice(0, 50).map(x => { const t = x.tx, gone = !core.account(t.accountId); return `<div class="tx" style="cursor:default"><div><div class="who">${t.direction === 'in' ? '+' : '−'}${t.amount == null ? 'amount missing' : fmt(t.amount)} ${esc(t.currency || 'ETB')} · ${esc(t.counterpartyName || t.providerName || '')}</div><div class="meta">${esc(t.date || '')} · ${esc(x.accountName || '')}${gone ? ' (account deleted)' : ''} · deleted ${esc(new Date(x.at).toLocaleString())}</div></div>
     <div class="row" style="justify-content:flex-end">${gone ? `<select id="rest-${esc(t.id)}" style="max-width:160px;min-height:36px;padding:4px 8px">${core.accounts().map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select>` : ''}<button class="btn sm" data-act="restore" data-id="${esc(t.id)}">Restore</button></div></div>`; }).join('') : '<p class="small mut">Nothing deleted. Deleted transactions stay here so you can put them back.</p>'}</details>`; };
function dirPage(dir) {
  const list = filteredTxs(dir), s = core.summarize(list).ETB || { income: 0, expensePrincipal: 0, charges: 0 };
  const rows = dir === 'in' ? core.incomeByCategory(list) : core.expenseByCategory(list);
  return `<div class="top"><h1>${dir === 'in' ? 'Income' : 'Expenses'}</h1><b class="${dir === 'in' ? 'in' : 'out'}" style="font-size:22px">${dir === 'in' ? fmt(s.income) : fmt(s.expensePrincipal + s.charges)} ETB</b></div>
   ${txFilters(dir)}<div class="card"><h2>By category</h2>${bars(rows, dir === 'in' ? 'g' : 'o', 'ETB', 20)}${dir === 'out' ? `<p class="small mut">Includes ${fmt(s.charges)} ETB of bank charges (shown under Bank charges). Internal transfers are excluded.</p>` : '<p class="small mut">Internal transfers between your own accounts are excluded.</p>'}</div>${txTable(list)}`;
}
PAGES.income = () => dirPage('in');
PAGES.expenses = () => dirPage('out');

/* --- transaction detail sheet --- */
function openTx(id) {
  const t = core.tx(id); if (!t) { toast('That transaction no longer exists.'); return; }
  const raw = t.rawId ? core.s.get(t.rawId) : null, [from, to] = sides(t), tr = t.transferId ? core.s.get(t.transferId) : null, rs = core.reviewReasons(t);
  $('#panel').innerHTML = `<div class="row" style="justify-content:space-between"><h2 style="margin:0">${t.direction === 'in' ? 'Money in' : 'Money out'} · ${esc(t.providerName)}</h2><button class="btn sm" data-act="close">Close</button></div>
   <div style="font-size:32px;font-weight:800;margin:8px 0">${amtCell(t)} <span style="font-size:16px" class="mut">${esc(t.currency)}</span></div>
   ${core.needsReview(t) ? `<div class="banner w">${rs.map(r => esc(r.label)).join(' · ')} — <a href="#review" data-act="close">resolve in Review</a></div>` : ''}
   <dl class="kv">
    <dt>From</dt><dd>${esc(from)}</dd><dt>To</dt><dd>${esc(to)}</dd>
    ${t.intermediary ? `<dt>Via</dt><dd>${esc(t.intermediary.name)} (intermediary${t.originalSenderKnown === false ? '; original sender not in message' : ''})</dd>` : ''}
    <dt>Principal</dt><dd>${t.amount == null ? '<span class="warn">not in message</span>' : money(t.amount, t.currency)}</dd>
    ${t.charges.map(c => `<dt>${esc(c.label)}${c.rate ? ' (' + c.rate + '%)' : ''}</dt><dd>${money(c.amount, t.currency)}</dd>`).join('')}
    <dt>Total account movement</dt><dd><b>${t.total == null ? '—' : money(t.total, t.currency)}</b>${t.totalDerived ? ' <span class="small mut">(principal + charges)</span>' : ''}</dd>
    <dt>Balance after</dt><dd>${t.balanceAfter == null ? '—' : money(t.balanceAfter, t.currency)}</dd>
    <dt>Date / time</dt><dd>${esc(t.date || '—')} ${esc(t.time || '')} ${t.dateSource === 'received' ? '<span class="small mut">(when received; not in message)</span>' : t.dateSource === 'balance' ? '<span class="small mut">(worked out from the balance; the SMS has no time)</span>' : ''}</dd>
    <dt>Reference</dt><dd>${esc(t.reference || '—')}</dd>
    <dt>Account</dt><dd><select data-act="moveTx" data-id="${esc(t.id)}" style="min-height:36px;padding:4px 8px">${core.accounts().map(a => `<option value="${esc(a.id)}" ${a.id === t.accountId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></dd>
    ${t.counterpartyId ? `<dt>Merchant / recipient ID</dt><dd>${esc(t.counterpartyId)}</dd>` : ''}
    ${t.details && t.details.plate ? `<dt>Vehicle plate</dt><dd>${esc(t.details.plate)}</dd>` : ''}
    ${t.details && t.details.goods ? `<dt>Purchased</dt><dd>${esc(t.details.goods)}</dd>` : ''}
    ${tr ? `<dt>Internal transfer</dt><dd>${esc(acctName(tr.fromAccount))} → ${esc(acctName(tr.toAccount))}: principal ${fmt(tr.principal)}, fees ${fmt(tr.fees)}, debited ${fmt(tr.totalDebited)}, credited ${fmt(tr.totalCredited)}</dd>` : ''}
    <dt>Collected by</dt><dd>${esc(t.method)} · template ${esc(t.template || '—')} · confidence ${Math.round((t.confidence || 0) * 100)}%</dd>
   </dl>
   <div class="f2" style="margin-top:10px">
    ${t.type !== 'transfer' ? `<div><label>Category</label><select data-act="cat" data-id="${esc(t.id)}">${catOptions(t.direction, t.category)}</select></div>
    <div><label>Type</label><select data-act="type" data-id="${esc(t.id)}">${['income', 'expense', 'refund', 'reversal'].map(x => `<option ${t.type === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>` : ''}
    <div><label>Date</label><input type="date" data-act="date" data-id="${esc(t.id)}" value="${esc(t.date || '')}"></div>
    <div><label>Amount</label><input inputmode="decimal" data-act="amount" data-id="${esc(t.id)}" value="${t.amount == null ? '' : t.amount}"></div>
    <div><label>Fees / charges</label><input inputmode="decimal" data-act="fees" data-id="${esc(t.id)}" value="${t.chargesTotal || ''}" placeholder="0.00"></div>
    <div><label>Balance after (from the bank SMS)</label><input inputmode="decimal" data-act="balanceAfter" data-id="${esc(t.id)}" value="${t.balanceAfter == null ? '' : t.balanceAfter}"></div>
    ${t.type !== 'transfer' ? `<div><label>${t.direction === 'in' ? 'Sender' : 'Recipient'}</label><input data-act="cpName" data-id="${esc(t.id)}" value="${esc(t.counterpartyName || '')}" placeholder="${esc(core.contactName(t))}"></div>` : ''}
    <div style="grid-column:1/-1"><label>Notes</label><input data-act="note" data-id="${esc(t.id)}" value="${esc(t.notes || '')}"></div>
   </div>
   <div class="row" style="margin-top:12px">${t.status !== 'confirmed' ? `<button class="btn sm pri" data-act="confirm" data-id="${esc(t.id)}">Confirm</button>` : ''}${tr ? `<button class="btn sm" data-act="unlink" data-id="${esc(tr.id)}">Unlink transfer</button>` : ''}${t.rawId ? `<button class="btn sm" data-act="reread" data-id="${esc(t.id)}">Re-read original message</button>` : ''}<button class="btn sm danger" data-act="del" data-id="${esc(t.id)}">${ui.confirmDel === t.id ? 'Tap again to delete' : 'Delete'}</button></div>
   ${raw ? `<h3 style="margin-top:16px">Original message</h3><pre class="sms">${esc(raw.text)}</pre><div class="small mut">Received ${esc(new Date(raw.receivedAt).toLocaleString())} via ${esc(raw.method)}</div>` : ''}
   ${t.history && t.history.length ? `<h3 style="margin-top:16px">Audit history</h3><table><tbody>${t.history.slice().reverse().map(h => `<tr><td class="small">${esc(new Date(h.at).toLocaleString())}</td><td class="small">${esc(h.field)}: ${esc(JSON.stringify(h.from))} → ${esc(JSON.stringify(h.to))}</td></tr>`).join('')}</tbody></table>` : ''}`;
  $('#panel').dataset.id = id;
  $('#sheet').classList.add('open');
}
function closeSheet() { $('#sheet').classList.remove('open'); $('#panel').dataset.id = ''; }


/* --- phone setup --- */
const APP_URL = SITE_URL + '#phone';
const isPhone = () => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || window.innerWidth < 700;
function copyBtn(label, value) { return `<button class="btn sm" data-act="copyText" data-v="${esc(value)}">${esc(label)}</button>`; }
function drawQR() {
  const box = document.getElementById('qr'); if (!box || box.dataset.done) return;
  loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js').then(() => {
    if (!window.QRCode || box.dataset.done) return; box.dataset.done = '1';
    new window.QRCode(box, { text: APP_URL, width: 180, height: 180, correctLevel: window.QRCode.CorrectLevel.M });
  }).catch(() => { box.textContent = 'QR code unavailable — use the link instead.'; });
}
PAGES.phone = () => {
  const st = core.settings(), key = st.ingestKey, li = st.lastImport || {}, live = li['shortcut-live'];
  const EASY = 'https://baupteqnoydfgxpdfjtu.supabase.co/functions/v1/flowtrack-sms';
  const smsLink = key ? EASY + '?k=' + key : '', sumLink = key ? EASY + '?k=' + key + '&summary=today' : '';
  const done = n => `<span class="tag ${n ? 'ok' : ''}">${n ? 'Done' : 'To do'}</span>`;
  return `<div class="top"><h1>Phone setup</h1>${live ? '<span class="tag ok">iPhone connected</span>' : '<span class="tag rv">Not connected yet</span>'}</div>
  ${!isPhone() ? `<div class="card"><h2>1 · Open this page on your iPhone</h2><div class="row" style="align-items:flex-start;gap:20px">
    <div id="qr" style="background:#fff;padding:10px;border-radius:12px;width:200px;height:200px"></div>
    <div style="flex:1;min-width:220px"><p style="margin-top:0">Point your iPhone camera at the code and tap the link. It opens FLOWTRACK on this same page.</p>
    <p class="small mut">Sign in with your FLOWTRACK password. Tip: in Safari tap <b>Share → Add to Home Screen</b> to get a FLOWTRACK icon.</p>
    <p class="small">Link: <code>${esc(APP_URL)}</code></p></div></div></div>` : ''}
  <div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${isPhone() ? '1' : '2'} · Your FLOWTRACK key</h2>${done(key)}</div>
   <p class="small" style="margin:6px 0 10px">The key lets your iPhone send bank messages to your private inbox. It is stored only in your private FLOWTRACK data.</p>
   ${key ? `<div class="row"><input readonly value="${esc(key)}" style="flex:1;min-width:200px;font-family:ui-monospace,monospace;font-size:14px" onclick="this.select()">${copyBtn('Copy key', key)}</div>
     <p class="small mut">Created ${esc(new Date(st.ingestKeyAt || Date.now()).toLocaleString())}. <button class="btn sm" data-act="rotateKey" style="min-height:30px">Replace key</button> (the old one stops working — update your Shortcut too).</p>`
   : `<div class="row"><button class="btn pri" data-act="rotateKey" ${(mcp || WEB) && !keyBusy ? '' : 'disabled'}>${keyBusy ? 'Creating…' : 'Create my key'}</button><span class="small mut">${WEB ? '' : mcp ? 'Claude may ask you to allow Supabase — tap Allow.' : 'Open FLOWTRACK inside Claude to create a key.'}</span></div>
     <details style="margin-top:8px"><summary class="small" style="cursor:pointer">I already have the key Claude gave me in the chat</summary><div class="row" style="margin-top:6px;flex-wrap:nowrap"><input id="keyIn" placeholder="ft_…"><button class="btn sm" data-act="saveKey">Save</button></div></details>`}</div>
  ${key ? `<div class="card" style="border:2px solid var(--y)"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${isPhone() ? '2' : '3'} · Connect each bank (2 minutes each)</h2>${done(live)}</div>
   <p class="small" style="margin:6px 0 10px">Do this in the <b>Shortcuts</b> app on your iPhone. First tap: ${copyBtn('Copy my bank link', smsLink)}</p>
   <ol class="steps">
    <li>Open <b>Shortcuts</b> → tap <b>Automation</b> at the bottom → tap <b>+</b> (top right) → scroll and tap <b>Message</b>.</li>
    <li>Tap <b>Sender</b> → <b>Choose</b> → type <code>CBE</code> (for telebirr type <code>127</code>) → tap it → <b>Done</b>. Tap <b>Run Immediately</b>. Tap <b>Next</b>.</li>
    <li>Tap <b>New Blank Automation</b> → <b>Add Action</b> → in the search box type <code>Get Contents</code> → tap <b>Get Contents of URL</b>.</li>
    <li>Tap the blue word <b>URL</b> → press and hold → <b>Paste</b> (your bank link).</li>
    <li>Tap the small arrow <b>›</b> next to it. Tap <b>Method</b> → choose <b>POST</b>. Tap <b>Request Body</b> → choose <b>File</b>. Tap the blue word <b>File</b> → choose <b>Shortcut Input</b>. Tap <b>Shortcut Input</b> again → choose <b>Content</b>.</li>
    <li>For an alert on every payment: tap the search bar at the bottom → type <code>Show Notification</code> → tap it. Then tap <b>Done</b>.</li>
    <li>Do steps 1–6 again for telebirr (sender <code>127</code>) and any other bank.</li></ol></div>
  <div class="card"><h2>${isPhone() ? '3' : '4'} · Evening summary alert (1 minute)</h2>
   <p class="small" style="margin:6px 0 10px">A 9 PM alert with today's money in and out. It also keeps your Supabase inbox awake. First tap: ${copyBtn('Copy my summary link', sumLink)}</p>
   <ol class="steps"><li>Shortcuts → <b>Automation</b> → <b>+</b> → <b>Time of Day</b> → set <b>9:00 PM</b>, <b>Daily</b> → <b>Run Immediately</b> → <b>Next</b>.</li>
    <li><b>New Blank Automation</b> → <b>Add Action</b> → search <code>Get Contents</code> → tap <b>Get Contents of URL</b> → tap <b>URL</b> → <b>Paste</b>.</li>
    <li>Search <code>Show Notification</code> → tap it → <b>Done</b>.</li></ol></div>
  <div class="card"><h2>${isPhone() ? '4' : '5'} · Test it now</h2>
   <ol class="steps"><li>In <b>Automation</b>, tap your 9:00 PM automation → tap the <b>▶︎</b> (Run) button at the bottom. An alert “FLOWTRACK today: …” means everything works.</li>
    <li>The next real bank SMS gives you an alert like “FLOWTRACK telebirr: −7,361.00 ETB to …” and appears here within a minute.</li></ol>
   <div id="inboxStatus" class="small" style="margin-top:8px">${inboxLine()}</div></div>
  <details class="card"><summary style="cursor:pointer;font-weight:700">Advanced: backup copy for when the phone is offline</summary>
   <p class="small">Optional. In each bank automation, before <b>Get Contents of URL</b>, add <b>Append to Text File</b> with Text = <b>Shortcut Input → Content</b> and File Path <code>FLOWTRACK/inbox.txt</code>. If a send fails, import that file from <a href="#add">Add SMS</a>; anything already recorded is skipped. Without it, an SMS that arrives while offline simply stays in Messages and you can paste it later.</p></details>` : `<div class="card mut">Create your key above first — then the setup steps appear here.</div>`}
  <p class="small mut">Alerts appear on your lock screen like any notification; you can tune them in iPhone Settings → Notifications → Shortcuts. They come from your own phone — no third-party alert service sees your money.</p>`;
};

/* --- accounts --- */
PAGES.accounts = () => `<div class="top"><h1>Accounts</h1></div>
 ${core.accounts().map(a => {
  const b = core.accountBalance(a), gaps = core.balanceChain(a.id), n = core.accountTxs(a.id).length;
  return `<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(a.name)}</h2>${a.owned === true ? '<span class="tag ok">My account</span>' : a.owned === false ? '<span class="tag">Not mine</span>' : '<span class="tag rv">Ownership not confirmed</span>'}</div>
   <div class="small mut">${esc(a.institution)} · ${esc(a.type)} · ${a.number ? mask(a.number) : a.last4 ? '••••' + esc(a.last4) : 'no number'} · ${esc(a.currency)} · ${n} transactions · last sync ${a.lastSync ? esc(new Date(a.lastSync).toLocaleString()) : '—'}</div>
   <div class="kpis" style="margin:10px 0 6px"><div class="kpi"><span>Bank-reported balance</span><b>${money(b.reported, a.currency)}</b><span>${esc(b.reportedAt || 'no balance in messages yet')}</span></div>
    <div class="kpi"><span>Calculated balance</span><b>${money(b.calculated, a.currency)}</b><span>opening ${money(a.openingBalance, a.currency)}${a.openingSource ? ' (' + esc(a.openingSource) + ')' : ''}</span></div>
    <div class="kpi"><span>Difference</span><b class="${b.diff ? 'warn' : ''}">${b.diff == null ? '—' : fmt(b.diff)}</b><span>${gaps.length ? gaps.length + ' balance gap' + (gaps.length > 1 ? 's' : '') + ' — a message may be missing' : 'Balance chain intact'}</span></div></div>
   ${b.diff != null && Math.abs(b.diff) >= 0.01 ? `<div class="banner w"><b>FLOWTRACK is ${fmt(Math.abs(b.diff))} ${b.diff > 0 ? 'below' : 'above'} the bank.</b> Usually one of these:
     <ul class="small" style="margin:6px 0;padding-left:18px"><li><b>A message is missing or was misread</b> — ${gaps.length ? 'the jump is between the two transactions linked below. ' : ''}open the transaction around that time and tap <b>Re-read original message</b>, fix the amount or fees, or add the missing one under <a href="#add">Add SMS</a>.</li>
     <li><b>A transaction is on the wrong account</b> — open it and change <b>Account</b>.</li>
     <li><b>The starting balance was wrong</b> — then tap the button below.</li></ul>
     <div class="row"><button class="btn sm" data-act="acctTx" data-id="${esc(a.id)}">Show this account's transactions</button><button class="btn sm" data-act="matchOpening" data-id="${esc(a.id)}">${ui.confirmMatch === a.id ? 'Tap again: set opening to ' + fmt((a.openingBalance || 0) + b.diff) : 'Starting balance was wrong — fix it'}</button></div></div>` : ''}
   <details ${ui.openAcct === a.id || ui.confirmDelAcct === a.id ? 'open' : ''}><summary class="small" style="cursor:pointer;font-weight:700">Edit · reconcile · delete</summary><div class="f2">
    <div><label>Name</label><input data-acct="name" data-id="${esc(a.id)}" value="${esc(a.name)}"></div>
    <div><label>Type</label><select data-acct="type" data-id="${esc(a.id)}">${['bank', 'wallet', 'cash', 'credit', 'other'].map(x => `<option ${a.type === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
    <div><label>Currency</label><input data-acct="currency" data-id="${esc(a.id)}" value="${esc(a.currency)}"></div>
    <div><label>Opening balance</label><input inputmode="decimal" data-acct="openingBalance" data-id="${esc(a.id)}" value="${a.openingBalance == null ? '' : a.openingBalance}"></div>
    <div><label>Opening date</label><input type="date" data-acct="openingDate" data-id="${esc(a.id)}" value="${esc(a.openingDate || '')}"></div>
    <div><label>Ownership</label><select data-acct="owned" data-id="${esc(a.id)}"><option value="1" ${a.owned === true ? 'selected' : ''}>My account</option><option value="0" ${a.owned === false ? 'selected' : ''}>Not mine</option><option value="" ${a.owned == null ? 'selected' : ''}>Not confirmed</option></select></div>
    <div><label>Status</label><select data-acct="status" data-id="${esc(a.id)}"><option ${a.status === 'active' ? 'selected' : ''}>active</option><option ${a.status === 'closed' ? 'selected' : ''}>closed</option></select></div>
    <div><label>Account number (shown masked; last 4 digits match bank SMS)</label><input data-acctnum="${esc(a.id)}" value="${esc(a.last4 ? '••••' + a.last4 : '')}" placeholder="type the full number to change it" autocomplete="off"></div>
    <div><label>Actual balance today (from bank)</label><div class="row" style="flex-wrap:nowrap"><input inputmode="decimal" id="rec-${esc(a.id)}"><button class="btn sm" data-act="reconcile" data-id="${esc(a.id)}">Reconcile</button></div></div></div>
    ${gaps.map(g => `<p class="small warn">Gap of ${fmt(g.gap)}: expected ${fmt(g.expected)} but the bank reported ${fmt(g.actual)} — check for a missing message between <a href="#" data-act="open" data-id="${esc(g.before)}">this</a> and <a href="#" data-act="open" data-id="${esc(g.after)}">this</a>.</p>`).join('')}
    ${(a.reconciliations || []).slice(-3).map(r => `<p class="small mut">Reconciled ${esc(new Date(r.at).toLocaleDateString())}: actual ${fmt(r.actual)}, difference ${fmt(r.diff)}</p>`).join('')}
    <div class="pv" style="margin-top:12px"><b>Delete this account</b>
     ${n ? `<p class="small" style="margin:4px 0">It has ${n} transaction${n > 1 ? 's' : ''}. Choose where they go:</p>
       <select id="delmove-${esc(a.id)}"><option value="">Move them to…</option>${core.accounts().filter(x => x.id !== a.id).map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}<option value="__delete__">Delete them too (cannot be undone)</option></select>` : '<p class="small mut" style="margin:4px 0">It has no transactions.</p>'}
     <div class="row" style="margin-top:8px"><button class="btn sm danger" data-act="delAcct" data-id="${esc(a.id)}">${ui.confirmDelAcct === a.id ? 'Tap again to delete “' + esc(a.name) + '”' : 'Delete account'}</button></div></div></details></div>`;
}).join('') || '<div class="card mut">Accounts are created automatically from your first SMS. You can also add cash or other accounts below.</div>'}
 <div class="card"><h2>Add an account</h2><form id="addAcct" class="f2">
  <div><label>Name</label><input name="name" required placeholder="Cash wallet"></div>
  <div><label>Institution</label><input name="institution"></div>
  <div><label>Type</label><select name="type"><option>cash</option><option>bank</option><option>wallet</option><option>credit</option><option>other</option></select></div>
  <div><label>Account number (stored masked)</label><input name="number"></div>
  <div><label>Currency</label><select name="currency"><option>ETB</option><option>USD</option><option>EUR</option><option>GBP</option></select></div>
  <div><label>Opening balance</label><input name="openingBalance" inputmode="decimal"></div>
  <div style="grid-column:1/-1;margin-top:10px"><button class="btn pri">Add account</button></div></form></div>`;

/* --- categories --- */
PAGES.categories = () => { const c = core.categories(), rules = core.rules();
  const list = (k, title) => `<div class="card"><h2>${title}</h2>${c[k].map((x, i) => `<div class="row" style="margin:4px 0;flex-wrap:nowrap"><input data-catname="${k}" data-i="${i}" value="${esc(x)}"><button class="btn sm danger" data-act="catDel" data-k="${k}" data-i="${i}">Remove</button></div>`).join('')}
   <div class="row" style="margin-top:8px;flex-wrap:nowrap"><input id="new-${k}" placeholder="New category (use Parent › Child for a subcategory)"><button class="btn sm pri" data-act="catAdd" data-k="${k}">Add</button></div></div>`;
  return `<div class="top"><h1>Categories</h1></div><div class="grid">${list('income', 'Income')}${list('expense', 'Expenses')}</div>
  <div class="card"><h2>Learned recognition rules</h2><p class="small mut" style="margin-top:0">Created when you categorise a transaction. Rules run before keyword guesses.</p>
  ${rules.length ? `<table><thead><tr><th>Contact</th><th>Category</th><th></th></tr></thead><tbody>${rules.map(r => { const ct = core.contact(r.contactKey); return `<tr><td>${esc(ct ? (ct.displayName || ct.name) : r.contactKey)}</td><td>${esc(r.category)}</td><td class="num"><button class="btn sm" data-act="ruleDel" data-id="${esc(r.id)}">Forget</button></td></tr>`; }).join('')}</tbody></table>` : '<p class="mut small">No rules yet.</p>'}</div>`;
};

/* --- contacts --- */
PAGES.contacts = () => { const q = (ui.cq || '').toLowerCase(), list = core.contactStats().filter(s => !q || JSON.stringify(s.contact).toLowerCase().includes(q));
  return `<div class="top"><h1>Contacts</h1></div><input data-bind="cq" value="${esc(ui.cq || '')}" placeholder="Search name, phone, merchant ID" style="margin-bottom:12px">
  <div class="card"><table class="stack"><thead><tr><th>Name</th><th>Type</th><th>Identifiers</th><th class="num">Received from</th><th class="num">Paid to</th><th class="num">Transactions</th><th>Last</th></tr></thead><tbody>
  ${list.map(s => { const c = s.contact; return `<tr class="click" data-act="contact" data-key="${esc(c.key)}"><td><b>${esc(c.displayName || c.name)}</b>${c.displayName ? `<div class="small mut">${esc(c.name)}</div>` : ''}${(c.labels || []).map(l => ` <span class="tag">${esc(l)}</span>`).join('')}</td><td>${esc(c.kind)}</td><td class="small">${c.ids && c.ids.merchantId ? 'ID ' + esc(c.ids.merchantId) : ''} ${c.ids && c.ids.phone ? esc(c.ids.phone) : ''}</td><td class="num in">${fmt(s.received)}</td><td class="num out">${fmt(s.paid)}</td><td class="num">${s.count}</td><td>${esc(s.last || '—')}</td></tr>`; }).join('') || '<tr><td colspan="7" class="mut">Contacts appear as messages arrive.</td></tr>'}</tbody></table></div>`;
};
function openContact(key) {
  const c = core.contact(key); if (!c) return;
  const txs = core.txs().filter(t => t.contactKey === key).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  $('#panel').innerHTML = `<div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(c.displayName || c.name)}</h2><button class="btn sm" data-act="close">Close</button></div>
   <p class="small mut">As written in messages: ${esc(c.name)} · ${esc(c.kind)}${c.ids && c.ids.merchantId ? ' · ID ' + esc(c.ids.merchantId) : ''}</p>
   <div class="f2"><div><label>Display name</label><input data-contact="displayName" data-key="${esc(key)}" value="${esc(c.displayName || '')}"></div>
   <div><label>Labels (comma separated)</label><input data-contact="labels" data-key="${esc(key)}" value="${esc((c.labels || []).join(', '))}"></div>
   <div style="grid-column:1/-1"><label>Notes</label><input data-contact="notes" data-key="${esc(key)}" value="${esc(c.notes || '')}"></div></div>
   <h3 style="margin-top:14px">History</h3>${txs.map(txRow).join('') || '<p class="mut">None.</p>'}`;
  $('#sheet').classList.add('open');
}

/* --- reports --- */
function reportData() {
  const rg = range('reportPeriod'), list = core.inRange(core.txs(), rg), sum = core.summarize(list);
  return { rg, list, sum, s: sum.ETB || { income: 0, expensePrincipal: 0, charges: 0, expenses: 0, transfersIn: 0, transfersOut: 0, net: 0, cashIn: 0, cashOut: 0, unresolved: 0, unresolvedCount: 0, countIn: 0, countOut: 0 } };
}
PAGES.reports = () => {
  const { rg, list, sum, s } = reportData();
  const byAcct = core.accounts().map(a => { const l = list.filter(t => t.accountId === a.id), x = core.summarize(l)[a.currency] || {}; return { a, n: l.length, inn: x.cashIn || 0, out: x.cashOut || 0, charges: x.charges || 0 }; });
  const senders = core.groupBy(list.filter(t => core.isIncome(t)), t => core.contactName(t), t => t.amount);
  const recips = core.groupBy(list.filter(t => core.isExpense(t)), t => core.contactName(t), t => t.amount);
  const charges = list.filter(t => t.chargesTotal), transfers = list.filter(t => t.type === 'transfer' && t.direction === 'out'), unid = list.filter(t => core.needsReview(t));
  const missing = list.filter(t => t.amount == null);
  const biz = (cs, dir) => list.filter(t => (dir === 'in' ? core.isIncome(t) : core.isExpense(t)) && cs.includes(t.category)).reduce((x, t) => x + (t.amount || 0), 0);
  const profit = biz(['Business income', 'Sales', 'Freelance income'], 'in') - biz(['Business expenses', 'Staff payments', 'Equipment', 'Rent'], 'out');
  return `<div class="top"><h1>Reports</h1><span class="row"><button class="btn sm" data-act="report" data-fmt="pdf">PDF</button><button class="btn sm" data-act="report" data-fmt="xlsx">Excel</button><button class="btn sm" data-act="report" data-fmt="csv">CSV</button></span></div>
  ${periodChips('reportPeriod')}
  <div class="card" style="margin-top:12px"><h2>Summary · ${esc(rg[0] === '0000-01-01' ? 'all time' : rg[0] + ' to ' + rg[1])}</h2>
   <table><tbody>
    <tr><td>Income</td><td class="num in">${fmt(s.income)}</td></tr>
    <tr><td>Expenses — payments</td><td class="num out">${fmt(s.expensePrincipal)}</td></tr>
    <tr><td>Expenses — bank charges</td><td class="num out">${fmt(s.charges)}</td></tr>
    <tr><td><b>Total expenses</b></td><td class="num out"><b>${fmt(s.expenses)}</b></td></tr>
    <tr><td><b>Net cash flow</b></td><td class="num"><b>${fmt(s.net)}</b></td></tr>
    <tr><td>Business profit (business/sales/freelance income − business costs)</td><td class="num">${fmt(profit)}</td></tr>
    <tr><td>Internal transfers moved (not income/expense)</td><td class="num">${fmt(s.transfersOut)}</td></tr>
    <tr><td>Cash movement in / out (all accounts)</td><td class="num">${fmt(s.cashIn)} / ${fmt(s.cashOut)}</td></tr>
   </tbody></table>
   ${missing.length ? `<p class="small warn">${missing.length} transaction(s) have no amount in the message. They are not estimated or included above; their stated total account movement is ${fmt(missing.reduce((x, t) => x + (t.total || 0), 0))}.</p>` : '<p class="small mut">All figures are amounts stated in your messages or entered by you. Nothing is estimated.</p>'}
   ${Object.keys(sum).filter(c => c !== 'ETB').map(c => `<p class="small">${esc(c)}: income ${fmt(sum[c].income)}, expenses ${fmt(sum[c].expenses)} (kept separate)</p>`).join('')}</div>
  <div class="grid"><div class="card"><h2>Income by category</h2>${bars(core.incomeByCategory(list), 'g', 'ETB', 30)}</div><div class="card"><h2>Expenses by category</h2>${bars(core.expenseByCategory(list), 'o', 'ETB', 30)}</div></div>
  <div class="card"><h2>By account</h2><table class="stack"><thead><tr><th>Account</th><th class="num">Transactions</th><th class="num">In</th><th class="num">Out</th><th class="num">Charges</th></tr></thead><tbody>${byAcct.map(x => `<tr><td>${esc(x.a.name)}</td><td class="num">${x.n}</td><td class="num">${fmt(x.inn)}</td><td class="num">${fmt(x.out)}</td><td class="num">${fmt(x.charges)}</td></tr>`).join('')}</tbody></table></div>
  <div class="grid"><div class="card"><h2>Senders</h2>${bars(senders, 'g', 'ETB', 15)}</div><div class="card"><h2>Recipients</h2>${bars(recips, 'o', 'ETB', 15)}</div></div>
  <div class="card"><h2>Bank charges · ${fmt(s.charges)}</h2>${charges.map(txRow).join('') || '<p class="mut small">None.</p>'}</div>
  <div class="card"><h2>Internal transfers</h2>${transfers.map(txRow).join('') || '<p class="mut small">None.</p>'}</div>
  <div class="card"><h2>Recurring payments</h2>${core.recurringPayments().map(r => `<div class="small">${esc(r.name)} — ${r.count}× over ${r.months} months, ~${fmt(r.average)}</div>`).join('') || '<p class="mut small">None detected.</p>'}</div>
  <div class="card"><h2>Unidentified / needs review · ${unid.length}</h2>${unid.map(txRow).join('') || '<p class="mut small">None.</p>'}</div>`;
};

/* --- assistant --- */
PAGES.assistant = () => `<div class="top"><h1>Financial assistant</h1></div>
 <p class="mut small" style="margin-top:0">Answers come only from your recorded transactions and always list the records used. It never changes your data.</p>
 <div class="chips" style="margin-bottom:10px">${['How much did I spend today?', 'How much did I receive this month?', 'How much did I spend on fuel?', 'How much did I pay to Selam?', 'Which account has the highest balance?', 'Compare my spending this month and last month', 'Show all payments above 10,000', 'How much did I spend on bank charges?', 'Show all my internal transfers', 'Which transactions are still unidentified?'].map(x => `<button class="chip" data-act="askChip">${esc(x)}</button>`).join('')}</div>
 ${ui.chat.map(m => `<div class="card"><div class="small mut">${esc(m.q)}</div><div class="ans" style="margin-top:6px">${esc(m.a.text)}</div>${m.a.ids.length ? `<div style="margin-top:8px">${m.a.ids.slice(0, 30).map(id => core.tx(id)).filter(Boolean).map(txRow).join('')}${m.a.ids.length > 30 ? `<p class="small mut">…and ${m.a.ids.length - 30} more.</p>` : ''}</div>` : ''}</div>`).join('')}
 <form id="askForm" class="row" style="flex-wrap:nowrap;position:sticky;bottom:80px"><input id="askIn" placeholder="Ask about your money…" autocomplete="off"><button class="btn pri">Ask</button></form>`;

/* --- notifications --- */
PAGES.alerts = () => { const n = core.notifs(), pref = core.settings().notify;
  const labels = { received: 'Money received', sent: 'Money sent', recorded: 'Transaction recorded', review: 'Needs review', duplicate: 'Possible duplicate', transfer: 'Internal transfer identified', unusual: 'Unusual transaction', refund: 'Refund received', recurring: 'Recurring payment', failure: 'Collection failure', report: 'Report generated' };
  return `<div class="top"><h1>Notifications</h1><button class="btn sm" data-act="readAll">Mark all read</button></div>
  <div class="card">${n.length ? n.map(x => `<div class="tx" ${x.txId ? `data-act="open" data-id="${esc(x.txId)}"` : 'style="cursor:default"'}><div><div class="who" style="white-space:normal;font-weight:${x.read ? 500 : 800}">${esc(x.text)}</div><div class="meta">${esc(labels[x.type] || x.type)} · ${esc(new Date(x.at).toLocaleString())}</div></div><div></div></div>`).join('') : '<p class="mut">No notifications yet.</p>'}</div>
  <div class="card"><h2>What to notify me about</h2>${Object.keys(labels).map(k => `<label style="display:flex;gap:10px;align-items:center;font-size:15px;color:var(--ink);font-weight:600"><input type="checkbox" style="width:22px;min-height:22px" data-notif="${k}" ${pref[k] !== false ? 'checked' : ''}>${labels[k]}</label>`).join('')}
  <p class="small mut">Notifications appear inside FLOWTRACK. Phone push alerts and email need a separate server, which this version does not have.</p></div>`;
};

/* --- integrations / collection status --- */
PAGES.collection = () => {
  const st = core.settings(), raws = core.raws(), unrec = raws.filter(r => r.status === 'unrecognised');
  const lastBy = m => raws.filter(r => r.method === m).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
  const li = st.lastImport || {}, lastTx = core.txs().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))[0];
  const gaps = core.accounts().map(a => ({ a, g: core.balanceChain(a.id) })).filter(x => x.g.length);
  const card = (title, kind, kindCls, status, body) => `<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${title}</h2><span class="tag ${kindCls}">${kind}</span></div><div class="small" style="margin:6px 0">${status}</div>${body || ''}</div>`;
  const shortcutText = `@@ [Current Date — ISO 8601]\n[Shortcut Input → Content]\n---`;
  return `<div class="top"><h1>Integrations & collection status</h1></div>
  <div class="kpis"><div class="kpi"><span>Last transaction received</span><b style="font-size:15px">${lastTx ? esc(new Date(lastTx.createdAt).toLocaleString()) : '—'}</b></div>
   <div class="kpi"><span>Last iPhone inbox import</span><b style="font-size:15px">${li.shortcut ? esc(new Date(li.shortcut.at).toLocaleString()) : 'never'}</b></div>
   <div class="kpi"><span>Pending review</span><b>${core.reviewQueue().length}</b></div>
   <div class="kpi"><span>Unrecognised messages</span><b class="${unrec.length ? 'warn' : ''}">${unrec.length}</b></div>
   <div class="kpi"><span>Balance-chain gaps</span><b class="${gaps.length ? 'warn' : ''}">${gaps.reduce((x, y) => x + y.g.length, 0)}</b><span>${gaps.length ? 'possible missed SMS' : 'no missed SMS detected'}</span></div></div>
  <div class="banner"><b>How iPhone collection works — honestly.</b> iOS does not let any website or app read your SMS inbox. Instead, an iPhone <b>Shortcuts automation</b> runs by itself whenever a bank SMS arrives and sends that one message to your private FLOWTRACK inbox, which FLOWTRACK records automatically. Copy-and-paste and file import remain as backups, and balance-chain checks warn you if a message was missed.</div>

  <div class="card" style="border:2px solid var(--y)"><div class="row" style="justify-content:space-between"><h2 style="margin:0">iPhone → FLOWTRACK, live</h2><span class="tag ok">Fully automatic</span></div>
   <div class="small" style="margin:6px 0" id="inboxStatus">${inboxLine()}</div>
   <p class="small" style="margin:4px 0">${li['shortcut-live'] ? `Last delivery ${esc(new Date(li['shortcut-live'].at).toLocaleString())}: ${li['shortcut-live'].added} new.` : 'No messages delivered yet.'} FLOWTRACK checks your inbox when it opens and every minute while it is open.</p>
   <a class="btn pri" href="#phone">Open Phone setup</a></div>
  ${card('iPhone file inbox (offline backup method)', 'Automatic capture · one-tap import', '', li.shortcut ? `Last import ${esc(new Date(li.shortcut.at).toLocaleString())}: ${li.shortcut.added} new, ${li.shortcut.dup} already recorded.` : 'Not set up yet.',
    `<details><summary style="cursor:pointer;font-weight:700">Set it up (about 3 minutes, once per bank)</summary><ol class="steps" style="margin-top:12px">
     <li>Open <b>Shortcuts</b> → <b>Automation</b> tab → <b>+</b> (New Automation) → <b>Message</b>.</li>
     <li><b>Sender</b> → Choose → type the bank's sender exactly as it appears in Messages (often <code>127</code> for telebirr and <code>CBE</code> for Commercial Bank — check yours). Optionally set <b>Message Contains</b> to <code>ETB</code>.</li>
     <li>Select <b>Run Immediately</b> and turn off <b>Notify When Run</b>. Tap <b>Next</b> → <b>New Blank Automation</b>.</li>
     <li>Add action <b>Text</b>. Type <code>@@ </code>, insert the <b>Current Date</b> variable (tap it → Date Format: <b>ISO 8601</b>, include time), press return, insert <b>Shortcut Input</b> (tap it → choose <b>Content</b>), press return, then type <code>---</code>. It should read:<pre class="sms">${esc(shortcutText)}</pre></li>
     <li>Add action <b>Append to Text File</b>: Text = the Text above, File path = <code>FLOWTRACK/inbox.txt</code>, turn on <b>Make New Line</b>. (It goes in iCloud Drive › Shortcuts.) Tap <b>Done</b>.</li>
     <li>Repeat for each bank or wallet sender.</li>
     <li>Whenever you want your dashboard up to date: <a href="#add">Add SMS</a> → <b>Import iPhone inbox file</b> → iCloud Drive › Shortcuts › FLOWTRACK › inbox.txt. Duplicates are skipped automatically.</li></ol>
     <p class="small mut">What is automatic: capturing every matching SMS, with its arrival time, the moment it arrives — no tapping. What needs you: picking the file to import (iOS does not let a web page read iCloud files by itself). If the phone is locked, iOS may delay the automation until you unlock it. Test it with the next real SMS and check the import count here.</p></details>`)}
  ${card('Copy & paste', 'One tap', 'ok', lastBy('paste') ? 'Last used ' + esc(new Date(lastBy('paste').createdAt).toLocaleString()) : 'Ready.', '<a class="btn sm" href="#add">Paste a message</a>')}
  ${card('Bank statement import (CSV / Excel)', 'Manual', '', li.statement ? `Last import ${esc(new Date(li.statement.at).toLocaleString())}: ${li.statement.added} rows added.` : 'Ready. PDF statements must be exported to CSV/Excel first.', '<a class="btn sm" href="#add">Import a statement</a>')}
  ${card('Email notifications (Gmail / Outlook OAuth)', 'Not available yet', 'rv', 'Needs a small always-on server to hold the OAuth connection and receive mail. Not part of this version — nothing is connected.', '')}
  ${card('Bank APIs (CBE, telebirr)', 'Not available', 'rv', 'CBE and telebirr do not offer personal-account APIs to third-party apps. FLOWTRACK will not ask for your PIN, password or OTP.', '')}
  <div class="card"><h2>Configured financial senders</h2><p class="small mut" style="margin-top:0">For your own reference when creating automations.</p>
   ${st.senders.map((s, i) => `<div class="row" style="flex-wrap:nowrap;margin:4px 0"><input data-sender="provider" data-i="${i}" value="${esc(s.provider)}" placeholder="Provider"><input data-sender="sender" data-i="${i}" value="${esc(s.sender)}" placeholder="Sender name/number"><button class="btn sm" data-act="senderDel" data-i="${i}">Remove</button></div>`).join('')}
   <button class="btn sm" data-act="senderAdd" style="margin-top:6px">Add sender</button></div>
  ${gaps.length ? `<div class="card"><h2>Possible missed messages</h2>${gaps.map(x => `<p class="small">${esc(x.a.name)}: ${x.g.length} gap(s). See <a href="#accounts">Accounts</a>.</p>`).join('')}</div>` : ''}
  <div class="card"><h2>Unrecognised messages · ${unrec.length}</h2><p class="small mut" style="margin-top:0">Kept so nothing is silently discarded.</p>
   ${unrec.map(r => `<div class="pv"><pre class="sms">${esc(r.text)}</pre><div class="row"><button class="btn sm" data-act="rawManual" data-id="${esc(r.id)}">Enter manually</button><button class="btn sm" data-act="rawDismiss" data-id="${esc(r.id)}">Not a transaction</button></div></div>`).join('') || '<p class="mut small">None.</p>'}</div>`;
};

/* --- settings --- */
PAGES.prefs = () => { const st = core.settings();
  return `<div class="top"><h1>Settings</h1></div>
  <div class="card"><h2>Appearance</h2><div class="chips">${[['auto', 'Match device'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<button class="chip ${st.theme === v ? 'on' : ''}" data-act="theme" data-v="${v}">${l}</button>`).join('')}</div></div>
  <div class="card"><h2>Processing</h2><label style="display:flex;gap:10px;align-items:center;font-size:15px;color:var(--ink)"><input type="checkbox" style="width:22px;min-height:22px" data-set="autoSave" ${st.autoSave ? 'checked' : ''}>Save pasted messages automatically when FLOWTRACK is confident</label>
   <label>Confidence needed to record without review: ${Math.round(st.autoSaveThreshold * 100)}%</label><input type="range" min="0.5" max="1" step="0.05" value="${st.autoSaveThreshold}" data-set="autoSaveThreshold" style="padding:0"></div>
  <div class="card"><h2>Your data</h2><p class="small mut" style="margin-top:0">${backend === 'api' ? 'Stored on your own FLOWTRACK server (your Supabase project). Only someone with your password can open it.' : backend === 'cloud' ? 'Stored in your private FLOWTRACK database. Only you can read it — not even the page owner can open another person’s data.' : 'Stored only in this browser on this device. Export a backup regularly.'}</p>
   <div class="row"><button class="btn sm" data-act="backup">Download backup (.json)</button><label class="btn sm" style="margin:0;color:var(--ink)">Restore backup<input type="file" accept=".json,application/json" data-act="restore" style="display:none"></label></div>
   <label>Delete original SMS text older than (days) — transactions are kept</label><div class="row" style="flex-wrap:nowrap"><input id="retDays" inputmode="numeric" value="${st.retentionDays || ''}" placeholder="e.g. 365"><button class="btn sm" data-act="purge">Delete old SMS</button></div>
   <label>Delete everything — type DELETE</label><div class="row" style="flex-wrap:nowrap"><input id="wipe"><button class="btn sm danger" data-act="wipe">Erase all data</button></div></div>
  ${WEB ? `<div class="card"><h2>Account</h2><p class="small mut" style="margin-top:0">Signed in on this device. Changing your password signs out every device.</p><div class="row"><button class="btn sm" data-act="setupMode">Change password</button><button class="btn sm danger" data-act="signOut">Sign out</button></div></div>` : ''}
  <div class="card"><h2>Security</h2><ul class="small" style="margin:0;padding-left:18px"><li>FLOWTRACK never asks for bank PINs, passwords or OTPs.</li><li>Account numbers are shown masked.</li><li>Every edit is recorded in the transaction's audit history; account and rule changes in the audit log below.</li><li>Only messages you paste or import are processed.</li></ul>
   <details><summary class="small" style="cursor:pointer;margin-top:8px">Audit log</summary>${((core.s.get('meta_audit') || {}).items || []).slice(0, 100).map(a => `<div class="small"><span class="mut">${esc(new Date(a.at).toLocaleString())}</span> ${esc(a.action)} — ${esc(a.detail)}</div>`).join('') || '<p class="small mut">Empty.</p>'}</details></div>`;
};

/* ------------------------------------------------------------ exports */
async function saveFile(filename, data) {
  if (WEB) {
    try {
      const blob = data instanceof Blob ? data : new Blob([data], { type: /\.csv$/.test(filename) ? 'text/csv' : /\.json$/.test(filename) ? 'application/json' : /\.pdf$/.test(filename) ? 'application/pdf' : 'application/octet-stream' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (e) { toast('Download failed: ' + e.message); }
    return;
  }
  if (!downloads) { showCopy(filename, typeof data === 'string' ? data : null); return; }
  try { await downloads.save({ filename, data }); }
  catch (e) { if (e && e.code === 'declined') return; if (typeof data === 'string') showCopy(filename, data); else toast('Could not save the file here (' + (e && e.code || e) + '). Try on a computer.'); }
}
function showCopy(name, text) {
  if (text == null) { toast('Downloads are not available in this view.'); return; }
  $('#panel').innerHTML = `<div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(name)}</h2><button class="btn sm" data-act="close">Close</button></div><p class="small mut">Select and copy the text below.</p><textarea id="copyBox" style="min-height:300px">${esc(text)}</textarea><button class="btn pri" data-act="copy">Copy</button>`;
  $('#sheet').classList.add('open');
}
function txRows(list) {
  return list.map(t => { const [f, to] = sides(t); return { Date: t.date, Time: t.time, Reference: t.reference, Provider: t.providerName, Account: acctName(t.accountId), Sender: f, Recipient: to, Description: t.description || (t.details && t.details.goods) || '', Category: t.category || '', Direction: t.type === 'transfer' ? 'transfer-' + t.direction : t.direction, Amount: t.amount, Charges: t.chargesTotal || 0, 'Total movement': core.movement(t), Currency: t.currency, 'Balance after': t.balanceAfter, Status: core.needsReview(t) ? 'needs review' : 'recorded', 'Amount source': t.amount == null ? 'MISSING in message' : t.method === 'manual' ? 'entered' : 'from message', Notes: t.notes || '' }; });
}
function toCSV(rows) {
  if (!rows.length) return 'No data\n';
  const h = Object.keys(rows[0]), q = v => v == null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
  return '﻿' + h.join(',') + '\n' + rows.map(r => h.map(k => q(r[k])).join(',')).join('\n') + '\n';
}
async function toXLSX(sheets) {
  await loadScript(XLSX_SRC);
  const wb = window.XLSX.utils.book_new();
  Object.entries(sheets).forEach(([n, rows]) => window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(rows.length ? rows : [{ Note: 'No data' }]), n.slice(0, 31)));
  return window.XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
}
async function exportReport(fmtKind) {
  const { rg, list, s } = reportData(), name = 'FLOWTRACK-report-' + (rg[0] === '0000-01-01' ? 'all' : rg[0] + '_' + rg[1]);
  const summary = [['Income', s.income], ['Expenses - payments', s.expensePrincipal], ['Expenses - bank charges', s.charges], ['Total expenses', s.expenses], ['Net cash flow', s.net], ['Internal transfers (excluded)', s.transfersOut], ['Transactions with missing amount (not counted)', s.unresolvedCount]].map(([k, v]) => ({ Item: k, 'Amount (ETB)': v }));
  const cats = core.expenseByCategory(list).map(r => ({ Category: r.key, Expenses: r.value })).concat(core.incomeByCategory(list).map(r => ({ Category: r.key, Income: r.value })));
  try {
    if (fmtKind === 'csv') await saveFile(name + '.csv', toCSV(txRows(list)));
    else if (fmtKind === 'xlsx') await saveFile(name + '.xlsx', await toXLSX({ Summary: summary, Categories: cats, Transactions: txRows(list) }));
    else {
      await loadScript(JSPDF_SRC); await loadScript(AUTOTABLE_SRC);
      const doc = new window.jspdf.jsPDF({ unit: 'pt', format: 'a4' });
      doc.setFontSize(18); doc.text('FLOWTRACK financial report', 40, 50);
      doc.setFontSize(10); doc.text('Period: ' + (rg[0] === '0000-01-01' ? 'all recorded transactions' : rg[0] + ' to ' + rg[1]) + ' · generated ' + new Date().toLocaleString(), 40, 68);
      doc.text('All figures are stated in your messages or entered by you. Missing amounts are listed, never estimated.', 40, 82);
      doc.autoTable({ startY: 96, head: [['Item', 'Amount (ETB)']], body: summary.map(r => [r.Item, fmt(r['Amount (ETB)'], 2)]), styles: { fontSize: 9 } });
      doc.autoTable({ head: [['Category', 'Expenses', 'Income']], body: cats.map(r => [r.Category, r.Expenses != null ? fmt(r.Expenses) : '', r.Income != null ? fmt(r.Income) : '']), styles: { fontSize: 9 } });
      doc.autoTable({ head: [['Date', 'Account', 'Counterparty', 'Category', 'Dir', 'Amount', 'Charges']], body: txRows(list).map(r => [r.Date || '', r.Account, r.Direction === 'in' ? r.Sender : r.Recipient, r.Category, r.Direction, r.Amount == null ? 'MISSING' : fmt(r.Amount), r.Charges ? fmt(r.Charges) : '']), styles: { fontSize: 8 } });
      await saveFile(name + '.pdf', doc.output('arraybuffer'));
    }
    core.notify('report', 'Report generated: ' + name + '.' + fmtKind);
  } catch (e) { toast('Export failed: ' + e.message); }
}

/* ------------------------------------------------------------ events */
const ACT = {
  open: el => openTx(el.dataset.id), close: () => closeSheet(), contact: el => openContact(el.dataset.key),
  period: el => { ui[el.dataset.key] = el.dataset.v; ui.txPage = 0; render(); },
  page: el => { ui.txPage += +el.dataset.v; render(); },
  saveSms: () => { const t = $('#smsBox').value; if (!t.trim()) return; saveMessages(t, 'paste'); ui.preview = []; ui.draft = ''; render(); },
  clearSms: () => { ui.preview = []; ui.draft = ''; render(); },
  own: el => { core.updateAccount(el.dataset.id, { owned: el.dataset.v === '1' }); toast(el.dataset.v === '1' ? 'Marked as your account.' : 'Marked as not yours.'); render(); },
  link: el => { core.linkTransfer(el.dataset.a, el.dataset.b, true); core.confirmTx(el.dataset.a); core.confirmTx(el.dataset.b); toast('Linked as an internal transfer. Fees stay as expenses.'); render(); },
  notTransfer: el => { core.updateTx(el.dataset.id, { notTransfer: true }); render(); },
  useSuggest: el => { const t = core.tx(el.dataset.id); core.updateTx(t.id, { amount: t.principalSuggestion }); toast('Amount set to ' + fmt(t.principalSuggestion) + ' (you confirmed it).'); render(); },
  setAmt: el => { const v = parseFloat(($('#amt-' + el.dataset.id).value || '').replace(/,/g, '')); if (!(v > 0)) return toast('Enter a valid amount.'); core.updateTx(el.dataset.id, { amount: Math.round(v * 100) / 100 }); render(); },
  notDup: el => { core.dismissDuplicate(el.dataset.id); render(); },
  del: el => { if (ui.confirmDel !== el.dataset.id) { ui.confirmDel = el.dataset.id; if ($('#sheet').classList.contains('open')) openTx(el.dataset.id); else render(); return; } core.deleteTx(el.dataset.id); ui.confirmDel = null; closeSheet(); toast('Deleted. Recorded in the audit log.'); render(); },
  who: el => {
    const v = $('#who-' + el.dataset.id).value.trim(); if (!v) return;
    const t = core.tx(el.dataset.id);
    if (t.contactKey && t.counterpartyKind !== 'institution') core.updateContact(t.contactKey, { displayName: v });
    else { const key = 'n:' + v.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); core.touchContact(key, { counterparty: { name: v, kind: 'person' } }); core.updateTx(t.id, { contactKey: key, counterpartyName: v }); }
    toast('Saved. Future messages from this contact will show “' + v + '”.'); render();
  },
  mark: el => { const t = core.tx(el.dataset.id); core.updateTx(t.id, { type: el.dataset.v === 'in' ? 'income' : 'expense', direction: t.direction || el.dataset.v }); render(); },
  confirm: el => { const t = core.tx(el.dataset.id); if (t.amount == null) return toast('Enter the amount first — FLOWTRACK will not guess it.'); core.confirmTx(el.dataset.id); toast('Confirmed.'); if ($('#sheet').classList.contains('open')) openTx(el.dataset.id); render(); },
  unlink: el => { core.unlinkTransfer(el.dataset.id); closeSheet(); render(); },
  reconcile: el => { const v = parseFloat(($('#rec-' + el.dataset.id).value || '').replace(/,/g, '')); if (isNaN(v)) return toast('Enter the balance shown by your bank.'); const d = core.reconcile(el.dataset.id, v, false); toast(d ? 'Difference of ' + fmt(d) + ' recorded. Check the balance gaps and review queue.' : 'Balances match.'); render(); },
  catAdd: el => { const k = el.dataset.k, v = $('#new-' + k).value.trim(); if (!v) return; const c = core.categories(); if (!c[k].includes(v)) c[k].push(v); core.saveCategories(c); render(); },
  catDel: el => { const c = core.categories(); c[el.dataset.k].splice(+el.dataset.i, 1); core.saveCategories(c); render(); },
  ruleDel: el => { core.deleteRule(el.dataset.id); render(); },
  askChip: el => ask(el.textContent),
  readAll: () => { core.markNotifsRead(); render(); },
  senderAdd: () => { const st = core.settings(); st.senders.push({ provider: '', sender: '' }); core.saveSettings({ senders: st.senders }); render(); },
  senderDel: el => { const st = core.settings(); st.senders.splice(+el.dataset.i, 1); core.saveSettings({ senders: st.senders }); render(); },
  rawDismiss: el => { const r = core.s.get(el.dataset.id); r.status = 'dismissed'; core.s.put(r.id, r); render(); },
  rawManual: el => { const r = core.s.get(el.dataset.id); r.status = 'manual'; core.s.put(r.id, r); location.hash = '#add'; setTimeout(() => { const f = $('#manual'); if (f) { f.notes.value = r.text.slice(0, 200); f.scrollIntoView(); } }, 60); },
  theme: el => { core.saveSettings({ theme: el.dataset.v }); applyTheme(); render(); },
  backup: () => saveFile('FLOWTRACK-backup-' + today() + '.json', JSON.stringify(core.exportAll(), null, 1)),
  purge: () => { const d = parseInt($('#retDays').value, 10); if (!(d > 0)) return toast('Enter a number of days.'); core.saveSettings({ retentionDays: d }); toast(core.purgeRawOlderThan(d) + ' original messages deleted.'); render(); },
  wipe: () => { if ($('#wipe').value !== 'DELETE') return toast('Type DELETE to confirm.'); [...mem.keys()].forEach(k => Store.del(k)); toast('All data erased.'); render(); },
  exportTx: async el => { const rows = txRows(filteredTxs()); try { el.dataset.fmt === 'csv' ? await saveFile('FLOWTRACK-transactions-' + today() + '.csv', toCSV(rows)) : await saveFile('FLOWTRACK-transactions-' + today() + '.xlsx', await toXLSX({ Transactions: rows })); } catch (e) { toast('Export failed: ' + e.message); } },
  report: el => exportReport(el.dataset.fmt),
  stmtImport: () => { stmtImport(); render(); }, stmtCancel: () => { ui.stmt = null; render(); },
  syncNow: () => { autoSync = true; syncInbox(true); },
  rotateKey: () => { if (!keyBusy) rotateKey(); },
  reread: el => { const r = core.reparseTx(el.dataset.id); const W = { amount: 'amount', charges: 'fees', total: 'total', balanceAfter: 'balance', accountId: 'account', counterpartyName: 'sender/recipient', reference: 'reference', direction: 'direction', date: 'date', time: 'time', provider: 'bank' };
    const words = [...new Set(r.ok ? r.changed.map(f => W[f]).filter(Boolean) : [])];
    toast(r.ok ? (words.length ? 'Re-read the original SMS — updated: ' + words.join(', ') + '.' : 'Re-read the original SMS — everything already matched.') : 'There is no original message to re-read.'); refreshAfterEdit(el.dataset.id); },
  acctTx: el => { ui.txAcct = el.dataset.id; ui.period = 'all'; ui.txPage = 0; location.hash = '#transactions'; },
  matchOpening: el => { const id = el.dataset.id; if (ui.confirmMatch !== id) { ui.confirmMatch = id; ui.openAcct = id; render(); return; } ui.confirmMatch = null; const v = core.matchOpeningToBank(id); toast(v == null ? 'No bank balance to match yet.' : 'Opening balance set to ' + fmt(v) + '. FLOWTRACK now matches the bank.'); render(); },
  restore: el => { const id = el.dataset.id, sel = document.getElementById('rest-' + id); const r = core.restoreTx(id, sel ? sel.value : null); ui.showTrash = true; toast(r.ok ? 'Restored. It is in Needs review so you can check it.' : r.reason === 'account_missing' ? 'Choose an account to put it on.' : 'Could not restore: ' + r.reason); render(); },
  delAcct: el => {
    const id = el.dataset.id, sel = document.getElementById('delmove-' + id), choice = sel ? sel.value : (ui.delChoice || '');
    ui.openAcct = id;
    const n = core.accountTxs(id).length;
    if (n && !choice) return toast('First choose where its transactions should go.');
    if (ui.confirmDelAcct !== id) { ui.confirmDelAcct = id; ui.delChoice = choice; render(); const s2 = document.getElementById('delmove-' + id); if (s2) s2.value = choice; return; }
    const r = core.deleteAccount(id, choice && choice !== '__delete__' ? choice : null, choice === '__delete__');
    ui.confirmDelAcct = null;
    toast(r.ok ? 'Account deleted' + (r.moved ? ' — ' + r.moved + ' transaction(s) moved' : r.deleted ? ' — ' + r.deleted + ' transaction(s) deleted' : '') + '.' : 'Not deleted: ' + r.reason);
    render();
  },
  processNow: async () => { try { await api('/process', { method: 'POST' }); await apiPull(); await apiRefreshStatus(); toast('Recorded.'); } catch (e) { toast('Could not record now: ' + e.message); } },
  loginMode: () => showLogin('login'), setupMode: () => showLogin('setup'),
  signOut: async () => { try { await api('/logout', { method: 'POST' }); } catch (e) { } mem.clear(); signOutLocal(); },
  saveKey: () => { const v = ($('#keyIn').value || '').trim(); if (!/^ft_[0-9a-f]{20,}$/.test(v)) return toast('That does not look like a FLOWTRACK key (it starts with ft_).'); core.saveSettings({ ingestKey: v, ingestKeyAt: new Date().toISOString() }); toast('Key saved privately.'); render(); },
  copyText: async el => { const v = el.dataset.v; try { await navigator.clipboard.writeText(v); toast('Copied.'); } catch (e) { showCopy('Copy this', v); } },
  copy: async () => { try { await navigator.clipboard.writeText($('#copyBox').value); toast('Copied.'); } catch (e) { $('#copyBox').select(); toast('Select all and copy.'); } }
};
function ask(q) { q = (q || '').trim(); if (!q) return; ui.chat.unshift({ q, a: core.ask(q) }); ui.chat = ui.chat.slice(0, 20); render(); }

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el && ACT[el.dataset.act] && !/^(SELECT|INPUT)$/.test(el.tagName)) { if (el.tagName === 'A') e.preventDefault(); ACT[el.dataset.act](el, e); }
  if (e.target.id === 'sheet') closeSheet();
});
document.addEventListener('change', async e => {
  const el = e.target, d = el.dataset;
  if (d.act === 'cat' && el.value) { const n = core.setCategory(d.id, el.value, true); toast('Category saved and remembered' + (n ? ' — also applied to ' + n + ' other transaction(s)' : '') + '.'); refreshAfterEdit(d.id); }
  else if (d.act === 'type') { core.updateTx(d.id, { type: el.value }); refreshAfterEdit(d.id); }
  else if (d.act === 'date' && el.value) { core.updateTx(d.id, { date: el.value, dateSource: 'entered' }); refreshAfterEdit(d.id); }
  else if (d.act === 'amount') { const v = parseFloat(el.value.replace(/,/g, '')); if (v > 0) { core.updateTx(d.id, { amount: Math.round(v * 100) / 100 }); refreshAfterEdit(d.id); } }
  else if (d.act === 'note') { core.updateTx(d.id, { notes: el.value }); }
  else if (d.act === 'fees') { const v = el.value.trim() === '' ? 0 : parseFloat(el.value.replace(/,/g, '')); if (v >= 0) { core.setFees(d.id, v); toast('Fees saved.'); refreshAfterEdit(d.id); } }
  else if (d.act === 'balanceAfter') { const v = el.value.trim() === '' ? null : parseFloat(el.value.replace(/,/g, '')); if (v === null || !isNaN(v)) { core.updateTx(d.id, { balanceAfter: v }); toast('Balance saved.'); refreshAfterEdit(d.id); } }
  else if (d.act === 'cpName' && el.value.trim()) { core.setCounterparty(d.id, el.value); toast('Saved.'); refreshAfterEdit(d.id); }
  else if (d.act === 'markTransfer' && el.value) {
    const t = core.tx(d.id); if (t.amount == null) return toast('Set the amount first.');
    const mirror = core.addManual({ accountId: el.value, direction: t.direction === 'in' ? 'out' : 'in', amount: t.amount, date: t.date, time: t.time, description: 'Other side of transfer (added by you)', method: 'manual' });
    core.linkTransfer(t.id, mirror.id, true); core.confirmTx(t.id); core.confirmTx(mirror.id); toast('Recorded as an internal transfer.'); render();
  }
  else if (d.act === 'moveTx' && el.value) { const t = core.moveTx(d.id, el.value); if (t) toast('Moved to ' + acctName(el.value) + '.'); refreshAfterEdit(d.id); }
  else if (d.acctnum !== undefined) { ui.openAcct = d.acctnum; }
  if (d.acctnum !== undefined) { const v = el.value.trim(); if (/^•+\d{4}$/.test(v)) return; core.setAccountNumber(d.acctnum, v); toast('Account number saved.'); render(); }
  else if (d.acct) { ui.openAcct = d.id; let v = el.value; if (d.acct === 'openingBalance') v = v === '' ? null : parseFloat(v.replace(/,/g, '')); if (d.acct === 'owned') v = v === '' ? null : v === '1'; core.updateAccount(d.id, { [d.acct]: v }); render(); }
  else if (d.catname) { const c = core.categories(); c[d.catname][+d.i] = el.value.trim(); core.saveCategories(c); }
  else if (d.contact) { core.updateContact(d.key, { [d.contact]: d.contact === 'labels' ? el.value.split(',').map(x => x.trim()).filter(Boolean) : el.value }); render(); }
  else if (d.notif) { const st = core.settings(); st.notify[d.notif] = el.checked; core.saveSettings({ notify: st.notify }); }
  else if (d.set) { core.saveSettings({ [d.set]: el.type === 'checkbox' ? el.checked : parseFloat(el.value) }); render(); }
  else if (d.sender) { const st = core.settings(); st.senders[+d.i][d.sender] = el.value; core.saveSettings({ senders: st.senders }); }
  else if (d.stmt) { ui.stmt.map[d.stmt] = el.value; }
  else if (d.bind && el.tagName === 'SELECT') { ui[d.bind] = el.value; ui.txPage = 0; render(); }
  else if (d.bind && el.type === 'date') { ui[d.bind] = el.value; render(); }
  else if (d.act === 'inboxFile' && el.files[0]) { const txt = await el.files[0].text(); saveMessages(txt, 'shortcut'); render(); }
  else if (d.act === 'restore' && el.files[0]) { try { const n = core.importAll(JSON.parse(await el.files[0].text())); toast('Restored ' + n + ' records.'); render(); } catch (err) { toast('Restore failed: ' + err.message); } }
  else if (d.act === 'stmtFile' && el.files[0]) {
    const f = el.files[0]; let rows;
    try {
      if (/\.xlsx?$/i.test(f.name)) { await loadScript(XLSX_SRC); const wb = window.XLSX.read(await f.arrayBuffer(), { cellDates: true }); rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' }); }
      else rows = parseCSV(await f.text());
      const hi = rows.findIndex(r => r.filter(x => String(x).trim()).length >= 3); rows = rows.slice(Math.max(0, hi));
      const h = rows[0].map(x => String(x).toLowerCase());
      ui.stmt = { name: f.name, rows, map: { date: guessCol(h, /date/), desc: guessCol(h, /desc|narr|detail|particular|remark/), amount: guessCol(h, /^amount$/), debit: guessCol(h, /debit|withdraw|out/), credit: guessCol(h, /credit|deposit|\bin\b/), balance: guessCol(h, /balance/), ref: guessCol(h, /ref/), account: (core.accounts()[0] || {}).id, dateOrder: 'dmy' } };
    } catch (err) { toast('Could not read file: ' + err.message); }
    render();
  }
});
function refreshAfterEdit(id) { if ($('#sheet').classList.contains('open') && $('#panel').dataset.id === id) openTx(id); render(); }
let inputTimer;
document.addEventListener('input', e => {
  const el = e.target;
  if (el.id === 'smsBox') { clearTimeout(inputTimer); inputTimer = setTimeout(() => { parsePreview(el.value); $('#preview').innerHTML = previewHtml(); const b = document.querySelector('[data-act=saveSms]'); if (b) { b.disabled = !ui.preview.length; b.textContent = 'Save ' + (ui.preview.length > 1 ? ui.preview.length + ' transactions' : 'transaction'); } }, 200); }
  else if (el.dataset.bind && el.tagName === 'INPUT' && el.type !== 'date') { ui[el.dataset.bind] = el.value; ui.txPage = 0; clearTimeout(inputTimer); inputTimer = setTimeout(() => { const pos = el.selectionStart; render(); const n = document.querySelector(`[data-bind="${el.dataset.bind}"]`); if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch (x) { } } }, 250); }
});
document.addEventListener('paste', e => {
  if (e.target.id !== 'smsBox' || !core.settings().autoSave) return;
  setTimeout(() => {
    const text = e.target.value; parsePreview(text);
    const thr = core.settings().autoSaveThreshold;
    if (ui.preview.length && ui.preview.every(x => x.p.confidence >= thr && x.p.amount != null)) { saveMessages(text, 'paste'); ui.preview = []; ui.draft = ''; e.target.blur(); render(); }
    else { $('#preview').innerHTML = previewHtml(); render(); }
  }, 0);
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, fd = Object.fromEntries(new FormData(f));
  if (f.id === 'manual') { if (!(parseFloat(fd.amount) > 0)) return toast('Enter an amount.'); core.addManual(Object.assign(fd, { amount: parseFloat(fd.amount.replace(/,/g, '')), charges: parseFloat((fd.charges || '0').replace(/,/g, '')) || 0 })); toast('Saved.'); render(); }
  else if (f.id === 'addAcct') { core.addAccount(fd); toast('Account added.'); render(); }
  else if (f.id === 'askForm') ask($('#askIn').value);
  else if (f.id === 'loginForm') { (async () => { const b = f.querySelector('button'); b.disabled = true; b.textContent = 'Signing in…'; try { if (await webLogin(fd.password)) await afterLogin(); } catch (err) { $('#loginMsg').textContent = 'Cannot reach the server: ' + err.message; } b.disabled = false; b.textContent = 'Sign in'; })(); }
  else if (f.id === 'setupForm') {
    if (fd.password !== fd.password2) { $('#loginMsg').textContent = 'The two passwords are different.'; return; }
    (async () => {
      try {
        const r = await api('/password', { method: 'POST', body: { key: fd.key.trim(), password: fd.password } });
        if (r.status === 'bad_key') return $('#loginMsg').textContent = 'That key is not active. Check you copied all of it (it starts with ft_).';
        if (r.status === 'weak_password') return $('#loginMsg').textContent = 'Use at least 8 characters.';
        if (r.status !== 'ok') return $('#loginMsg').textContent = 'Could not save: ' + (r.message || r.status);
        window.__ftAuthState = { has_password: true };
        if (await webLogin(fd.password)) await afterLogin();
      } catch (err) { $('#loginMsg').textContent = 'Cannot reach the server: ' + err.message; }
    })();
  }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });
window.addEventListener('hashchange', () => { ui.confirmDel = null; closeSheet(); render(); window.scrollTo(0, 0); });

function render() {
  try {
    const r = route(), active = document.activeElement;
    if (active && active.id === 'smsBox' && r === 'add') { nav(); return; } // don't wipe what the user is typing
    nav();
    $('#main').innerHTML = (PAGES[r] || PAGES.dashboard)();
    if (!WEB) $('#main').insertAdjacentHTML('afterbegin', `<div class="banner" style="background:var(--y);color:var(--yink)"><b>FLOWTRACK now has its own website:</b> <a href="${SITE_URL}" target="_blank" rel="noopener">${SITE_URL}</a> — it records your bank SMS the moment they arrive, without Claude. Your settings and key are already there. This Claude copy no longer receives new messages.</div>`);
    else if (backend === 'local') $('#main').insertAdjacentHTML('afterbegin', '<div class="banner w">Your private cloud database is not reachable in this view, so data is saved <b>on this device only</b>. Open FLOWTRACK from your Claude account to sync across devices.</div>');
    setSync();
    const s2 = $('#sync2'); if (s2) s2.textContent = $('#sync').textContent;
    if (r === 'phone') drawQR();
  } catch (err) {
    $('#main').innerHTML = `<div class="card"><h2>Something went wrong</h2><p class="small">${esc(err.message)}</p><p class="small mut">Your data is safe. <a href="#dashboard">Go to dashboard</a> or download a backup from Settings.</p></div>`;
    console.error(err);
  }
}

(async () => {
  await initStorage();
  try { if (window.claude && window.claude.use) downloads = await window.claude.use('downloads'); } catch (e) { downloads = null; }
  applyTheme();
  render();
  setSync();
  try { if (window.claude && window.claude.use) mcp = await window.claude.use('mcp'); } catch (e) { mcp = null; }
  if (mcp && !WEB && false) {
    syncInbox(false);
    setInterval(() => { if (document.visibilityState === 'visible') syncInbox(false); }, 60000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncInbox(false); });
  }
  render();
})();
}
