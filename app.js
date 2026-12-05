// Condor Music: personal phone player for the Condor music library.
// Songs arrive as batch zips rendered on the PC; choices go back to the PC as a small progress file.
// Everything is stored on the phone (IndexedDB); nothing is sent anywhere.
import { inflateSync } from './vendor/fflate.js';

const $ = id => document.getElementById(id);
const audio = $('audio');
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mmss = t => !isFinite(t) || t < 0 ? '0:00' : Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
const nowIso = () => new Date().toISOString();
let toastTimer;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 1400); }

// ------------------------------------------------------------------ storage
const DB = await new Promise((res, rej) => {
  const r = indexedDB.open('condor-music', 1);
  r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('songs', { keyPath: 'uid' }); d.createObjectStore('audio'); d.createObjectStore('kv'); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const idb = (store, mode, op) => new Promise((res, rej) => {
  const t = DB.transaction(store, mode), req = op(t.objectStore(store));
  t.oncomplete = () => res(req && 'result' in req ? req.result : undefined); t.onerror = t.onabort = () => rej(t.error);
});
const get = (s, k) => idb(s, 'readonly', o => o.get(k));
const put = (s, v, k) => idb(s, 'readwrite', o => k === undefined ? o.put(v) : o.put(v, k));
const del = (s, k) => idb(s, 'readwrite', o => o.delete(k));
const all = s => idb(s, 'readonly', o => o.getAll());
const saveKV = (k, v) => put('kv', v, k);
navigator.storage?.persist?.();

const songs = new Map((await all('songs')).map(s => [s.uid, s]));
let decisions = (await get('kv', 'decisions')) || {};   // uid -> { v: 'keep' | 'skip' | 'none', t: ISO time }
let heard = (await get('kv', 'heard')) || {};           // uid -> times heard
let recent = (await get('kv', 'recent')) || [];         // uids, newest first
const prefs = Object.assign({ shuffle: true, auto: true, mode: 'new', regions: [], cur: null }, (await get('kv', 'prefs')) || {});
const savePrefs = () => saveKV('prefs', prefs);

// ------------------------------------------------------------------ queue
const verdict = u => decisions[u]?.v;
const judged = u => verdict(u) === 'keep' || verdict(u) === 'skip';
const inMode = s => prefs.mode === 'all' || (prefs.mode === 'kept' ? verdict(s.uid) === 'keep' : !judged(s.uid));
const playable = () => [...songs.values()].filter(s => s.hasAudio && inMode(s));
const pool = () => playable().filter(s => !prefs.regions.length || prefs.regions.includes(s.region));
const byOrder = (a, b) => (a.order || 0) - (b.order || 0);
let cur = null;
const playedRun = new Set(), history = [];
function pickNext() {
  const p = pool();
  if (prefs.shuffle) {
    let c = p.filter(s => s.uid !== cur && !playedRun.has(s.uid));
    if (!c.length) { playedRun.clear(); c = p.filter(s => s.uid !== cur); }
    if (!c.length) c = p;
    return c.length ? c[Math.floor(Math.random() * c.length)].uid : null;
  }
  const list = p.sort(byOrder), i = list.findIndex(s => s.uid === cur);
  const n = i >= 0 ? list[i + 1] : list[0];
  return (n || list[0] || {}).uid || null;
}

// ------------------------------------------------------------------ playback
// With the screen locked, iOS stops running the app while a song is being read from storage, so a song switched in
// the background must start with no waiting: the next song (and the previous one) is read ahead of time and kept ready
// as an object URL, and ⏭ / auto-next swap it in synchronously.
let heardMarked = false, upcoming = null;            // upcoming = uid of the song ready to go next
const urls = new Map();                                // uid -> object URL (current, previous, upcoming only)
async function urlFor(uid) {
  if (urls.has(uid)) return urls.get(uid);
  const blob = await get('audio', uid);
  if (!blob) { const s = songs.get(uid); if (s) { s.hasAudio = false; await put('songs', s); } return null; }
  const u = URL.createObjectURL(blob); urls.set(uid, u); return u;
}
function trimUrls() {
  const keep = new Set([cur, upcoming, history[history.length - 2]]);
  for (const [uid, u] of urls) if (!keep.has(uid)) { URL.revokeObjectURL(u); urls.delete(uid); }
}
async function prepareUpcoming() {
  const u = pickNext();
  if (u && u !== upcoming) { upcoming = u; await urlFor(u); dlog('ready next: ' + (songs.get(u)?.title || u)); }
  if (!u) upcoming = null;
  const p = history[history.length - 2]; if (p) await urlFor(p);
  trimUrls();
}
// Synchronous switch: set the source and call play() in the same turn as the button press or 'ended' event.
function start(uid, src, how) {
  const s = songs.get(uid);
  cur = uid; prefs.cur = uid; savePrefs();
  playedRun.add(uid); if (history[history.length - 1] !== uid) history.push(uid);
  heardMarked = false;
  audio.src = src;
  audio.loop = !prefs.auto && s.mode !== 'loop';
  const p = audio.play();
  dlog(`${how}: ${s.title}${document.hidden ? ' (screen off)' : ''}`);
  if (p) p.then(() => { addRecent(uid); dlog('playing'); })
    .catch(e => { dlog('play refused: ' + e.name); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; renderPaused(); });
  setMeta(s);
  try { navigator.mediaSession?.setPositionState?.({ duration: s.seconds || 1, position: 0, playbackRate: 1 }); } catch {}
  renderCard(); renderTop();
  if (upcoming === uid) upcoming = null;
  prepareUpcoming();
}
async function load(uid, autoplay) {
  const s = songs.get(uid); if (!s) return;
  const src = await urlFor(uid);
  if (!src) return next();
  if (autoplay) return start(uid, src, 'start');
  cur = uid; prefs.cur = uid; savePrefs();
  if (history[history.length - 1] !== uid) history.push(uid);
  heardMarked = false; audio.src = src; audio.loop = !prefs.auto && s.mode !== 'loop';
  setMeta(s); renderCard(); renderTop(); prepareUpcoming();
}
function next(how = 'next') {
  const u = upcoming;
  if (u && u !== cur && urls.has(u) && songs.get(u)?.hasAudio && pool().some(s => s.uid === u)) return start(u, urls.get(u), how);
  dlog(how + ': nothing ready, loading');
  const n = pickNext();
  if (n) load(n, true); else { cur = null; audio.pause(); audio.removeAttribute('src'); renderCard(); renderTop(); }
}
function prev() {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  const p = history[history.length - 2];
  if (p && urls.has(p) && songs.get(p)?.hasAudio) { history.pop(); history.pop(); return start(p, urls.get(p), 'previous'); }
  audio.currentTime = 0;
}
async function togglePlay() {
  if (!cur) { const u = pickNext(); if (u) return load(u, true); return; }
  if (audio.paused) { try { await audio.play(); addRecent(cur); } catch (e) { dlog('play refused: ' + e.name); } } else audio.pause();
}
// Diagnostics: the last 60 playback events, kept on the phone (Library → Diagnostics) to see what happened while locked.
let dlogList = (await get('kv', 'dlog')) || [], dlogTimer;
function dlog(msg) {
  dlogList.push(new Date().toTimeString().slice(0, 8) + ' ' + msg); dlogList = dlogList.slice(-60);
  clearTimeout(dlogTimer); dlogTimer = setTimeout(() => saveKV('dlog', dlogList), 300);
}
function markHeard(u) { if (!u) return; heard[u] = (heard[u] || 0) + 1; saveKV('heard', heard); }
function addRecent(u) { recent = [u, ...recent.filter(x => x !== u)].slice(0, 40); saveKV('recent', recent); }
function setVerdict(u, v) { decisions[u] = { v, t: nowIso() }; saveKV('decisions', decisions); }
function decide(v) {
  if (!cur) return;
  const u = cur;
  setVerdict(u, v);
  if (!heardMarked) { markHeard(u); heardMarked = true; }
  addRecent(u);
  toast(v === 'keep' ? '♥ Kept' : '✕ Skipped');
  flyOut(v, () => next());
}

audio.addEventListener('timeupdate', () => {
  const s = songs.get(cur); if (!s) return;
  const t = audio.currentTime, d = audio.duration || s.seconds || 0;
  if (!seeking) { $('seek').max = d || 100; $('seek').value = t; $('tcur').textContent = mmss(t); $('tdur').textContent = mmss(d); }
  if (!heardMarked && t > 10) { heardMarked = true; markHeard(cur); }
  // Loop song: the file holds intro + loop twice + fade; jump back one loop length before the fade, forever.
  if (!prefs.auto && s.mode === 'loop' && s.loopB > s.loopA) {
    const len = s.loopB - s.loopA;
    if (t >= s.loopB + len - 0.6) audio.currentTime = t - len;
  }
  try { navigator.mediaSession?.setPositionState?.({ duration: d, position: Math.min(t, d), playbackRate: 1 }); } catch {}
});
audio.addEventListener('ended', () => {
  const s = songs.get(cur);
  if (!prefs.auto && s) { audio.currentTime = s.mode === 'loop' && s.loopA ? s.loopA : 0; audio.play().catch(e => dlog('loop play refused: ' + e.name)); return; }
  next('auto-next');
});
audio.addEventListener('play', () => { renderPaused(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'; });
audio.addEventListener('pause', () => { renderPaused(); if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'; });
let seeking = false;
$('seek').addEventListener('input', () => { seeking = true; $('tcur').textContent = mmss(+$('seek').value); });
$('seek').addEventListener('change', () => { audio.currentTime = +$('seek').value; seeking = false; });

// Lock screen / Control Center / AirPods. Only next & previous track are offered, so iOS shows ⏮ ⏭ (not ±10 s).
const artCache = {};
function art(region) {
  if (artCache[region]) return artCache[region];
  const c = document.createElement('canvas'); c.width = c.height = 512; const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 512, 512); gr.addColorStop(0, '#1c3a85'); gr.addColorStop(1, '#081029');
  g.fillStyle = gr; g.fillRect(0, 0, 512, 512);
  g.fillStyle = 'rgba(255,255,255,.9)';                       // simple angular condor wings
  g.beginPath(); g.moveTo(256, 170); g.lineTo(70, 120); g.lineTo(150, 175); g.lineTo(256, 215); g.lineTo(362, 175); g.lineTo(442, 120); g.closePath(); g.fill();
  g.beginPath(); g.moveTo(236, 205); g.lineTo(256, 250); g.lineTo(276, 205); g.closePath(); g.fill();
  g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.font = '700 64px -apple-system, system-ui, sans-serif';
  g.fillText(String(region || 'Condor').toUpperCase(), 256, 360, 470);
  g.fillStyle = '#8fb3ff'; g.font = '500 30px -apple-system, system-ui, sans-serif'; g.fillText('Condor Music', 256, 420);
  return (artCache[region] = c.toDataURL('image/png'));
}
function setMeta(s) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: s.title, artist: `${s.game} · ${s.region}`, album: 'Condor Music',
    artwork: [{ src: art(s.region), sizes: '512x512', type: 'image/png' }] });
  registerMediaButtons();
}
// iOS keeps its default ±10 s buttons unless the track buttons are registered once the audio is actually playing,
// so this runs at start, on every 'play', and after each new song's metadata.
function registerMediaButtons() {
  if (!('mediaSession' in navigator)) return;
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  h('seekbackward', null); h('seekforward', null);
  h('previoustrack', () => { dlog('⏮ pressed'); prev(); }); h('nexttrack', () => { dlog('⏭ pressed'); next('⏭'); });
  h('play', () => togglePlay()); h('pause', () => audio.pause());
  h('seekto', d => { audio.currentTime = d.seekTime; });
}
registerMediaButtons();
audio.addEventListener('play', registerMediaButtons);
document.addEventListener('visibilitychange', () => dlog(document.hidden ? 'screen off / app hidden' : 'app visible'));
['stalled', 'error'].forEach(t => audio.addEventListener(t, () => dlog('audio ' + t + (audio.error ? ' ' + audio.error.code : ''))));
audio.addEventListener('loadedmetadata', registerMediaButtons);

// ------------------------------------------------------------------ play view
function renderTop() {
  const base = playable(), c = {};
  base.forEach(s => c[s.region] = (c[s.region] || 0) + 1);
  const order = ['Kanto', 'Johto', 'Hoenn', 'Sinnoh', 'Unova', 'Kalos', 'Alola', 'Galar', 'Paldea', 'Hisui', 'Orre', 'Spin-off', 'Custom', 'Not Pokémon'];
  const regs = order.concat(Object.keys(c).filter(r => !order.includes(r)).sort()).filter(r => c[r] || prefs.regions.includes(r));
  $('regions').innerHTML = regs.length > 1 || prefs.regions.length
    ? regs.map(r => `<span class="chip ${prefs.regions.includes(r) ? 'on' : ''}" data-r="${esc(r)}">${esc(r)}<small>${c[r] || 0}</small></span>`).join('') : '';
  $('left').textContent = songs.size ? `${pool().length} song${pool().length === 1 ? '' : 's'} here` : '';
  $('mode').value = prefs.mode;
  $('bshuffle').classList.toggle('on', prefs.shuffle);
  $('bauto').className = prefs.auto ? 'on' : 'loop';
  $('bauto').textContent = prefs.auto ? '⏩ Auto-next' : '🔁 Loop song';
  const off = !cur; $('bskip').disabled = $('bkeep').disabled = off;
}
function renderCard() {
  const s = songs.get(cur), st = $('stage');
  if (!s) {
    const msg = !songs.size ? 'No songs yet.<br>Import a batch in <b>Library</b>.'
      : !playable().length && prefs.mode === 'new' ? 'You judged every song on the phone. 🎉<br>Export your progress in <b>Library</b>, then import the next batch.'
      : 'Nothing here with these filters.';
    st.innerHTML = `<div class="empty"><div style="font-size:42px">♫</div><div>${msg}</div></div>`; return;
  }
  const v = verdict(s.uid);
  st.innerHTML = `<div class="card ${audio.paused ? 'isPaused' : ''}" id="card">
    <svg class="wing" viewBox="0 0 400 120" preserveAspectRatio="xMidYMid meet"><path d="M200 30 L20 0 L95 45 L200 80 L305 45 L380 0 Z M185 72 L200 110 L215 72 Z" fill="#fff"/></svg>
    <div class="region">${esc(s.region)}</div><div class="stars">${'★'.repeat(s.stars || 0)}</div>
    <div class="stamp k">KEEP</div><div class="stamp s">SKIP</div>
    <div class="title">${esc(s.title)}</div>
    <div class="game">${esc(s.game)}</div>
    <div class="who">${esc(s.arranger)}${v === 'keep' ? ' · ♥ kept' : v === 'skip' ? ' · skipped before' : ''}</div>
    <div class="tags">${(s.tags || []).filter(t => t !== 'other').map(t => `<span>${esc(t)}</span>`).join('')}</div>
    <div class="paused">▶</div></div>`;
  wireSwipe($('card'));
}
function renderPaused() { const c = $('card'); if (c) c.classList.toggle('isPaused', audio.paused); }
function flyOut(v, done) {
  const c = $('card'); if (!c) return done();
  c.style.transform = `translateX(${v === 'keep' ? 140 : -140}%) rotate(${v === 'keep' ? 22 : -22}deg)`; c.style.opacity = '0';
  setTimeout(done, 200);
}
function wireSwipe(card) {
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, active = false;
  const stamps = () => [card.querySelector('.stamp.k'), card.querySelector('.stamp.s')];
  card.style.touchAction = 'none';
  card.addEventListener('pointerdown', e => { active = true; x0 = e.clientX; y0 = e.clientY; t0 = Date.now(); dx = 0; card.classList.add('drag'); card.setPointerCapture(e.pointerId); });
  card.addEventListener('pointermove', e => {
    if (!active) return;
    dx = e.clientX - x0;
    card.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`;
    const [k, s] = stamps(); k.style.opacity = Math.max(0, Math.min(1, dx / 110)); s.style.opacity = Math.max(0, Math.min(1, -dx / 110));
  });
  const end = e => {
    if (!active) return; active = false; card.classList.remove('drag');
    const moved = Math.hypot(e.clientX - x0, e.clientY - y0);
    if (dx > 100) return decide('keep');
    if (dx < -100) return decide('skip');
    card.style.transform = ''; stamps().forEach(s => s.style.opacity = 0);
    if (moved < 10 && Date.now() - t0 < 400) togglePlay();
  };
  card.addEventListener('pointerup', end); card.addEventListener('pointercancel', end);
}
$('bkeep').onclick = () => decide('keep');
$('bskip').onclick = () => decide('skip');
$('bnext').onclick = () => next();
$('bshuffle').onclick = () => { prefs.shuffle = !prefs.shuffle; savePrefs(); renderTop(); };
$('bauto').onclick = () => {
  prefs.auto = !prefs.auto; savePrefs(); const s = songs.get(cur);
  audio.loop = !!s && !prefs.auto && s.mode !== 'loop'; renderTop(); toast(prefs.auto ? 'Auto-next' : 'Looping this song');
};
$('mode').onchange = () => { prefs.mode = $('mode').value; savePrefs(); renderTop(); if (!cur) renderCard(); };
$('regions').onclick = e => {
  const c = e.target.closest('[data-r]'); if (!c) return;
  const r = c.dataset.r; prefs.regions = prefs.regions.includes(r) ? prefs.regions.filter(x => x !== r) : [...prefs.regions, r];
  savePrefs(); renderTop(); if (!cur) renderCard();
};

// ------------------------------------------------------------------ just played
function renderRecent() {
  const list = recent.map(u => songs.get(u)).filter(Boolean);
  $('recent').innerHTML = list.length ? list.map(s => {
    const v = verdict(s.uid);
    return `<div class="item"><div class="txt"><div class="t">${esc(s.title)}</div><div class="s">${esc(s.game)} · ${esc(s.region)}</div></div>
      <button class="x ${v === 'skip' ? 'on' : ''}" data-x="${s.uid}">✕</button><button class="k ${v === 'keep' ? 'on' : ''}" data-k="${s.uid}">♥</button>
      ${s.hasAudio ? `<button data-p="${s.uid}">▶</button>` : ''}</div>`;
  }).join('') : '<p class="meta">Nothing played yet.</p>';
}
$('recent').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.k) setVerdict(b.dataset.k, verdict(b.dataset.k) === 'keep' ? 'none' : 'keep');
  else if (b.dataset.x) setVerdict(b.dataset.x, verdict(b.dataset.x) === 'skip' ? 'none' : 'skip');
  else if (b.dataset.p) { load(b.dataset.p, true); }
  renderRecent(); renderTop();
};

// ------------------------------------------------------------------ library: import, export, space
async function renderLib() {
  const list = [...songs.values()], withAudio = list.filter(s => s.hasAudio);
  const vals = Object.values(decisions), k = vals.filter(d => d.v === 'keep').length, x = vals.filter(d => d.v === 'skip').length;
  let space = '';
  try { const est = await navigator.storage.estimate(); space = ` · using ${(est.usage / 1048576).toFixed(0)} MB`; } catch {}
  $('libStats').innerHTML = `${withAudio.length} songs ready to play${space}<br>${k} kept · ${x} skipped · ${Object.keys(heard).length} heard`;
  const batches = {};
  list.forEach(s => { const b = batches[s.batch] ??= { n: 0, a: 0, order: s.order }; b.n++; if (s.hasAudio) b.a++; });
  $('batches').innerHTML = Object.entries(batches).sort((a, b) => b[1].order - a[1].order).map(([name, b]) =>
    `<div class="item"><div class="txt"><div class="t">${esc(name)}</div><div class="s">${b.a} of ${b.n} songs on the phone</div></div>
     <button data-rm="${esc(name)}">Remove</button></div>`).join('');
}
$('diag').addEventListener('toggle', () => { $('dlogText').textContent = dlogList.join('\n') || 'Nothing logged yet.'; });
$('bcopylog').onclick = async () => {
  const text = `Condor Music log (${navigator.userAgent})\n` + dlogList.join('\n');
  try { await navigator.clipboard.writeText(text); toast('Log copied'); } catch { toast('Select the text and copy it'); }
};
$('bimport').onclick = () => $('file').click();
$('file').onchange = async () => {
  const f = $('file').files[0]; $('file').value = ''; if (!f) return;
  $('importBar').hidden = false; $('importState').textContent = 'Importing ' + f.name + '…';
  try { const r = await importZip(f, p => $('importBar').firstElementChild.style.width = (p * 100).toFixed(0) + '%');
    $('importState').textContent = `Added ${r.added} songs from ${r.name}${r.missing ? ` (${r.missing} had no audio)` : ''}.`;
    toast(`${r.added} songs added`); renderTop(); if (!cur) { const u = pickNext(); if (u) load(u, false); }
  } catch (err) { $('importState').textContent = 'Import failed: ' + err.message; }
  $('importBar').hidden = true; renderLib();
};
// Reads the zip's central directory (its table of contents) and then each file by offset.
// The older streaming reader scanned the audio for zip markers and broke when a song's bytes happened to contain one (batch 3, 5 Dec 2026).
async function zipEntries(f) {
  const bytes = async (start, len) => new Uint8Array(await f.slice(start, start + len).arrayBuffer());
  const tailLen = Math.min(f.size, 65557), tail = await bytes(f.size - tailLen, tailLen), tv = new DataView(tail.buffer);
  let e = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('this file is not a zip (or it did not finish downloading)');
  let count = tv.getUint16(e + 10, true), cdSize = tv.getUint32(e + 12, true), cdOff = tv.getUint32(e + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff) { // zip64
    const l = e - 20; if (l < 0 || tv.getUint32(l, true) !== 0x07064b50) throw new Error('zip64 record missing');
    const z = new DataView((await bytes(Number(tv.getBigUint64(l + 8, true)), 56)).buffer);
    count = Number(z.getBigUint64(32, true)); cdSize = Number(z.getBigUint64(40, true)); cdOff = Number(z.getBigUint64(48, true));
  }
  const cd = await bytes(cdOff, cdSize), cv = new DataView(cd.buffer), out = [];
  for (let p = 0, k = 0; k < count; k++) {
    if (cv.getUint32(p, true) !== 0x02014b50) throw new Error('damaged zip table of contents');
    const method = cv.getUint16(p + 10, true), fnl = cv.getUint16(p + 28, true), exl = cv.getUint16(p + 30, true), cml = cv.getUint16(p + 32, true);
    let csize = cv.getUint32(p + 20, true), usize = cv.getUint32(p + 24, true), off = cv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(cd.subarray(p + 46, p + 46 + fnl));
    for (let x = p + 46 + fnl, xe = x + exl; x + 4 <= xe;) { // zip64 extra field
      const id = cv.getUint16(x, true), sz = cv.getUint16(x + 2, true);
      if (id === 1) { let q = x + 4; if (usize === 0xffffffff) { usize = Number(cv.getBigUint64(q, true)); q += 8; } if (csize === 0xffffffff) { csize = Number(cv.getBigUint64(q, true)); q += 8; } if (off === 0xffffffff) off = Number(cv.getBigUint64(q, true)); }
      x += 4 + sz;
    }
    out.push({ name, method, csize, usize, off });
    p += 46 + fnl + exl + cml;
  }
  const read = async en => {
    const lh = new DataView((await bytes(en.off, 30)).buffer);
    if (lh.getUint32(0, true) !== 0x04034b50) throw new Error('damaged zip entry ' + en.name);
    const raw = await bytes(en.off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true), en.csize);
    if (en.method === 0) return raw;
    if (en.method === 8) return inflateSync(raw, { out: new Uint8Array(en.usize) });
    throw new Error('unsupported compression in ' + en.name);
  };
  return { entries: out, read };
}
async function importZip(f, progress) {
  const { entries, read } = await zipEntries(f);
  const mfe = entries.find(en => en.name === 'batch.json');
  const manifest = mfe ? JSON.parse(new TextDecoder().decode(await read(mfe))) : null;
  if (!manifest || manifest.kind !== 'condor-phone-batch') throw new Error('this zip is not a Condor batch (no batch.json)');
  const got = new Set(), total = entries.reduce((a, en) => a + en.csize, 0) || 1; let done = 0, writes = [];
  for (const en of entries) {
    const m = en.name.match(/-([0-9a-f]{10})\.m4a$/);
    if (m) { const data = await read(en); got.add(m[1]); writes.push(put('audio', new Blob([data], { type: 'audio/mp4' }), m[1])); }
    done += en.csize; progress(done / total);
    if (writes.length > 6) { await Promise.all(writes); writes = []; }
  }
  await Promise.all(writes);
  const base = Date.parse(manifest.created) || Date.now();
  const recs = manifest.songs.map((s, i) => Object.assign({}, s, { batch: manifest.name, order: base + i, hasAudio: got.has(s.uid) }));
  await idb('songs', 'readwrite', o => { recs.forEach(r => o.put(r)); return null; });
  recs.forEach(r => songs.set(r.uid, r));
  return { added: recs.filter(r => r.hasAudio).length, missing: recs.filter(r => !r.hasAudio).length, name: manifest.name };
}
$('bexport').onclick = async () => {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const name = `condor-phone-progress-${stamp}.json`;
  const data = { kind: 'condor-phone-progress', version: 1, exported: nowIso(), decisions, heard };
  const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
  const n = Object.values(decisions).filter(d => d.v !== 'none').length;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); }
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); }
    $('exportState').textContent = `Exported ${n} choices and ${Object.keys(heard).length} heard songs. Save it where the PC can reach it (OneDrive, Google Drive).`;
  } catch (err) { if (err.name !== 'AbortError') $('exportState').textContent = 'Export failed: ' + err.message; }
};
$('bfree').onclick = async () => {
  const gone = [...songs.values()].filter(s => s.hasAudio && judged(s.uid) && s.uid !== cur);
  if (!gone.length) return toast('Nothing to remove');
  if (!confirm(`Remove the audio of ${gone.length} judged songs? Your keeps and skips stay. Export your progress first.`)) return;
  for (const s of gone) { await del('audio', s.uid); s.hasAudio = false; await put('songs', s); }
  toast(`Removed ${gone.length} songs`); renderLib(); renderTop();
};
$('batches').onclick = async e => {
  const b = e.target.closest('[data-rm]'); if (!b) return;
  const name = b.dataset.rm, list = [...songs.values()].filter(s => s.batch === name);
  if (!confirm(`Remove batch ${name} (${list.length} songs) from the phone? Your keeps and skips stay.`)) return;
  if (list.some(s => s.uid === cur)) { audio.pause(); cur = null; }
  for (const s of list) { await del('audio', s.uid); await del('songs', s.uid); songs.delete(s.uid); }
  renderLib(); renderTop(); renderCard();
};

// ------------------------------------------------------------------ tabs, install hint, start
document.querySelector('nav').onclick = e => {
  const b = e.target.closest('[data-v]'); if (!b) return;
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === b.dataset.v));
  if (b.dataset.v === 'vrecent') renderRecent();
  if (b.dataset.v === 'vlib') renderLib();
};
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
$('installHint').hidden = standalone;
dlog(`app v6 ${standalone ? 'home-screen' : 'browser'}; ${window.__fitInfo}; after fit: page ${document.body.getBoundingClientRect().height}, nav bottom ${document.querySelector('nav').getBoundingClientRect().bottom}`);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
renderTop();
if (prefs.cur && songs.get(prefs.cur)?.hasAudio) await load(prefs.cur, false);
else { const u = pickNext(); if (u) await load(u, false); else renderCard(); }
window.__app = { songs, get decisions() { return decisions; }, get heard() { return heard; }, get cur() { return cur; }, get upcoming() { return upcoming; }, get log() { return dlogList; }, prefs, decide, next, load, importZip, togglePlay, audio };
