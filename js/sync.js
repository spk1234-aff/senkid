// Cloud sync through the teacher's own Google Drive (hidden app folder).
// Each notebook record, each page and each PDF is one file in Drive; newer `updated` wins.
import * as db from './db.js';
import { prefs, savePrefs, toolPrefs, applyToolPrefs } from './prefs.js';
import { blobToDataURL, dataURLToBlob } from './images.js';
import { toast } from './ui.js';

// OAuth client (Google Cloud project of the teacher). Can be overridden in settings.
export const DEFAULT_CLIENT_ID = '991820377436-rhlp8jjecl11j10svd76736nejhacqi0.apps.googleusercontent.com';
const SCOPES = 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file openid email';
const API = 'https://www.googleapis.com/drive/v3', UP = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_KEY = 'senkid.gtoken';
const appUrl = () => new URL('./', location.href).href;

export const sync = {
  state: 'off', // off | idle | syncing | error | auth
  email: '', lastSync: 0, error: '', progress: '', listeners: new Set(), app: null,
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { for (const fn of this.listeners) try { fn(this); } catch { } },
};
function setState(st, extra = {}) { Object.assign(sync, { state: st }, extra); sync.emit(); }

// ---------- token ----------
function readToken() { try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null'); return t && t.exp > Date.now() + 30e3 ? t : null; } catch { return null; } }
function clientId() { return prefs.sync?.clientId || DEFAULT_CLIENT_ID; }
export function connected() { return !!prefs.sync?.on; }
export function tokenOk() { return !!readToken(); }
export function accessToken() { return readToken()?.t || null; } // the Google OAuth token (for Firebase sign-in in the studio link)

// Renewing the Google token means a full round trip to accounts.google.com and back (the page reloads), so it must
// never happen while the teacher is in the middle of something: writing, recording, or teaching on the TV link.
export function busyNow(app = sync.app, { manual = false } = {}) {
  const ed = app?.editor;
  if (app?.recorder?.active || app?.audio?.active) return 'กำลังอัดอยู่';
  if (app?.broadcast?.connected) return 'ทีวีเชื่อมอยู่';
  if (ed?.live) return 'กำลังเขียน';
  if (manual) return ''; // the teacher asked for it: only recording / the TV link stand in the way
  if (ed && (ed.dirty?.size || Date.now() - (ed.lastInput || 0) < 3 * 60e3)) return 'กำลังเขียน';
  if (document.querySelector('.dialog, .sheet, .lplayer')) return 'มีหน้าต่างเปิดอยู่';
  return '';
}
const SILENT_KEY = 'senkid.silentTry';
function silentInfo() { try { return JSON.parse(localStorage.getItem(SILENT_KEY) || '{"t":0,"fails":0}'); } catch { return { t: 0, fails: 0 }; } }
function silentAllowed() { const i = silentInfo(); const wait = i.fails >= 3 ? 30 * 60e3 : 5 * 60e3; return Date.now() - i.t > wait; }
function noteSilent(ok) { const i = silentInfo(); localStorage.setItem(SILENT_KEY, JSON.stringify({ t: Date.now(), fails: ok ? 0 : i.fails + 1 })); }
// what the teacher wants once the app is free: a renewal they asked for while busy
let wantAuth = false;
// top-level redirect to Google (works in Safari and in the home-screen app; no popups)
export function signIn({ silent = false } = {}) {
  const id = clientId(); if (!id) { toast('ยังไม่ได้ตั้งค่า Client ID ของ Google (ตั้งค่า > ซิงก์)', 4000, 'warn'); return; }
  const state = Math.random().toString(36).slice(2);
  sessionStorage.setItem('senkid.oauth', JSON.stringify({ state, silent, back: location.pathname + location.search }));
  const q = new URLSearchParams({ client_id: id, redirect_uri: appUrl(), response_type: 'token', scope: SCOPES, include_granted_scopes: 'true', state });
  if (silent) { q.set('prompt', 'none'); if (prefs.sync?.email) q.set('login_hint', prefs.sync.email); noteSilent(false); /* counted as a failure until the token comes back */ }
  else q.set('prompt', 'select_account');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + q;
}
// call once at startup: picks up the token from the URL hash after Google sends us back
export async function handleRedirect() {
  if (!/[#&]access_token=|[#&]error=/.test(location.hash)) return false;
  const h = new URLSearchParams(location.hash.slice(1));
  let pending = null; try { pending = JSON.parse(sessionStorage.getItem('senkid.oauth') || 'null'); } catch { }
  sessionStorage.removeItem('senkid.oauth');
  history.replaceState(null, '', location.pathname + location.search);
  if (!pending || h.get('state') !== pending.state) return false;
  if (h.get('error')) { if (!pending.silent) toast('เชื่อมต่อ Google ไม่สำเร็จ: ' + h.get('error'), 4000, 'warn'); setState('auth', { error: h.get('error') }); return true; }
  const tok = { t: h.get('access_token'), exp: Date.now() + (+h.get('expires_in') || 3600) * 1000, scope: h.get('scope') || '' };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(tok)); noteSilent(true);
  prefs.sync = { ...(prefs.sync || {}), on: true }; savePrefs();
  try { const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + tok.t } }); if (r.ok) { const u = await r.json(); prefs.sync.email = u.email || ''; savePrefs(); } } catch { }
  setState('idle', { email: prefs.sync.email });
  try { (await import('./lock.js')).afterSignIn(sync.app); } catch { }
  if (!pending.silent) toast('เชื่อม Google Drive แล้ว · สมุดจะซิงก์อัตโนมัติ', 3000);
  return true;
}
export function disconnect() { localStorage.removeItem(TOKEN_KEY); prefs.sync = { ...(prefs.sync || {}), on: false }; savePrefs(); setState('off'); import('./lock.js').then(m => { if (m.enforceAccountRule()) { toast('ตัดการเชื่อม Google แล้ว · เครื่องนี้กลับเป็นโหมดนักเรียน', 3500); sync.app?.library?.render?.(); } }).catch(() => { }); }

