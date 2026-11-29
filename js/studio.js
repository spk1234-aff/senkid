// "ห้องอัด" — the Mac side. Shows a 4-digit code, receives the iPad's strokes live, and records the picture together with
// the Mac's microphone and camera straight to a file on disk (Chrome: written while recording, any length).
import { h, icon, toast, dialog, seg, fmtTime, fmtBytes, uid, downloadBlob } from './ui.js';
import { prefs, savePrefs } from './prefs.js';
import * as db from './db.js';
import { State, strokeIn, drawCamFrame } from './lesson.js';
import { injectPdfBitmap } from './pdfdoc.js';
import { creditImage, drawCredit, pickMime } from './recorder.js';

const RES = [['1080', '1080p'], ['1440', '1440p'], ['2160', '4K']];
const W_OF = { 1080: 1920, 1440: 2560, 2160: 3840 };
const KBPS = { 1080: 10000, 1440: 16000, 2160: 28000 };
const DELAY = 450; // ms behind the iPad: smooths jitter and lets strokes animate as they arrive

export async function openStudio(app) {
  const x = prefs.studio || (prefs.studio = {}); x.res = x.res || '1440'; x.camPos = x.camPos || 'br'; x.camSize = x.camSize || 'm'; x.fit = x.fit || 'follow';
  x.mode = x.mode === 'jk' ? 'jk' : 'ink'; x.jkLay = x.jkLay || 'pip'; if (x.jkAudio == null) x.jkAudio = true; if (x.jkFloat == null) x.jkFloat = true; // 1.9.97: จอคิด (อัดหน้าจอเครื่องนี้)
  document.body.classList.add('studio'); document.title = 'เส้นคิด Studio';
  const root = h('div', { class: 'studio-root' }); document.body.appendChild(root);

  // ---- receiver state ----
  const data = { v: 1, events: [] }; const st = new State(data); st.fitMode = x.fit; window.__studio = { data, st };
  let base = null, peer = null, camEl = null, camStream = null, micStream = null, rec = null, writer = null, fileName = '', bytes = 0, recStart = 0, lastEvAt = 0, nbName = '', starting = false;
  let pip = null, pipUI = null, pausedMs = 0, pauseAt = 0, recDur = 0, scrF = null, camF = null, pump = null;
  const liveT = () => base == null ? 0 : performance.now() - base - DELAY;

  // ---- UI ----
  const cv = h('canvas', { class: 'studio-cv' }); const ctx = cv.getContext('2d', { alpha: false });
  const code = h('div', { class: 'studio-code' }, '····');
  const status = h('div', { class: 'studio-status' }, 'กำลังเปิดห้อง…');
  const micSel = h('select', { class: 'sel' }), camSel = h('select', { class: 'sel' });
  const micMeter = h('div', { class: 'meter big' }, ...Array.from({ length: 32 }, () => h('i')));
  const micState = h('div', { class: 'studio-mic', 'data-s': 'warn' }, 'กำลังเปิดไมค์…');
  const recBtn = h('button', { class: 'studio-rec' }, icon('mic'), ' เริ่มอัด');
  const timer = h('div', { class: 'studio-timer' }, '00:00');
  const sizeTxt = h('div', { class: 'sub' }, '');
  const fmtNote = h('div', { class: 'sub' }, '');
  const fitSeg = seg([['follow', 'ตามปากกา'], ['pages', 'ทั้งหน้า'], ['world', 'จอ iPad']], x.fit, v => { x.fit = v; st.fitMode = v; savePrefs(); });
  const fitNote = h('div', { class: 'sub' }, 'ตามปากกา: ขยายเต็มความกว้างหน้ากระดาษ แล้วเลื่อนตามจุดที่เขียน · ทั้งหน้า: เห็นทั้งหน้าตลอด · เหมือนจอ iPad: ตรงตามที่เห็นบน iPad');
  const resSeg = seg(RES, x.res, v => { x.res = v; savePrefs(); sizeCanvas(); });
  const posSeg = seg([['tl', '↖'], ['tr', '↗'], ['bl', '↙'], ['br', '↘']], x.camPos, v => { x.camPos = v; savePrefs(); });
  const camSizeSeg = seg([['s', 'เล็ก'], ['m', 'กลาง'], ['l', 'ใหญ่']], x.camSize, v => { x.camSize = v; savePrefs(); });

  // ---- updates: check on open and every 20 minutes; never restart while recording ----
  const verTxt = h('span', { class: 'sub' }, 'รุ่น …'), upBtn = h('button', { class: 'pill sec', style: { height: '36px' } }, icon('download'), ' ตรวจหาอัปเดต');
  const upBox = h('div', { class: 'studio-up' }, verTxt, upBtn);
  let myVer = '', newVer = '';
  const serverVer = async () => { try { const t = await (await fetch(new URL('../sw.js?fresh=' + Date.now(), import.meta.url), { cache: 'no-store' })).text(); return (t.match(/senkid-([\d.]+)-/) || [])[1] || ''; } catch { return ''; } };
  const paintUp = () => { verTxt.textContent = 'รุ่น ' + (myVer || '?') + (newVer && newVer !== myVer ? ' · มีรุ่นใหม่ ' + newVer : ' · ล่าสุดแล้ว'); upBtn.classList.toggle('prim', !!newVer && newVer !== myVer); upBtn.classList.toggle('sec', !(newVer && newVer !== myVer)); upBtn.lastChild.textContent = newVer && newVer !== myVer ? ' อัปเดตเป็น ' + newVer : ' ตรวจหาอัปเดต'; };
  async function applyUpdate() {
    if (rec) { toast('กำลังอัดอยู่ · หยุดอัดก่อนแล้วค่อยอัปเดต', 3000, 'warn'); return; }
    upBtn.disabled = true; verTxt.textContent = 'กำลังดาวน์โหลดรุ่นใหม่…';
    try {
      const reg = await navigator.serviceWorker?.getRegistration(new URL('../', import.meta.url).href);
      let ok = false;
      if (reg) { try { await reg.update(); } catch { } const w = reg.installing || reg.waiting; if (w) ok = await new Promise(res => { if (w.state === 'activated') return res(true); w.addEventListener('statechange', () => { if (w.state === 'activated') res(true); else if (w.state === 'redundant') res(false); }); setTimeout(() => res(false), 20000); }); }
      if (!ok && window.caches) for (const k of await caches.keys()) if (k.startsWith('senkid-')) await caches.delete(k); // stuck: drop the offline copy (notebooks live elsewhere)
      try { peer?.send({ k: 'bye' }); await peer?.close(true); } catch { }
      location.reload();
    } catch (e) { upBtn.disabled = false; toast('อัปเดตไม่สำเร็จ: ' + (e.message || e), 4000, 'warn'); paintUp(); }
  }
  async function checkUpdate(manual) {
    if (!navigator.onLine) { if (manual) toast('ต้องต่ออินเทอร์เน็ตก่อน', 2500, 'warn'); return; }
    const v = await serverVer(); if (v) newVer = v; paintUp();
    if (manual && (!newVer || newVer === myVer)) toast('ใช้รุ่นล่าสุดอยู่แล้ว (' + myVer + ')', 2500);
    else if (!manual && newVer && newVer !== myVer && !rec && !starting && !scrStream && base == null) applyUpdate(); // nobody connected, not recording: update quietly
  }
  upBtn.onclick = () => (newVer && newVer !== myVer) ? applyUpdate() : checkUpdate(true);
  // the version this page is running = the sw.js copy in the offline cache (importing main.js here would boot the whole app)
  (async () => { try { const t = await (await fetch(new URL('../sw.js', import.meta.url))).text(); myVer = (t.match(/senkid-([\d.]+)-/) || [])[1] || ''; } catch { } paintUp(); checkUpdate(false); })();
  setInterval(() => checkUpdate(false), 20 * 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(false); });

  // what the video shows: the vector ink stream (sharp at any size), or a captured window that mirrors the whole iPad
  // screen (QuickTime's iPad mirror), so the teacher's toolbars are visible too
  let scrEl = null, scrStream = null;
  const srcNote = h('div', { class: 'sub' }, '');
  const paintSrc = () => { srcNote.innerHTML = x.src === 'screen' ? (scrEl ? 'กำลังใช้ภาพทั้งจอ iPad (เห็นแถบเครื่องมือ) · ความคมเท่าจอ iPad' : 'ยังไม่ได้เลือกหน้าต่าง · กดปุ่มด้านล่าง') : 'เฉพาะกระดาษและลายมือ คมทุกความละเอียด · ไม่เห็นแถบเครื่องมือ'; pickScr.hidden = x.src !== 'screen'; scrHelp.hidden = x.src !== 'screen'; fitSeg.hidden = x.src === 'screen'; };
  async function pickScreen() {
    try {
      scrStream?.getTracks().forEach(t => t.stop());
      scrStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      scrEl = h('video', { muted: true, playsinline: true, autoplay: true }); scrEl.srcObject = scrStream; await scrEl.play().catch(() => { });
      scrStream.getVideoTracks()[0].addEventListener('ended', () => { scrEl = null; scrStream = null; toast('หน้าต่างที่จับภาพถูกปิด · กลับไปใช้ภาพลายมือ', 3500, 'warn'); paintSrc(); });
    } catch (e) { if (e.name !== 'NotAllowedError') toast('จับภาพหน้าต่างไม่ได้: ' + (e.message || e.name), 4000, 'warn'); }
    paintSrc();
  }
  x.src = x.src === 'screen' ? 'ink' : (x.src || 'ink'); // a captured window never survives a restart: start on ink
  const srcSeg = seg([['ink', 'เฉพาะเนื้อหา'], ['screen', 'ทั้งจอ + เครื่องมือ']], x.src, v => { x.src = v; savePrefs(); paintSrc(); if (v === 'screen' && !scrEl) pickScreen(); });
  const pickScr = h('button', { class: 'pill sec', style: { width: '100%', marginTop: '6px' }, onclick: pickScreen }, icon('screen'), ' เลือกหน้าต่างที่แสดงจอ iPad');
  const scrHelp = h('div', { class: 'sub' }, 'วิธีทำ: ต่อ iPad กับ Mac ด้วยสาย USB → เปิด QuickTime Player → ไฟล์ → บันทึกภาพยนตร์ใหม่ → กดลูกศรข้างปุ่มอัด เลือก iPad → กลับมากดปุ่มด้านบนแล้วเลือกหน้าต่าง QuickTime (ไม่ต้องใส่รหัส)');
  // ---- 1.9.97 จอคิด: record any screen / window / tab of this computer with the teacher camera and mic (no iPad needed) ----
  const JK_LAY = [['full', 'จอเต็ม'], ['pip', 'จอ + กล้อง'], ['cam', 'กล้องเต็ม']];
  const jkNote = h('div', { class: 'sub' }, '');
  const jkPick = h('button', { class: 'pill prim', style: { width: '100%' }, onclick: () => pickJk() }, icon('screen'), ' เลือกจอ / หน้าต่าง / แท็บ');
  const jkLaySeg = seg(JK_LAY, x.jkLay, v => setLay(v));
  const chk = (key, label) => { const c = h('input', { type: 'checkbox' }); c.checked = x[key] !== false; c.onchange = () => { x[key] = c.checked; savePrefs(); paintJk(); }; return h('label', { class: 'row2', style: { cursor: 'pointer', flexWrap: 'nowrap', alignItems: 'flex-start', fontSize: '17px', lineHeight: 1.2 } }, c, h('span', { style: { flex: 1 } }, label)); };
  const jkCard = h('div', { class: 'studio-card' }, h('div', { class: 'lbl', style: { marginTop: 0 } }, 'ภาพที่จะอัด'), jkPick, jkNote,
    h('div', { class: 'lbl' }, 'รูปแบบภาพ'), jkLaySeg,
    chk('jkAudio', 'อัดเสียงจากเครื่องด้วย (เสียงคลิป / เว็บ)'), chk('jkFloat', 'แสดงแถบควบคุมลอยขณะอัด'),
    h('div', { class: 'sub', style: { marginTop: '6px' } }, 'กดหยุดแล้วไฟล์จะลงโฟลเดอร์ดาวน์โหลด (Downloads)' + (window.MediaStreamTrackProcessor ? '' : ' · เบราว์เซอร์นี้ต้องเปิดหน้าต่างนี้ให้เห็นตลอดขณะอัด แนะนำ Chrome')));
  let mix = null, micOff = false;
  function setLay(v) { x.jkLay = v; savePrefs(); [...jkLaySeg.children].forEach((b, i) => b.classList.toggle('on', JK_LAY[i][0] === v)); paintPip(); }
  const surfName = (s) => ({ monitor: 'ทั้งจอ', window: 'หน้าต่าง', browser: 'แท็บ' })[s?.getVideoTracks()[0]?.getSettings().displaySurface] || 'จอ';
  function paintJk() {
    jkPick.lastChild.textContent = scrEl ? ' เปลี่ยนจอ / หน้าต่าง / แท็บ' : ' เลือกจอ / หน้าต่าง / แท็บ';
    if (!scrEl) { jkNote.textContent = x.jkLay === 'cam' ? 'รูปแบบกล้องเต็มไม่ต้องเลือกจอ' : 'ยังไม่ได้เลือก · กดปุ่มด้านบน'; return; }
    const hasA = !!scrStream?.getAudioTracks().length;
    jkNote.textContent = 'กำลังจับภาพ: ' + surfName(scrStream) + (x.jkAudio === false ? '' : hasA ? ' · มีเสียงจากเครื่อง ✓' : ' · ไม่มีเสียงจากเครื่อง (บน Mac ให้เลือกเป็นแท็บ Chrome แล้วเปิด "แชร์เสียงแท็บ")');
  }
  async function pickJk() {
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30, width: { ideal: 3840 }, height: { ideal: 2160 } },
        audio: x.jkAudio !== false ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
        selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'include', monitorTypeSurfaces: 'include'
      });
      scrStream?.getTracks().forEach(t => t.stop());
      scrStream = s; scrEl = h('video', { muted: true, playsinline: true, autoplay: true }); scrEl.srcObject = s; await scrEl.play().catch(() => { });
      const vt = s.getVideoTracks()[0]; try { vt.contentHint = 'detail'; } catch { }
      scrF?.close(); scrF = canPipe ? liveFrames(vt) : null;
      vt.addEventListener('ended', () => { if (scrStream !== s) return; scrEl = null; scrStream = null; scrF?.close(); scrF = null; if (rec && x.mode === 'jk') { toast('หยุดแชร์จอแล้ว · หยุดอัดและบันทึกไฟล์ให้', 4000, 'warn'); stopRec(); } paintJk(); });
      const a = s.getAudioTracks()[0]; if (mix && a) mix.ctx.createMediaStreamSource(new MediaStream([a])).connect(mix.dest); // changed source mid-recording: keep its sound too
    } catch (e) { if (e.name !== 'NotAllowedError') toast('เลือกจอไม่ได้: ' + (e.message || e.name), 4000, 'warn'); }
    paintJk();
  }
  const modeSeg = seg([['ink', 'เขียนบน iPad'], ['jk', 'จอคิด · อัดหน้าจอ']], x.mode, v => setMode(v));
  const hSub = h('span', { class: 'sub' }, '');
  function setMode(v) {
    if (rec || starting) { toast('กำลังอัดอยู่ · หยุดอัดก่อนแล้วค่อยสลับ', 3000, 'warn'); [...modeSeg.children].forEach((b, i) => b.classList.toggle('on', ['ink', 'jk'][i] === x.mode)); return; }
    x.mode = v; scrStream?.getTracks().forEach(t => t.stop()); scrEl = null; scrStream = null; scrF?.close(); scrF = null;
    x.src = 'ink'; [...srcSeg.children].forEach((b, i) => b.classList.toggle('on', i === 0)); savePrefs(); paintSrc(); paintMode();
  }
  function paintMode() {
    const jk = x.mode === 'jk';
    codeCard.hidden = jk; jkCard.hidden = !jk; srcNote.hidden = jk; presentBtn.hidden = jk; bar.style.display = jk ? 'none' : '';
    hSub.textContent = jk ? ' อัดหน้าจอเครื่องนี้ + กล้อง + ไมค์' : ' เขียนบน iPad · อัดบน Mac';
    document.title = jk ? 'จอคิด · เส้นคิด Studio' : 'เส้นคิด Studio'; paintJk();
  }
  const sec = (title, open, ...kids) => { const d = h('details', { class: 'studio-sec' }, h('summary', {}, title), h('div', { class: 'studio-sec-b' }, ...kids)); d.open = !!open; return d; };
  const codeCard = h('div', { class: 'studio-card' }, h('div', { class: 'lbl', style: { marginTop: 0 } }, 'รหัสสำหรับ iPad'), code, status);
  const pauseBtn = h('button', { class: 'pill sec', style: { width: '100%', height: '44px' }, hidden: true, onclick: () => togglePause() }, icon('pause'), ' พักการอัด');
  const panel = h('div', { class: 'studio-panel' },
    h('div', { class: 'studio-h' }, h('b', {}, 'เส้นคิด Studio'), hSub),
    modeSeg,
    codeCard, jkCard,
    h('div', { class: 'studio-card' }, micMeter, micState),
    recBtn, pauseBtn, timer, sizeTxt,
    sec('ไมค์และกล้อง', false,
      h('div', { class: 'lbl' }, 'ไมโครโฟน'), micSel,
      h('div', { class: 'lbl' }, 'กล้องครู'), camSel,
      h('div', { class: 'row2' }, h('span', { class: 'sub' }, 'มุม'), posSeg), h('div', { class: 'row2' }, h('span', { class: 'sub' }, 'ขนาด'), camSizeSeg)),
    sec('ภาพในวิดีโอ', false,
      srcNote, pickScr, scrHelp,
      h('div', { class: 'lbl' }, 'ความละเอียด'), resSeg, fmtNote),
    h('div', { style: { flex: 1 } }),
    upBox,
    h('button', { class: 'pill sec', style: { marginTop: '8px' }, onclick: () => closeStudio() }, icon('close'), ' ปิด Studio'));
  paintSrc();
  // presentation mode (for sharing the window into Google Meet): only the board, with a small bar that appears on hover
  const hudT = h('span', {}, ''), hud = h('div', { class: 'studio-hud' }, h('i', { class: 'lv' }), h('b', {}, 'REC'), hudT,
    h('button', { title: 'เริ่ม/หยุดอัด', onclick: () => recBtn.click() }, '●'), h('button', { title: 'ออกจากโหมดนำเสนอ', onclick: () => present(false) }, '✕ ออก'));
  const presentBtn = h('button', { class: 'pill sec', style: { width: '100%' }, onclick: () => present(true) }, icon('tv'), ' นำเสนอ / Google Meet');
  function present(on) { root.classList.toggle('present', on); if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => { }); if (on) toast('โหมดนำเสนอ · ใน Meet กด "นำเสนอ" แล้วเลือกหน้าต่าง/แท็บนี้ · เลื่อนเมาส์ไปขอบล่างเพื่อดูปุ่ม · กด Esc เพื่อออก', 6000); }
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && root.classList.contains('present')) present(false); });
  sizeTxt.after(presentBtn);
  // bar above the picture: what to show (content only / whole iPad screen with tools), how to frame it, full screen
  const fsBtn = h('button', { class: 'sbar-btn', title: 'เต็มจอ (Esc เพื่อออก)', onclick: async () => { present(true); try { await root.requestFullscreen?.(); } catch { } } }, icon('expand'), ' เต็มจอ');
  const bar = h('div', { class: 'studio-bar' }, h('span', { class: 'sub' }, 'แสดง'), srcSeg, fitSeg, h('div', { style: { flex: 1 } }), fsBtn);
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && root.classList.contains('present')) present(false); });
  const cdEl = h('div', { style: { position: 'absolute', inset: 0, display: 'none', alignItems: 'center', justifyContent: 'center', fontSize: '160px', fontWeight: 700, color: '#fff', background: 'rgba(0,0,0,.45)', pointerEvents: 'none' } });
  root.append(h('div', { class: 'studio-main' }, bar, h('div', { class: 'studio-stage' }, cv, hud, cdEl)), panel);
  paintMode();

  const mime = pickMime(); const isMp4 = (mime || '').includes('mp4');
  const canStream = !!window.showSaveFilePicker;
  fmtNote.textContent = (isMp4 ? 'ไฟล์ MP4 (H.264) เปิดใน iMovie / Final Cut ได้เลย' : 'เบราว์เซอร์นี้อัดได้แค่ WebM · iMovie เปิดไม่ได้ แนะนำ Chrome รุ่นล่าสุด') + (canStream ? ' · เขียนลงดิสก์ระหว่างอัด ความยาวไม่จำกัด' : ' · เบราว์เซอร์นี้เก็บไฟล์ในหน่วยความจำจนจบ ไม่เหมาะกับคลิปยาว แนะนำ Chrome');

  function sizeCanvas() { const W = W_OF[x.res], H = Math.round(W * 9 / 16); if (cv.width !== W) { cv.width = W; cv.height = H; } }
  sizeCanvas();
  const credit = creditImage(cv.height);

  // ---- devices ----
  async function fillDevices() {
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }); s.getTracks().forEach(t => t.stop()); } catch { try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach(t => t.stop()); } catch { } }
    const all = await navigator.mediaDevices.enumerateDevices();
    micSel.innerHTML = ''; camSel.innerHTML = '';
    all.filter(d => d.kind === 'audioinput').forEach((d, i) => micSel.append(h('option', { value: d.deviceId }, d.label || `ไมค์ ${i + 1}`)));
    camSel.append(h('option', { value: '' }, 'ไม่ใช้กล้อง'));
    all.filter(d => d.kind === 'videoinput').forEach((d, i) => camSel.append(h('option', { value: d.deviceId }, d.label || `กล้อง ${i + 1}`)));
    if (x.mic && [...micSel.options].some(o => o.value === x.mic)) micSel.value = x.mic;
    if (x.cam && [...camSel.options].some(o => o.value === x.cam)) camSel.value = x.cam;
    await openMic(); await openCam();
  }
  async function openMic() {
    micStream?.getTracks().forEach(t => t.stop()); micStream = null;
    try { micStream = await navigator.mediaDevices.getUserMedia({ audio: micSel.value ? { deviceId: { exact: micSel.value }, echoCancellation: false, noiseSuppression: true } : true }); x.mic = micSel.value; savePrefs(); meter(micStream); }
    catch (e) { toast('เปิดไมค์ไม่ได้: ' + (e.message || e.name), 4000, 'warn'); }
  }
  async function openCam() {
    camStream?.getTracks().forEach(t => t.stop()); camStream = null; camEl = null; camF?.close(); camF = null;
    if (!camSel.value) { x.cam = ''; savePrefs(); return; }
    try { camStream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: camSel.value }, width: { ideal: 1280 }, height: { ideal: 720 } } }); camEl = h('video', { muted: true, playsinline: true, autoplay: true }); camEl.srcObject = camStream; await camEl.play().catch(() => { }); x.cam = camSel.value; savePrefs(); }
    catch (e) { toast('เปิดกล้องไม่ได้: ' + (e.message || e.name), 4000, 'warn'); }
  }
  micSel.onchange = openMic; camSel.onchange = openCam;
  let meterCtx = null, lastLoud = 0, micLevel = 0;
  function meter(stream) {
    try { meterCtx?.close(); } catch { }
    const AC = window.AudioContext || window.webkitAudioContext; meterCtx = new AC(); const an = meterCtx.createAnalyser(); an.fftSize = 512; meterCtx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize), bars = [...micMeter.children]; let peak = 0, peakAt = 0; lastLoud = performance.now();
    const my = meterCtx;
    const tick = () => {
      if (meterCtx !== my || my.state === 'closed') return;
      if (my.state === 'suspended') { micState.textContent = 'แตะตรงไหนก็ได้ในหน้านี้เพื่อเปิดมาตรวัดเสียง'; micState.dataset.s = 'warn'; requestAnimationFrame(tick); return; }
      an.getByteTimeDomainData(buf); let p = 0; for (const v of buf) p = Math.max(p, Math.abs(v - 128)); const lv = Math.min(1, p / 128 * 1.8); micLevel = lv;
      const now = performance.now(); if (lv > peak || now - peakAt > 1200) { peak = lv; peakAt = now; } if (lv > 0.04) lastLoud = now;
      const n = Math.round(lv * bars.length), pk = Math.min(bars.length - 1, Math.round(peak * bars.length));
      bars.forEach((b, i) => { b.className = i < n ? (i > bars.length * 0.85 ? 'on hot' : i > bars.length * 0.65 ? 'on warm' : 'on') : (i === pk && peak > 0.04 ? 'pk' : ''); });
      const tr = stream.getAudioTracks()[0], silent = now - lastLoud > 6000;
      if (!tr || tr.readyState !== 'live') { micState.textContent = 'ไมค์หลุด · เลือกไมค์ใหม่'; micState.dataset.s = 'bad'; }
      else if (tr.muted) { micState.textContent = 'ไมค์ถูกปิดเสียงที่ระบบ'; micState.dataset.s = 'bad'; }
      else if (silent) { micState.textContent = (rec ? '⚠ กำลังอัดแต่ไม่มีเสียงเข้า' : 'ยังไม่ได้ยินเสียง') + ' · ลองพูด หรือเช็กว่าเลือกไมค์ถูกตัว'; micState.dataset.s = rec ? 'bad' : 'warn'; }
      else if (lv > 0.92) { micState.textContent = 'เสียงดังเกิน (แตก) · ถอยห่างไมค์หรือลดเกน'; micState.dataset.s = 'bad'; }
      else { micState.textContent = 'ไมค์ทำงาน ✓ ' + (tr.label || ''); micState.dataset.s = 'ok'; }
      requestAnimationFrame(tick);
    }; tick();
  }
  const wake = () => { try { if (meterCtx?.state === 'suspended') meterCtx.resume(); } catch { } };
  addEventListener('pointerdown', wake, true); addEventListener('keydown', wake, true);

  // ---- drawing ----
  function camMeta(W, H) { const sz = { s: 0.14, m: 0.2, l: 0.28 }[x.camSize] * H; const pos = { tl: { x: sz / W, y: sz / H }, tr: { x: 1 - 0.015, y: sz / H + 0.015 }, bl: { x: sz / W + 0.015, y: 1 - 0.015 }, br: { x: 1 - 0.015, y: 1 - 0.015 } }[x.camPos]; return { camStageW: W, camSize: sz, camPos: pos, camShape: 'circle' }; }
  let waitingMsg = true;
  function paint() {
    const W = cv.width, H = cv.height;
    if (x.mode === 'jk') drawJk(W, H);
    else if (base == null) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#EDEAE2'; ctx.fillRect(0, 0, W, H); ctx.fillStyle = '#6b6f7a'; ctx.font = `${Math.round(H * 0.045)}px "TH Sarabun New", sans-serif`; ctx.textAlign = 'center'; ctx.fillText('รอ iPad เชื่อมต่อ · ใส่รหัสด้านขวาในเส้นคิดบน iPad (เมนู → ส่งภาพไป Studio)', W / 2, H / 2); }
    else { st.seek(Math.max(0, liveT())); st.draw(ctx, W, H, 1); }
    if (x.mode !== 'jk' && x.src === 'screen' && scrEl && scrEl.readyState >= 2) { // whole iPad screen, letterboxed
      const vw = scrEl.videoWidth, vh = scrEl.videoHeight, k = Math.min(W / vw, H / vh), dw = vw * k, dh = vh * k;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#111318'; ctx.fillRect(0, 0, W, H); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(scrEl, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }
    if (camEl && x.mode !== 'jk') drawCamFrame(ctx, camMeta(W, H), camEl, W, H);
    drawCredit(ctx, W, H, credit);
    if (rec) { timer.textContent = fmtTime(elapsed()); if (pipUI) pipUI.t.textContent = fmtTime(elapsed()); sizeTxt.textContent = fmtBytes(bytes) + (fileName ? ' → ' + fileName : ''); }
    hud.style.setProperty('--lv', micLevel.toFixed(2)); hud.dataset.rec = rec ? '1' : ''; hud.dataset.silent = (performance.now() - lastLoud > 6000) ? '1' : ''; if (rec) hudT.textContent = fmtTime(elapsed());
  }
  function frame() { if (!document.hidden) paint(); requestAnimationFrame(frame); }
  // a hidden window gets no animation frames: while it sits behind the lesson, a worker clock keeps the picture and the recording going
  const tickW = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 33)'], { type: 'text/javascript' })));
  tickW.onmessage = () => { if (document.hidden && x.mode === 'jk') paint(); pump?.(); };
  // จอคิด picture: the chosen screen letterboxed (+ camera bubble), or the camera filling the frame.
  // Frames are read straight from the tracks (Chrome), so they keep coming while this window is hidden.
  const canPipe = !!(window.MediaStreamTrackProcessor && window.MediaStreamTrackGenerator && window.VideoFrame);
  function liveFrames(track) {
    const rd = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const o = { f: null, done: false, close() { o.done = true; rd.cancel().catch(() => { }); o.f?.close(); o.f = null; } };
    (async () => { try { while (!o.done) { const { value, done } = await rd.read(); if (done) break; if (o.done) { value.close(); break; } o.f?.close(); o.f = value; } } catch { } })();
    return o;
  }
  const camCv = h('canvas'), camCx = camCv.getContext('2d');
  function camSrc() {
    if (!camEl) return null;
    if (canPipe && camStream && !camF) camF = liveFrames(camStream.getVideoTracks()[0]);
    const f = camF?.f; if (!f) return camEl;
    if (camCv.width !== f.displayWidth || camCv.height !== f.displayHeight) { camCv.width = f.displayWidth; camCv.height = f.displayHeight; }
    camCx.drawImage(f, 0, 0); Object.assign(camCv, { readyState: 4, videoWidth: camCv.width, videoHeight: camCv.height }); return camCv;
  }
  function drawJk(W, H) {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#111318'; ctx.fillRect(0, 0, W, H); ctx.imageSmoothingQuality = 'high';
    const say = (t) => { ctx.fillStyle = '#9aa0ad'; ctx.font = `${Math.round(H * 0.045)}px "TH Sarabun New", sans-serif`; ctx.textAlign = 'center'; ctx.fillText(t, W / 2, H / 2); };
    const cam = camSrc();
    if (x.jkLay === 'cam') {
      if (!cam || cam.readyState < 2) return say('ยังไม่ได้เลือกกล้อง · เลือกได้ที่ "ไมค์และกล้อง" ด้านขวา');
      const vw = cam.videoWidth, vh = cam.videoHeight, k = Math.max(W / vw, H / vh), dw = vw * k, dh = vh * k;
      ctx.drawImage(cam, (W - dw) / 2, (H - dh) / 2, dw, dh); return; // not mirrored: writing behind the teacher reads correctly
    }
    const S = scrF?.f || (scrEl && scrEl.readyState >= 2 ? scrEl : null);
    if (S) { const vw = S.displayWidth || S.videoWidth, vh = S.displayHeight || S.videoHeight, k = Math.min(W / vw, H / vh), dw = vw * k, dh = vh * k; ctx.drawImage(S, (W - dw) / 2, (H - dh) / 2, dw, dh); }
    else say('ยังไม่ได้เลือกจอ · กด "เลือกจอ / หน้าต่าง / แท็บ" ด้านขวา');
    if (x.jkLay === 'pip' && cam) drawCamFrame(ctx, camMeta(W, H), cam, W, H);
  }
  requestAnimationFrame(frame);

  // ---- link ----
  const N = await import('./studio-net.js');
  const setStatus = (s) => { status.textContent = { connecting: 'รอ iPad เชื่อมต่อ…', paired: 'iPad จับคู่แล้ว · กำลังเปิดช่องส่งตรง…', direct: 'เชื่อมต่อตรงกับ iPad ✓', relay: 'เชื่อมต่อผ่านเซิร์ฟเวอร์ (ใช้ได้ ช้ากว่าเล็กน้อย)', closed: 'ปิดแล้ว' }[s] || s; status.dataset.s = s; };
  const loginBtn = h('button', { class: 'pill prim', style: { width: '100%', marginTop: '6px' }, hidden: true }, icon('user'), ' เข้าสู่ระบบด้วย Google (บัญชีครู)');
  status.after(loginBtn);
  async function openRoom() {
    try { peer = await N.createHost(setStatus); code.textContent = peer.code; setStatus('connecting'); loginBtn.hidden = true; peer.onMessage(onMsg); }
    catch (e) { code.textContent = '— — — —'; status.textContent = (e.needLogin ? '' : 'เปิดห้องไม่ได้: ') + (e.message || e); loginBtn.hidden = !e.needLogin; if (/permission|insufficient/i.test(e.message || '')) status.textContent = 'บัญชีนี้ไม่มีสิทธิ์ใช้ Studio · ต้องเป็นบัญชีครู'; }
  }
  loginBtn.onclick = async () => { loginBtn.disabled = true; try { await N.studioLogin(); status.textContent = 'กำลังเปิดห้อง…'; await openRoom(); } catch (e) { status.textContent = 'เข้าสู่ระบบไม่สำเร็จ: ' + (e.code || e.message || e); } finally { loginBtn.disabled = false; } };
  const onMsg = async (m) => {
    if (m.k === 'hello') { base = performance.now() - (m.t || 0); nbName = m.name || ''; data.events.length = 0; st.reset(); st.lastT = -1; st.ink = null; if (!m.again) toast('iPad เชื่อมต่อแล้ว' + (nbName ? ' · ' + nbName : ''), 2500); }
    else if (m.k === 'ping') { lastEvAt = performance.now(); if (base == null) base = performance.now() - (m.t || 0); }
    else if (m.k === 'ev') {
      const ev = m.ev; lastEvAt = performance.now();
      if ((ev[1] === 'base') && ev[3]) ev[3].strokes = await Promise.all(ev[3].strokes.map(strokeIn));
      if ((ev[1] === 'add' || ev[1] === 'rep') && ev[3]) ev[3] = await strokeIn(ev[3]);
      if (ev[1] === 'meta' && data.events.length) { /* the iPad restarted its timeline (a lesson recording started/stopped): keep going, times continue */ }
      if (base == null) base = performance.now() - ev[0];
      // keep the list ordered by time (payload decoding may finish out of order)
      const E = data.events; let i = E.length; while (i > 0 && E[i - 1][0] > ev[0]) i--; E.splice(i, 0, ev);
      if (i < st.i) { st.i = 0; st.lastT = -1; st.reset(); } // inserted behind the cursor: replay from the start (cheap, events are tiny)
    }
    else if (m.k === 'pdfimg') { const img = new Image(); img.onload = () => injectPdfBitmap(m.id, m.n, img); img.src = m.data; }
    else if (m.k === 'bye') { toast('iPad หยุดส่งภาพแล้ว', 3000); setStatus('connecting'); }
  };
  await openRoom();

  // ---- recording ----
  async function startRec() {
    const jk = x.mode === 'jk';
    if (!micStream) { toast('ยังไม่มีไมค์ · เลือกไมค์ก่อน', 3000, 'warn'); return; }
    if (jk) {
      if (x.jkLay !== 'cam' && !scrEl) { toast('เลือกจอที่จะอัดก่อน', 3000, 'warn'); pickJk(); return; }
      if (x.jkLay === 'cam' && !camEl) { toast('ยังไม่ได้เลือกกล้อง · เลือกได้ที่ "ไมค์และกล้อง"', 3000, 'warn'); return; }
    } else if (base == null && !(x.src === 'screen' && scrEl) && !confirm('iPad ยังไม่ได้เชื่อมต่อ จะอัดเลยไหม?')) return;
    const pipP = jk && x.jkFloat !== false ? openPip() : null; // the floating bar must be asked for inside the click, before any await
    const ext = isMp4 ? 'mp4' : 'webm';
    fileName = `${jk ? 'จอคิด' : (nbName || 'เส้นคิด').replace(/[\\/:*?"<>|]/g, '-')} ${new Date().toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }).replace(':', '.')}.${ext}`;
    writer = null; let idbId = null, seq = 0;
    if (canStream && !jk) {
      try { const fh = await window.showSaveFilePicker({ suggestedName: fileName, types: [{ description: 'วิดีโอ', accept: { [isMp4 ? 'video/mp4' : 'video/webm']: ['.' + ext] } }] }); writer = await fh.createWritable(); fileName = fh.name; }
      catch (e) { if (e.name === 'AbortError') return; toast('เลือกที่เก็บไฟล์ไม่ได้ · จะเก็บในเบราว์เซอร์แล้วดาวน์โหลดตอนจบ', 3500, 'warn'); }
    }
    if (!writer) idbId = uid();
    let vTrack, aTracks = micStream.getAudioTracks(); micOff = false; aTracks.forEach(t => { t.enabled = true; });
    if (jk) {
      // video: the canvas pushed frame by frame (keeps going while this window is hidden); sound: mic + the computer's own sound
      if (canPipe) { const gen = new MediaStreamTrackGenerator({ kind: 'video' }), wr = gen.writable.getWriter(); let busy = false; pump = () => { if (busy || rec?.state !== 'recording') return; busy = true; let vf; try { vf = new VideoFrame(cv, { timestamp: Math.round(performance.now() * 1000) }); } catch { busy = false; return; } wr.write(vf).catch(() => { }).finally(() => { busy = false; }); }; vTrack = gen; }
      try {
        const AC = window.AudioContext || window.webkitAudioContext, ac = new AC(), dest = ac.createMediaStreamDestination();
        ac.createMediaStreamSource(micStream).connect(dest);
        const sysA = x.jkAudio !== false ? scrStream?.getAudioTracks()[0] : null; if (sysA) ac.createMediaStreamSource(new MediaStream([sysA])).connect(dest);
        await Promise.race([ac.resume(), new Promise(r => setTimeout(r, 1500))]);
        if (ac.state === 'running') { mix = { ctx: ac, dest }; aTracks = dest.stream.getAudioTracks(); } else ac.close();
      } catch { mix = null; }
      await pipP; await countdown(3);
    }
    if (!vTrack) vTrack = cv.captureStream(30).getVideoTracks()[0];
    const out = new MediaStream([vTrack, ...aTracks]);
    const fail = () => { pump = null; try { mix?.ctx.close(); } catch { } mix = null; closePip(); };
    try { rec = new MediaRecorder(out, { mimeType: mime || undefined, videoBitsPerSecond: KBPS[x.res] * 1000, audioBitsPerSecond: 160000 }); }
    catch (e) { fail(); toast('เริ่มอัดไม่ได้: ' + (e.message || e), 4000, 'warn'); try { await writer?.abort(); } catch { } return; }
    bytes = 0; recStart = performance.now(); pausedMs = 0; recDur = 0;
    const pend = [];
    rec.ondataavailable = (e) => { if (!e.data?.size) return; bytes += e.data.size; if (writer) pend.push(writer.write(e.data).catch(err => { toast('เขียนไฟล์ไม่ได้: ' + err.message, 5000, 'warn'); })); else pend.push(db.addChunk(idbId, seq++, e.data)); };
    rec.onstop = async () => {
      await Promise.allSettled(pend);
      if (writer) { try { await writer.close(); } catch { } toast(`บันทึกแล้ว: ${fileName} (${fmtBytes(bytes)})`, 6000); }
      else { const parts = (await db.chunksOf(idbId)).sort((a, b) => a.seq - b.seq).map(c => c.blob); const blob = new Blob(parts, { type: (mime || 'video/webm').split(';')[0] }); downloadBlob(blob, fileName); askSaved({ id: idbId, name: fileName, type: blob.type }, blob); }
      if (!recDur) recDur = performance.now() - recStart - pausedMs;
      if (jk) { fail(); vTrack.stop?.(); micStream?.getAudioTracks().forEach(t => { t.enabled = true; }); micOff = false; }
      timer.textContent = fmtTime(recDur) + ' · เสร็จแล้ว'; rec = null; pauseBtn.hidden = true; writer = null; recBtn.classList.remove('on'); recBtn.innerHTML = ''; recBtn.append(icon('mic'), ' เริ่มอัด'); peer?.send({ k: 'rec', on: false });
      try { if (navigator.wakeLock && wl) { wl.release(); wl = null; } } catch { }
    };
    rec.start(2000);
    if (idbId) { x.unsaved = [...(x.unsaved || []).filter(u => u.id !== idbId), { id: idbId, name: fileName, type: (mime || 'video/webm').split(';')[0], at: Date.now() }]; savePrefs(); } // 1.9.100: every recording kept in the browser (not only จอคิด) is listed until its file is saved
    paintPause();
    recBtn.classList.add('on'); recBtn.innerHTML = ''; recBtn.append(icon('stop'), ' หยุดอัด'); peer?.send({ k: 'rec', on: true });
    try { wl = await navigator.wakeLock?.request('screen'); } catch { }
    toast('เริ่มอัดแล้ว · ' + (isMp4 ? 'MP4' : 'WebM') + ' ' + x.res + 'p', 2500);
  }
  let wl = null;
  recBtn.onclick = async () => { if (starting) return; if (rec) return stopRec(); starting = true; try { await startRec(); } finally { starting = false; } };
  function elapsed() { if (!rec || rec.state === 'inactive') return recDur; return (rec.state === 'paused' ? pauseAt : performance.now()) - recStart - pausedMs; }
  function stopRec() { if (!rec || rec.state === 'inactive') return; recDur = elapsed(); if (rec.state === 'paused') pausedMs += performance.now() - pauseAt; rec.stop(); }
  function togglePause() {
    if (!rec) return;
    if (rec.state === 'recording') { rec.pause(); pauseAt = performance.now(); toast('พักการอัด · กด "อัดต่อ" เมื่อพร้อม', 2000); }
    else if (rec.state === 'paused') { pausedMs += performance.now() - pauseAt; rec.resume(); toast('อัดต่อแล้ว', 1500); }
    paintPause();
  }
  function paintPause() { const p = rec?.state === 'paused'; pauseBtn.hidden = !rec; pauseBtn.innerHTML = ''; pauseBtn.append(icon(p ? 'play' : 'pause'), p ? ' อัดต่อ' : ' พักการอัด'); paintPip(); }
  function toggleMic() { const t = micStream?.getAudioTracks()[0]; if (!t) return; t.enabled = !t.enabled; micOff = !t.enabled; toast(micOff ? 'ปิดไมค์แล้ว (ไม่มีเสียงพูดในคลิป)' : 'เปิดไมค์แล้ว', 1800); paintPip(); }
  async function countdown(n) {
    for (let i = n; i > 0; i--) { cdEl.textContent = i; cdEl.style.display = 'flex'; if (pipUI) { pipUI.cd.style.display = 'flex'; pipUI.cd.textContent = 'เริ่มอัดใน ' + i + ' …'; } await new Promise(r => setTimeout(r, 1000)); }
    cdEl.style.display = 'none'; if (pipUI) pipUI.cd.style.display = 'none';
  }
  // floating control bar (Chrome's Document Picture-in-Picture): stays on top of the lesson while recording
  const fontUrl = (f) => new URL('../fonts/' + f, import.meta.url).href;
  function openPip() {
    const dp = window.documentPictureInPicture; if (!dp) return null;
    try { return dp.requestWindow({ width: 460, height: 64 }).then(w => { pip = w; buildPip(w); w.addEventListener('pagehide', () => { if (pip === w) { pip = null; pipUI = null; } }); return w; }).catch(() => null); } catch { return null; }
  }
  function closePip() { const w = pip; pip = null; pipUI = null; try { w?.close(); } catch { } }
  function buildPip(w) {
    const d = w.document; d.title = 'จอคิด';
    const css = d.createElement('style');
    css.textContent = `@font-face{font-family:"TH Sarabun New";src:url(${fontUrl('THSarabunNew.woff')}) format("woff")}@font-face{font-family:"TH Sarabun New";font-weight:700;src:url(${fontUrl('THSarabunNew-Bold.woff')}) format("woff")}html,body{margin:0;height:100%;background:#1b1d22;color:#fff;font:20px "TH Sarabun New",sans-serif;overflow:hidden;user-select:none}.b{display:flex;align-items:center;gap:6px;height:100%;padding:0 10px;box-sizing:border-box}.dot{width:12px;height:12px;border-radius:50%;background:#E5484D;flex:none;animation:p 1s infinite}.paused .dot{background:#FBBF24;animation:none}@keyframes p{50%{opacity:.3}}.t{font-variant-numeric:tabular-nums;font-size:26px;font-weight:700;min-width:70px}button{background:#2e323a;color:#fff;border:0;border-radius:999px;height:36px;padding:0 12px;font:inherit;font-size:19px;cursor:pointer;white-space:nowrap}button.off{background:#7a2e31}button.stop{background:#E5484D;margin-left:auto}.cd{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#1b1d22;font-size:30px;font-weight:700}`;
    d.head.append(css);
    const t = h('span', { class: 't' }, '00:00'), cd = h('div', { class: 'cd' }, 'กำลังเตรียม…');
    const pauseB = h('button', { onclick: () => togglePause() }), micB = h('button', { onclick: () => toggleMic() });
    const layB = h('button', { title: 'สลับรูปแบบภาพ', onclick: () => { const o = JK_LAY.map(a => a[0]); setLay(o[(o.indexOf(x.jkLay) + 1) % o.length]); } });
    const b = h('div', { class: 'b' }, h('span', { class: 'dot' }), t, pauseB, micB, layB, h('button', { class: 'stop', onclick: () => stopRec() }, '■ หยุด'));
    d.body.append(b, cd); pipUI = { t, b, pauseB, micB, layB, cd }; paintPip();
  }
  function paintPip() {
    if (!pipUI) return; const p = rec?.state === 'paused';
    pipUI.b.classList.toggle('paused', p); pipUI.pauseB.textContent = p ? '▶ อัดต่อ' : '❚❚ พัก';
    pipUI.micB.textContent = micOff ? 'ไมค์ปิด' : 'ไมค์'; pipUI.micB.classList.toggle('off', micOff);
    pipUI.layB.textContent = (JK_LAY.find(a => a[0] === x.jkLay) || JK_LAY[1])[1];
  }
  window.addEventListener('beforeunload', (e) => { if (rec) { e.preventDefault(); e.returnValue = ''; } });

  // 1.9.100: after a download, the copy in the browser stays until the teacher confirms the file arrived (Chrome may block
  // a download that is not started by a tap, and then the video used to be gone)
  async function forget(u) { await db.deleteRec(u.id).catch(() => { }); x.unsaved = (x.unsaved || []).filter(v => v.id !== u.id); savePrefs(); }
  function askSaved(u, blob, after) {
    toast(`ดาวน์โหลดแล้ว: ${u.name}`, 4000);
    dialog('ได้ไฟล์วิดีโอแล้วหรือยัง', h('p', {}, `ตรวจในโฟลเดอร์ ดาวน์โหลด ว่ามีไฟล์ "${u.name}" แล้ว · ถ้า Chrome ไม่ได้บันทึก (ถูกบล็อก) กด "ดาวน์โหลดอีกครั้ง" · สำเนาในเบราว์เซอร์จะลบเมื่อกด "ได้ไฟล์แล้ว"`),
      [{ label: 'ดาวน์โหลดอีกครั้ง', action: async () => { const b = blob || new Blob((await db.chunksOf(u.id)).sort((a, c) => a.seq - c.seq).map(c => c.blob), { type: u.type || 'video/webm' }); downloadBlob(b, u.name); return false; } },
       { label: 'ไว้ทีหลัง' },
       { label: 'ได้ไฟล์แล้ว', cls: 'prim', flex: 2, action: async () => { await forget(u); } }], { onClose: () => after?.() });
  }
  async function closeStudio() {
    if (rec && !confirm('กำลังอัดอยู่ จะหยุดและปิดห้องอัดไหม?')) return;
    if (rec) { stopRec(); await new Promise(r => setTimeout(r, 1500)); }
    try { peer?.send({ k: 'bye' }); } catch { }
    await peer?.close(true);
    micStream?.getTracks().forEach(t => t.stop()); camStream?.getTracks().forEach(t => t.stop()); scrStream?.getTracks().forEach(t => t.stop()); try { meterCtx?.close(); } catch { }
    location.href = location.pathname.includes('/studio') ? '../' : location.pathname; // back to the main app
  }
  await fillDevices();
  // a recording kept in the browser whose file was never confirmed saved (window closed, crashed, or the download was
  // blocked): offer it again. 1.9.100: the copy is removed only when the teacher says the file is saved (or discards it)
  if (x.jkPending?.id) { x.unsaved = [...(x.unsaved || []).filter(u => u.id !== x.jkPending.id), x.jkPending]; delete x.jkPending; savePrefs(); } // older single slot
  for (const u of (x.unsaved || []).slice()) {
    const parts = (await db.chunksOf(u.id).catch(() => [])).sort((a, b) => a.seq - b.seq).map(c => c.blob);
    if (!parts.length) { x.unsaved = (x.unsaved || []).filter(v => v.id !== u.id); savePrefs(); continue; }
    await new Promise(res => { let dl = false; dialog('พบวิดีโอที่ยังไม่ได้บันทึกเป็นไฟล์', h('p', {}, `"${u.name}" (${fmtBytes(parts.reduce((n, b) => n + b.size, 0))}) ยังอยู่ในเบราว์เซอร์ · ดาวน์โหลดก่อน แล้วค่อยกด "ได้ไฟล์แล้ว"`),
      [{ label: 'ทิ้งวิดีโอนี้', action: async () => { if (!confirm(`ทิ้ง "${u.name}"? ถ้ายังไม่ได้ดาวน์โหลดจะหายถาวร`)) return false; await forget(u); } },
       { label: 'ไว้ทีหลัง' },
       { label: 'ดาวน์โหลด', cls: 'prim', flex: 2, action: () => { dl = true; downloadBlob(new Blob(parts, { type: u.type || 'video/webm' }), u.name); } }],
      { onClose: () => { if (dl) askSaved(u, null, res); else res(); } }); });
  }
}