// ---------- Drive helpers ----------
async function gfetch(url, opt = {}, retry = true) {
  const tok = readToken(); if (!tok) throw Object.assign(new Error('auth'), { auth: true });
  const r = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + tok.t } });
  if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); throw Object.assign(new Error('auth'), { auth: true }); }
  if (r.ok) return r;
  const err = await driveError(r, 'Drive');
  if ((r.status === 429 || r.status >= 500 || RATE.has(err.reason)) && retry) { await new Promise(res => setTimeout(res, 2000)); return gfetch(url, opt, false); }
  throw err;
}
// Google's error body says *why* (e.g. 403 = Drive full / rate limit / school policy) — show that in Thai
const RATE = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'sharingRateLimitExceeded']);
const REASON_TH = {
  storageQuotaExceeded: 'พื้นที่ Google Drive เต็ม — ลบไฟล์ใน Drive หรือขอพื้นที่เพิ่มจากผู้ดูแลระบบโรงเรียน',
  quotaExceeded: 'พื้นที่ Google Drive เต็ม — ลบไฟล์ใน Drive หรือขอพื้นที่เพิ่มจากผู้ดูแลระบบโรงเรียน',
  userRateLimitExceeded: 'ส่งข้อมูลถี่เกินไป รอสักครู่แล้วลองใหม่', rateLimitExceeded: 'ส่งข้อมูลถี่เกินไป รอสักครู่แล้วลองใหม่',
  dailyLimitExceeded: 'ใช้ Drive ครบโควตาวันนี้แล้ว ลองใหม่พรุ่งนี้',
  domainPolicy: 'ผู้ดูแลระบบโรงเรียนไม่อนุญาตให้แอปนี้ใช้ Google Drive',
  insufficientPermissions: 'สิทธิ์ Google ไม่พอ — ตัดการเชื่อมต่อแล้วเชื่อมใหม่',
};
async function driveError(r, prefix) {
  let reason = '', msg = '';
  try { const j = JSON.parse(await r.text()); reason = j.error?.errors?.[0]?.reason || j.error?.status || ''; msg = j.error?.message || ''; } catch {}
  const th = REASON_TH[reason];
  return Object.assign(new Error(th || `${prefix} ${r.status}${reason ? ' ' + reason : ''}${msg ? ': ' + msg.slice(0, 160) : ''}`), { status: r.status, reason });
}
async function listAll() {
  const out = []; let pageToken = '';
  do {
    const q = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '1000', fields: 'nextPageToken,files(id,name,appProperties,size)' });
    if (pageToken) q.set('pageToken', pageToken);
    const j = await (await gfetch(`${API}/files?${q}`)).json();
    out.push(...(j.files || [])); pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}
async function download(fileId, asBlob) { const r = await gfetch(`${API}/files/${fileId}?alt=media`); return asBlob ? r.blob() : r.json(); }
// Drive caps each app property at 124 bytes (key + value, UTF-8): Thai file names blow past that fast
function clipProp(key, val, limit = 124) {
  const enc = new TextEncoder(); let v = String(val ?? ''); const max = limit - enc.encode(key).length - 2;
  while (enc.encode(v).length > max) v = v.slice(0, -1);
  return v;
}
async function upload(existingId, name, appProperties, body, mime) {
  if (appProperties) for (const k of Object.keys(appProperties)) appProperties[k] = clipProp(k, appProperties[k]);
  const meta = { name, appProperties }; if (!existingId) meta.parents = ['appDataFolder'];
  const blob = body instanceof Blob ? body : new Blob([JSON.stringify(body)], { type: mime || 'application/json' });
  if (blob.size < 4.5e6) {
    const fd = new FormData(); fd.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' })); fd.append('file', blob);
    const r = await gfetch(`${UP}/files${existingId ? '/' + existingId : ''}?uploadType=multipart&fields=id`, { method: existingId ? 'PATCH' : 'POST', body: fd });
    return (await r.json()).id;
  }
  // big file: resumable upload in one go (a fresh session once more if Google refuses the first)
  const type = blob.type || mime || 'application/octet-stream';
  for (let attempt = 0; ; attempt++) {
    const r0 = await gfetch(`${UP}/files${existingId ? '/' + existingId : ''}?uploadType=resumable&fields=id`, { method: existingId ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify(meta) });
    const loc = r0.headers.get('Location'); if (!loc) throw new Error('resumable: no location');
    const tok = readToken();
    const r = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': type, ...(tok ? { Authorization: 'Bearer ' + tok.t } : {}) }, body: blob });
    if (r.ok) return (await r.json()).id;
    const err = await driveError(r, 'upload');
    if (attempt === 0 && (r.status === 403 || r.status === 429 || r.status >= 500) && !REASON_TH[err.reason]?.includes('เต็ม')) { await new Promise(res => setTimeout(res, 2500)); continue; }
    throw err;
  }
}
// small helpers for other modules (pairing file)
export async function driveFind(kind) { const q = new URLSearchParams({ spaces: 'appDataFolder', q: `appProperties has { key='kind' and value='${kind}' }`, fields: 'files(id,name,appProperties)' }); const j = await (await gfetch(`${API}/files?${q}`)).json(); return (j.files || [])[0] || null; }
export const driveDownload = download, driveUpload = upload;
async function remove(fileId) { try { await gfetch(`${API}/files/${fileId}`, { method: 'DELETE' }); } catch (e) { if (!/404/.test(e.message)) throw e; } }

// ---------- (de)serialising ----------
async function pageOut(p) {
  const strokes = [];
  for (const s of (p.strokes || [])) {
    if (s.t === 'img') { const { blob, ...rest } = s; strokes.push({ ...rest, data: await blobToDataURL(blob) }); }
    else if (s.pts) strokes.push({ ...s, pts: Array.from(s.pts) });
    else strokes.push(s);
  }
  return { ...p, strokes };
}
async function pageIn(p) {
  const strokes = [];
  for (const s of (p.strokes || [])) {
    if (s.t === 'img' && s.data) { const { data, ...rest } = s; strokes.push({ ...rest, blob: await dataURLToBlob(data) }); }
    else if (s.pts) strokes.push({ ...s, pts: Float32Array.from(s.pts) });
    else strokes.push(s);
  }
  return { ...p, strokes };
}
const nbOut = (nb) => { const { thumb, fileName, fileSavedAt, ...rest } = nb; return { ...rest, thumb }; };

// 1.9.99: has this page ever been on Drive as far as this device knows? (a page file there now, or a sync mark kept here;
// the editor also marks pages it deletes). A page that was never seen elsewhere is new, not "deleted on another device".
async function seenPage(pid, rPg) { if (rPg.has(pid)) return true; try { return !!(await db.get('kv', 'sync:base:' + pid)); } catch { return true; } }
// put `add` into `base` near where they sit in `order` (right after the nearest earlier page that `base` already has)
export function weave(base, order, add) {
  const out = base.slice(), want = new Set(add); let prev = null;
  for (const pid of order || []) { if (want.has(pid) && !out.includes(pid)) out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, pid); if (out.includes(pid)) prev = pid; }
  for (const pid of add) if (!out.includes(pid)) out.push(pid);
  return out;
}

// ---------- the sync itself ----------
let running = null, again = false, timer = null;
export function scheduleSync(ms = 6000) { if (!connected()) return; clearTimeout(timer); timer = setTimeout(() => syncNow('auto'), ms); }
export function syncNow(reason = 'manual') {
  if (!connected()) return Promise.resolve(false);
  if (running) { again = true; return running; }
  running = (async () => {
    try { return await doSync(reason); }
    finally { running = null; if (again) { again = false; scheduleSync(3000); } }
  })();
  return running;
}
async function doSync(reason) {
  if (!navigator.onLine) { setState('idle', { error: 'ออฟไลน์' }); return false; }
  if (!readToken()) { setState('auth'); return false; }
  setState('syncing', { error: '', progress: 'กำลังตรวจสอบ…' });
  const app = sync.app, ed = app?.editor;
  try {
    await ed?.flush?.();
    const remote = await listAll();
    const rNb = new Map(), rPg = new Map(), rPdf = new Map(), rDel = new Map(); let rRecs = null, rPrefs = null;
    for (const f of remote) {
      const a = f.appProperties || {};
      if (a.kind === 'nb') rNb.set(a.id, { f, updated: +a.updated || 0 });
      else if (a.kind === 'page') rPg.set(a.id, { f, nb: a.nb, updated: +a.updated || 0 });
      else if (a.kind === 'pdf') rPdf.set(a.id, { f });
      else if (a.kind === 'del') rDel.set(a.id, { f, t: +a.t || 0 });
      else if (a.kind === 'recs') rRecs = f;
      else if (a.kind === 'prefs') rPrefs = f;
    }
    const local = new Map((await db.getAll('notebooks')).map(n => [n.id, n]));
    const tomb = (await db.get('kv', 'sync:deleted'))?.v || {};
    let pulled = 0, pushed = 0, touchedOpen = false, pdfFailMsg = '';
    const pdfFails = [];
    const openId = ed?.nb?.id;
    db.setQuiet(true);
    try {
      // 1) deletions
      for (const [id, t] of Object.entries(tomb)) {
        for (const [pid, r] of rPg) if (r.nb === id) { await remove(r.f.id); rPg.delete(pid); }
        if (rNb.has(id)) { await remove(rNb.get(id).f.id); rNb.delete(id); }
        if (!rDel.has(id)) await upload(null, `del-${id}`, { kind: 'del', id, t: String(t) }, { id, t });
        rDel.set(id, { t });
      }
      if (Object.keys(tomb).length) await db.put('kv', { k: 'sync:deleted', v: {} });
      const deferred = new Set(); // 1.9.99: deleted on another device but open here right now: leave it until it is closed
      for (const [id, d] of rDel) {
        const l = local.get(id);
        if (l && (l.updated || 0) <= d.t) {
          const cur = await db.get('notebooks', id); // fresh copy: the list read at the start may predate writing done since
          if (id === openId) deferred.add(id);
          else if (!cur || (cur.updated || 0) <= d.t) { await db.deleteNotebook(id); local.delete(id); pulled++; }
        }
        if (rNb.has(id) && rNb.get(id).updated <= d.t) { await remove(rNb.get(id).f.id); rNb.delete(id); }
      }
      // 2) notebooks + pages
      const ids = new Set([...local.keys(), ...rNb.keys()]);
      let n = 0;
      for (const id of ids) {
        n++; setState('syncing', { progress: `สมุดเล่มที่ ${n} จาก ${ids.size}` });
        const l = local.get(id), r = rNb.get(id);
        const rd = rDel.get(id); if (!l && rd && r && r.updated <= rd.t) continue;
        if (deferred.has(id)) continue;
        let nb, pageList, mergedRec = null;
        if (r && (!l || r.updated > (l.updated || 0))) { // pull record
          nb = await download(r.f.id); nb.fileSavedAt = l?.fileSavedAt; nb.fileName = l?.fileName;
          // 1.9.99: pages added on this device that never reached Drive stay, even when the other device's page list is newer
          // (before, they were deleted below as "removed on another device")
          if (l) {
            const rl = new Set(nb.pages || []), add = [];
            for (const pid of (l.pages || [])) if (!rl.has(pid) && !(await seenPage(pid, rPg))) add.push(pid);
            if (add.length) { nb.pages = weave(nb.pages || [], l.pages, add); nb.count = nb.pages.length; nb.updated = Math.max(Date.now(), r.updated + 1); mergedRec = nb; }
          }
          await db.put('notebooks', nb); pulled++;
          if (id === openId) { const same = JSON.stringify(nb.pages) === JSON.stringify(ed.nb.pages); if (same) { ed.nb.name = nb.name; ed.nb.folder = nb.folder; ed.nb.updated = Math.max(ed.nb.updated || 0, nb.updated || 0); if (nb.trash && !ed.nb.trash) toast('สมุดเล่มนี้ถูกย้ายไปถังขยะจากเครื่องอื่น · ยังเขียนต่อได้ กู้คืนได้ที่ถังขยะในคลังสมุด', 6000, 'warn'); if (nb.trash) ed.nb.trash = nb.trash; else delete ed.nb.trash; } else touchedOpen = true; }
        } else {
          nb = l;
          // 1.9.99: the reverse case: pages the other device added (already on Drive) that this device has never seen are
          // merged into the list instead of being deleted from Drive because this device's list is newer
          if (l && r && (l.updated || 0) > r.updated) {
            const mine = new Set(l.pages || []), add = [];
            for (const [pid, rp] of rPg) if (rp.nb === id && !mine.has(pid) && !(await db.get('kv', 'sync:base:' + pid))) add.push(pid);
            if (add.length) {
              let order = null; try { order = (await download(r.f.id)).pages; } catch { }
              nb = { ...l, pages: weave(l.pages || [], order || [...(l.pages || []), ...add], add) }; nb.count = nb.pages.length; nb.updated = Math.max(Date.now(), r.updated + 1, l.updated || 0);
              await db.put('notebooks', nb); mergedRec = nb; pulled++; if (id === openId) touchedOpen = true;
            }
          }
        }
        pageList = nb.pages || [];
        if (mergedRec) { await upload(r?.f.id, `nb-${id}.json`, { kind: 'nb', id, updated: String(mergedRec.updated) }, nbOut(mergedRec)); pushed++; }
        else if (l && (!r || (l.updated || 0) > r.updated)) { await upload(r?.f.id, `nb-${id}.json`, { kind: 'nb', id, updated: String(l.updated || 0) }, nbOut(l)); pushed++; }
        // pages of this notebook
        const lp = new Map((await db.pagesOf(id)).map(p => [p.id, p]));
        const jobs = [];
        for (const pid of pageList) {
          const lpg = lp.get(pid), rpg = rPg.get(pid);
          if (rpg && (!lpg || rpg.updated > (lpg.updated || 0))) jobs.push(async () => {
            // remote is newer. If this device also has ink on the page, do a 3-way merge against the last synced state
            // (what was added here stays, what was erased there goes) so nothing written on either side is lost.
            if (id === openId) { const lp0 = ed.pageMap.get(pid); if (lp0 && (ed.dirty.has(pid) || (ed.live && ed.live.page === lp0))) return; await ed.flush?.(); } // mid-stroke: next round
            const rp = await pageIn(await download(rpg.f.id)); rp.updated = rpg.updated;
            const cur = await db.get('pages', pid);
            if (!cur || !(cur.strokes || []).length) { // nothing of ours to protect: take the remote page as is
              await db.savePagesAndNotebook([rp], null); pulled++;
              await db.put('kv', { k: 'sync:base:' + pid, v: (rp.strokes || []).map(x => x.id).filter(Boolean) });
              if (id === openId && !ed.applyRemotePage(rp)) touchedOpen = true;
              return;
            }
            // Union merge guarded by tombstones: a stroke is dropped ONLY when the other side says it erased it
            // (page.del), never because a copy somewhere happens to lack it. A stale copy therefore cannot wipe ink.
            const lDel = cur.del || {}, rDel = rp.del || {};
            const rById = new Map((rp.strokes || []).filter(x => x.id).map(x => [x.id, x]));
            const keep = (cur.strokes || []).filter(x => !x.id || !(rDel[x.id] > (x.rev || 0))).map(x => x.id && rById.has(x.id) && (rById.get(x.id).rev || 0) > (x.rev || 0) ? rById.get(x.id) : x); // for a stroke both have, keep ours unless theirs was revised later
            const have = new Set(keep.map(x => x.id).filter(Boolean));
            const add = (rp.strokes || []).filter(x => x.id && !have.has(x.id) && !(lDel[x.id] > (x.rev || 0)));
            const del = { ...lDel }; for (const k in rDel) del[k] = Math.max(del[k] || 0, rDel[k]);
            for (const st of [...keep, ...add]) if (st.id && del[st.id] && !(del[st.id] > (st.rev || 0))) delete del[st.id];
            const dropped = (cur.strokes || []).filter(x => x.id && !have.has(x.id)).length;
            const strokes = [...keep, ...add];
            const sameAsRemote = strokes.length === (rp.strokes || []).length && strokes.every((x, i) => x.id === rp.strokes[i]?.id) && Object.keys(del).length === Object.keys(rDel).length;
            const merged = { ...cur, strokes, del: Object.keys(del).length ? del : undefined, bg: rp.bg || cur.bg, pdf: rp.pdf || cur.pdf, size: rp.size || cur.size, pw: rp.pw || cur.pw, ph: rp.ph || cur.ph, updated: sameAsRemote ? rpg.updated : Math.max(Date.now(), rpg.updated + 1) };
            if (dropped) { await db.snapshot(cur, 'before-merge'); db.journal({ pid, nb: id, n: dropped, left: strokes.length, why: 'remote-erase', dev: 'sync' }); }
            const lpage = id === openId ? ed.pageMap.get(pid) : null;
            if (lpage && (ed.dirty.has(pid) || (ed.live && ed.live.page === lpage))) return; // mid-stroke here: next round (merge is safe to repeat)
            await db.put('pages', merged);
            if (lpage) { lpage.strokes = merged.strokes; lpage.del = merged.del; lpage.updated = merged.updated; lpage.bg = merged.bg; lpage.pdf = merged.pdf; lpage._ver = (lpage._ver || 0) + 1; lpage._ids = new Set(merged.strokes.map(x => x.id).filter(Boolean)); ed.lastShot?.set(pid, merged.strokes.slice()); ed.thumbCache?.delete(pid); ed.need.main = true; ed.app?.broadcast?.pageChanged(lpage); }
            pulled++;
            if (!sameAsRemote) { await upload(rpg.f.id, `pg-${pid}.json`, { kind: 'page', id: pid, nb: id, updated: String(merged.updated) }, await pageOut(merged)); pushed++; }
            await db.put('kv', { k: 'sync:base:' + pid, v: merged.strokes.map(x => x.id).filter(Boolean) });
          });
          else if (lpg && (!rpg || (lpg.updated || 0) > rpg.updated)) jobs.push(async () => {
            await upload(rpg?.f.id, `pg-${pid}.json`, { kind: 'page', id: pid, nb: id, updated: String(lpg.updated || 0) }, await pageOut(lpg)); pushed++;
            await db.put('kv', { k: 'sync:base:' + pid, v: (lpg.strokes || []).map(x => x.id).filter(Boolean) });
          });
        }
        // a few pages at a time (first upload of a big notebook)
        let done = 0; const total = jobs.length;
        const idle = async () => { while (ed?.live || ed?.lassoDraw || ed?.drag) await new Promise(r => setTimeout(r, 300)); await new Promise(r => setTimeout(r, 0)); };
        await Promise.all(Array.from({ length: Math.min(2, total) }, async () => { while (jobs.length) { await idle(); const j = jobs.shift(); await j(); done++; if (total > 3) setState('syncing', { progress: `${nb.name || 'สมุด'} · หน้า ${done}/${total}` }); } }));
        // remote pages no longer in the notebook
        for (const [pid, rpg] of rPg) if (rpg.nb === id && !pageList.includes(pid)) { await remove(rpg.f.id); rPg.delete(pid); }
        // local pages no longer in the notebook (removed on another device)
        // 1.9.99: check against the notebook as it is now: a page added here while this sync was running is not "removed"
        const nowNb = await db.get('notebooks', id).catch(() => null), still = new Set([...pageList, ...(nowNb?.pages || [])]);
        for (const [pid, pg] of lp) if (!still.has(pid)) { await db.del('pages', pid); db.journal({ pid, nb: id, n: (pg.strokes || []).length, left: 0, why: 'page-removed-elsewhere', dev: 'sync' }); }
      }
      // 3) PDFs referenced by pages
      const need = new Set();
      for (const p of await db.getAll('pages')) if (p.pdf?.id) need.add(p.pdf.id);
      for (const pdfId of need) {
        const l = await db.get('pdfs', pdfId), r = rPdf.get(pdfId);
        if (l && !r) {
          setState('syncing', { progress: 'อัปโหลด PDF ' + l.name });
          // one PDF that Drive refuses must not stop the rest of the sync
          try { await upload(null, `pdf-${pdfId}.pdf`, { kind: 'pdf', id: pdfId, name: String(l.name || '').slice(0, 100), pages: String(l.pages || 0) }, l.blob, 'application/pdf'); pushed++; }
          catch (e) { if (e.auth) throw e; pdfFailMsg = 'ส่ง PDF ไม่สำเร็จ: ' + e.message; console.warn('sync pdf', l.name, e); pdfFails.push(`${l.name || 'PDF'} (${((l.blob?.size || 0) / 1048576).toFixed(1)} MB): ${e.message}`); }
        }
        else if (!l && r) { setState('syncing', { progress: 'ดาวน์โหลด PDF ' + (r.f.appProperties.name || '') }); const blob = await download(r.f.id, true); await db.put('pdfs', { id: pdfId, name: r.f.appProperties.name || 'เอกสาร.pdf', pages: +r.f.appProperties.pages || 0, blob, created: Date.now() }); pulled++; touchedOpen = touchedOpen || !!openId; }
      }
      // 4) recordings index (clips themselves live in Drive, folder เส้นคิด/คลิป) — one small json shared by all devices
      try {
        const idx = rRecs ? await download(rRecs.id) : { recs: {}, deleted: {} };
        const rdel = { ...(idx.deleted || {}), ...((await db.get('kv', 'sync:recdel'))?.v || {}) };
        const mine = (await db.getAll('recs')).filter(r => r.drive && r.done);
        const merged = { ...(idx.recs || {}) };
        let changed = !rRecs;
        for (const m of mine) { if (rdel[m.id]) continue; const { ...meta } = m; if (JSON.stringify(merged[m.id]) !== JSON.stringify(meta)) { merged[m.id] = meta; changed = true; } }
        for (const id of Object.keys(rdel)) if (merged[id]) { delete merged[id]; changed = true; }
        const localIds = new Set((await db.getAll('recs')).map(r => r.id));
        for (const [id, m] of Object.entries(merged)) if (!localIds.has(id)) { await db.put('recs', m); pulled++; }
        for (const id of Object.keys(rdel)) if (localIds.has(id)) { const l = await db.get('recs', id); if (l?.drive) { await db.deleteRec(id); } }
        if (JSON.stringify(rdel) !== JSON.stringify(idx.deleted || {})) changed = true;
        if (changed) await upload(rRecs?.id, 'recs.json', { kind: 'recs', id: 'recs' }, { recs: merged, deleted: rdel });
        await db.put('kv', { k: 'sync:recdel', v: {} });
      } catch (e) { if (e.auth) throw e; console.warn('sync recs', e); }
      // 5) tool settings (colours, pen sizes…): newest device wins
      try {
        const rp = rPrefs ? await download(rPrefs.id) : null, rt = rp?.stamp || 0, lt = prefs.toolsStamp || 0;
        if (rp && rt > lt) { applyToolPrefs(rp.tools || {}, rt); app?.editor?.buildToolbar?.(); app?.editor?.buildDock?.(); try { (await import('./fonts.js')).applyUiFont(); } catch { } }
        else if (lt > rt) await upload(rPrefs?.id || null, 'prefs.json', { kind: 'prefs', id: 'prefs' }, { stamp: lt, tools: toolPrefs() });
      } catch (e) { if (e.auth) throw e; console.warn('sync prefs', e); }
    } finally { db.setQuiet(false); }
    sync.lastSync = Date.now(); prefs.sync.last = sync.lastSync; savePrefs();
    driveBackup(app).catch(e => console.warn('drive backup', e));
    setState('idle', { error: pdfFailMsg, progress: '' });
    if (pdfFails.length && reason === 'manual') toast('สมุดซิงก์แล้ว แต่ส่ง PDF ไม่ได้ — ' + pdfFails.join(' · '), 7000, 'warn');
    if (pulled) {
      if (app?.library && !ed) app.library.load();
      if (touchedOpen && ed) {
        const reload = async () => { const id = ed.nb.id, view = { z: ed.z, ox: ed.ox, oy: ed.oy, fit: ed.fitMode, cur: ed.currentPage()?.id }; await ed.flush?.(); await app.openNotebook(id);
          const e2 = app.editor; if (e2 && e2.nb?.id === id && view.cur && e2.pageMap.has(view.cur)) { e2.z = view.z; e2.ox = view.ox; e2.oy = view.oy; e2.fitMode = view.fit; e2.clampView?.(); e2.viewChanged?.(); e2.need.main = e2.need.ui = true; }
          toast('อัปเดตสมุดจากเครื่องอื่นแล้ว', 2000); };
        const busyWriting = Date.now() - (ed.lastInput || 0) < 120e3;
        if (!ed.live && !busyWriting && !document.querySelector('.dialog') && !app.recorder?.active) await reload();
        else { const b = document.createElement('button'); b.className = 'pill prim'; b.style.cssText = 'height:40px;margin-left:10px;pointer-events:auto'; b.textContent = 'โหลดใหม่'; b.onclick = () => { t.remove(); reload(); }; const t = document.createElement('div'); t.className = 'toast keep updbar'; t.append('มีการแก้ไขสมุดเล่มนี้จากเครื่องอื่น', b); document.getElementById('toasts').append(t); setTimeout(() => t.remove(), 15000); }
      }
    }
    if (reason === 'manual') toast(pushed || pulled ? `ซิงก์แล้ว · ส่งขึ้น ${pushed} · รับมา ${pulled}` : 'ข้อมูลตรงกันทุกเครื่องแล้ว', 2200);
    return true;
  } catch (e) {
    console.warn('sync', e);
    if (e.auth) setState('auth', { error: 'ซิงก์พักไว้ · จะต่อ Google ให้เองเมื่อว่าง' });
    else setState('error', { error: e.message || String(e) });
    if (reason === 'manual') toast('ซิงก์ไม่สำเร็จ: ' + (e.auth ? 'การเชื่อม Google หมดอายุ · จะต่อให้เองเมื่อว่าง หรือกด "เชื่อมต่อใหม่" ในตั้งค่า' : e.message), 4000, 'warn');
    return false;
  }
}

// ---------- wiring ----------
export async function initSync(app) {
  sync.app = app;
  const got = await handleRedirect();
  if (!connected()) { setState('off'); return; }
  sync.email = prefs.sync.email || ''; sync.lastSync = prefs.sync.last || 0;
  if (!readToken()) {
    // token lasts an hour: refresh silently once per launch (Google answers at once when still signed in)
    const tried = sessionStorage.getItem('senkid.silent') === '1';
    if (!tried && !got && navigator.onLine && silentAllowed()) { sessionStorage.setItem('senkid.silent', '1'); await app.editor?.flush?.(); signIn({ silent: true }); return; }
    setState('auth');
  }
  sessionStorage.removeItem('senkid.silent');
  setState('idle');
  // the connection lapsing must never go unnoticed again: a bar stays up until it is reconnected
  let authBar = null;
  sync.on((st) => {
    // while the token is lapsed the app keeps saving locally and renews quietly when free; only a long gap gets a bar
    const longGap = Date.now() - (prefs.sync?.last || 0) > 6 * 3600e3;
    if (st.state === 'auth' && !authBar && longGap) {
      const b = document.createElement('button'); b.className = 'pill prim'; b.style.cssText = 'height:40px;margin-left:10px;pointer-events:auto'; b.textContent = 'เชื่อมต่อใหม่';
      b.onclick = async () => { const why = busyNow(app, { manual: true }); if (why) { wantAuth = true; toast(`${why} · จะต่อ Google ให้เองเมื่อว่าง (ไม่ต้องทำอะไร)`, 3500); return; } await app.editor?.flush?.(); signIn(); };
      authBar = document.createElement('div'); authBar.className = 'toast keep updbar warn'; authBar.append('ไม่ได้ซิงก์มานานแล้ว · การเชื่อม Google หมดอายุ', b); document.getElementById('toasts').append(authBar);
    } else if (st.state !== 'auth' && authBar) { authBar.remove(); authBar = null; }
  });
  db.onChange(() => scheduleSync(6000));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { clearTimeout(timer); syncNow('auto'); } else scheduleSync(1500); });
  addEventListener('online', () => scheduleSync(2000));
  setInterval(() => { if (document.visibilityState === 'visible') scheduleSync(0); }, 60 * 1000);
  setInterval(() => {
    if (!connected() || document.visibilityState !== 'visible' || !navigator.onLine) return;
    const t = readToken(); const ed = app.editor;
    const soon = !t || (t.exp - Date.now() < 15 * 60e3);
    if (!soon && !wantAuth) return;
    if (busyNow(app)) return; // never interrupt writing / recording / the TV link
    if (wantAuth) { wantAuth = false; (async () => { await ed?.flush?.(); signIn(); })(); return; }
    if (!silentAllowed()) return; // retried every 5 min while idle, every 30 min after 3 misses
    (async () => { await ed?.flush?.(); signIn({ silent: true }); })();
  }, 30 * 1000);
  scheduleSync(1200);
}
export function statusText() {
  const t = sync.lastSync ? new Date(sync.lastSync) : null, hm = t ? `${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` : '';
  switch (sync.state) {
    case 'off': return 'ยังไม่ได้เชื่อม Google Drive';
    case 'syncing': return sync.progress || 'กำลังซิงก์…';
    case 'auth': return 'ซิงก์พักไว้ · จะต่อ Google ให้เองเมื่อว่าง';
    case 'error': return 'ซิงก์ไม่สำเร็จ · แตะเพื่อลองใหม่';
    default: return sync.error ? sync.error : hm ? `ซิงก์แล้ว ${hm}` : 'พร้อมซิงก์';
  }
}

// ---------- recordings → a visible Drive folder "เส้นคิด/คลิป" (needs the drive.file permission) ----------
// once a day, after a successful sync: one file with every notebook, into เส้นคิด/สำรอง on Drive (last 7 kept).
// The file is assembled piece by piece (no single giant string) and sent in 8 MB chunks, so big PDFs no longer make it fail.
let backingUp = false;
const BK_RETRY = 3 * 3600e3; // after a failure, try again in 3 hours (not on every sync)
function backupBlob(out) {
  const parts = ['{"app":"senkid","format":1,"exported":', JSON.stringify(out.exported), ',"notebooks":', JSON.stringify(out.notebooks), ',"pages":['];
  out.pages.forEach((pg, i) => { if (i) parts.push(','); parts.push(JSON.stringify(pg)); });
  parts.push(']');
  if (out.pdfs) { parts.push(',"pdfs":['); out.pdfs.forEach((pd, i) => { if (i) parts.push(','); parts.push(JSON.stringify(pd)); }); parts.push(']'); }
  parts.push('}');
  return new Blob(parts, { type: 'application/json' });
}
export async function driveBackup(app, { manual = false } = {}) {
  if (backingUp) { if (manual) toast('กำลังสำรองอยู่ รอสักครู่', 2500); return false; }
  if (!connected() || !readToken()) { if (manual) toast('ต้องเชื่อม Google Drive ก่อน (กด "เชื่อมต่อใหม่")', 3500, 'warn'); return false; }
  if (!hasFileScope()) { if (manual) toast('ต้องกด "เชื่อมต่อใหม่" เพื่ออนุญาตให้เส้นคิดเขียนไฟล์ใน Drive', 4000, 'warn'); return false; }
  if (!navigator.onLine) { if (manual) toast('ยังไม่ได้ต่ออินเทอร์เน็ต', 2500, 'warn'); return false; }
  if (!manual) {
    const last = prefs.sync.lastFull || 0; if (Date.now() - last < 86400e3) return false;
    if (Date.now() - (prefs.sync.lastFullTry || 0) < BK_RETRY) return false;
    const ed = app?.editor; if (ed && Date.now() - (ed.lastInput || 0) < 120e3) return false; // not while teaching
  }
  backingUp = true; prefs.sync.lastFullTry = Date.now(); savePrefs();
  try {
    await app?.editor?.flush?.();
    const { buildBackup } = await import('./files.js');
    const ids = (await db.getAll('notebooks')).map(n => n.id); if (!ids.length) { if (manual) toast('ยังไม่มีสมุดให้สำรอง'); return false; }
    if (manual) setState(sync.state, { progress: 'กำลังเตรียมไฟล์สำรอง…' });
    const out = await buildBackup(ids, null);
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const name = `senkid-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.senkid.json`;
    const blob = backupBlob(out);
    const r = await uploadRecording(blob, name, manual ? (msg) => toast('สำรองขึ้น Drive: ' + msg, 1500) : null, 'สำรอง');
    if (!r?.id) throw new Error('Drive ไม่ตอบกลับไฟล์ที่ส่ง');
    // keep the newest 7 backups (only our own backup files)
    try {
      const folder = await folderId('สำรอง', await folderId('เส้นคิด', 'root'));
      const q = new URLSearchParams({ q: `'${folder}' in parents and trashed = false and name contains 'senkid-backup-'`, fields: 'files(id,name,createdTime)', orderBy: 'createdTime desc', pageSize: '100' });
      const j = await (await gfetch(`${API}/files?${q}`)).json();
      for (const f of (j.files || []).slice(7)) await remove(f.id);
    } catch (e) { console.warn('backup prune', e); }
    prefs.sync.lastFull = Date.now(); prefs.sync.lastFullErr = ''; savePrefs();
    if (manual) toast(`สำรองขึ้น Google Drive แล้ว · สมุด ${out.notebooks.length} เล่ม (${(blob.size / 1048576).toFixed(1)} MB) · โฟลเดอร์ เส้นคิด/สำรอง`, 3500);
    return true;
  } catch (e) {
    console.warn('drive backup', e);
    prefs.sync.lastFullErr = e.auth ? 'การเชื่อม Google หมดอายุ' : (e.message || String(e)); savePrefs();
    if (manual) toast('สำรองขึ้น Drive ไม่สำเร็จ: ' + prefs.sync.lastFullErr, 5000, 'warn');
    return false;
  } finally { backingUp = false; if (manual) setState(sync.state, { progress: '' }); }
}
export function backupStatus() {
  const s = prefs.sync || {}, t = s.lastFull ? new Date(s.lastFull) : null;
  const when = t ? `${t.getDate()}/${t.getMonth() + 1}/${t.getFullYear() + 543} ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` : 'ยังไม่เคยสำรอง';
  return { text: 'ล่าสุด ' + when + (s.lastFullErr && (s.lastFullTry || 0) > (s.lastFull || 0) ? ' · ครั้งล่าสุดไม่สำเร็จ: ' + s.lastFullErr : ''), err: !!(s.lastFullErr && (s.lastFullTry || 0) > (s.lastFull || 0)) };
}
export function hasFileScope() { const t = readToken(); return !!t && (!t.scope || /drive\.file/.test(t.scope)); }
async function folderId(name, parent) {
  const q = new URLSearchParams({ q: `name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false and '${parent}' in parents`, fields: 'files(id)' });
  const j = await (await gfetch(`${API}/files?${q}`)).json();
  if (j.files?.[0]) return j.files[0].id;
  const r = await gfetch(`${API}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }) });
  return (await r.json()).id;
}
// Google API key for reading files the teacher shared by link (worksheets opened by students, no sign-in)
export const DEFAULT_API_KEY = '';
export const driveApiKey = () => prefs.driveApiKey || DEFAULT_API_KEY;
// put a file in เส้นคิด/<folder> and share it by link (anyone with the link can read)
// make an already-uploaded Drive file readable by link and return the link
export async function driveShareLink(id) {
  await gfetch(`${API}/files/${id}/permissions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) });
  const r = await gfetch(`${API}/files/${id}?fields=webViewLink`); const j = await r.json(); return j.webViewLink || ('https://drive.google.com/file/d/' + id + '/view');
}
export async function driveShareFile(blob, name, folder, onProgress) {
  const r = await uploadRecording(blob, name, onProgress, folder);
  await gfetch(`${API}/files/${r.id}/permissions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) });
  return r.id;
}
export async function uploadRecording(blob, name, onProgress, folder = 'คลิป') {
  if (!connected() || !readToken()) throw Object.assign(new Error('auth'), { auth: true });
  const root = await folderId('เส้นคิด', 'root'), dir = await folderId(folder, root);
  onProgress?.('กำลังอัปโหลด…');
  const r0 = await gfetch(`${UP}/files?uploadType=resumable&fields=id,webViewLink,size`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': blob.type || 'application/octet-stream', 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify({ name, parents: [dir] }) });
  const loc = r0.headers.get('Location'); if (!loc) throw new Error('resumable: no location');
  const tok = readToken();
  // upload in chunks so the progress bar moves and a dropped connection can resume
  const CH = 8 * 1024 * 1024; let off = 0, out = null;
  while (off < blob.size) {
    const end = Math.min(blob.size, off + CH), part = blob.slice(off, end);
    let r; for (let tries = 0; ; tries++) {
      r = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': blob.type || 'application/octet-stream', 'Content-Range': `bytes ${off}-${end - 1}/${blob.size}`, Authorization: 'Bearer ' + tok.t }, body: part });
      if (r.status === 308 || r.ok) break;
      if (tries >= 2) throw new Error('upload ' + r.status);
      await new Promise(res => setTimeout(res, 1500));
    }
    if (r.ok) out = await r.json();
    off = end; onProgress?.(`กำลังอัปโหลด… ${Math.round(off / blob.size * 100)}%`, off / blob.size);
  }
  // 1.9.99: callers delete the copy on this device after this returns, so Drive must confirm it holds every byte
  if (!out?.id) throw new Error('Drive ไม่ยืนยันไฟล์ที่ส่ง · ไฟล์ยังอยู่ในเครื่อง');
  if (out.size != null && +out.size !== blob.size) throw new Error(`Drive ได้รับไฟล์ไม่ครบ (${out.size} จาก ${blob.size} ไบต์) · ไฟล์ยังอยู่ในเครื่อง`);
  return out; // {id, webViewLink, size}
}
export async function driveFileUrl(id) { const r = await gfetch(`${API}/files/${id}?alt=media`); return URL.createObjectURL(await r.blob()); }
// 1.9.100: clips the teacher deletes go to the Google Drive trash (recoverable there for 30 days), not deleted for good
export async function deleteDriveFile(id) {
  try { await gfetch(`${API}/files/${id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }); }
  catch (e) { if (!/404/.test(e.message) && e.status !== 404) throw e; }
}
export async function gfetchBlob(id, type) { const r = await gfetch(`${API}/files/${id}?alt=media`); const b = await r.blob(); return type && b.type !== type ? new Blob([b], { type }) : b; }
