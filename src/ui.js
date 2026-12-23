import { Player } from './player.js';
import { openJellyfin, findNext, rememberNav } from './jellyfin.js';
import { jar } from './cookies.js';
import { initStats } from './stats-ui.js';

const $ = (id) => document.getElementById(id);
const root = $('player'), seek = $('seek'), msg = $('msg');
const player = new Player($('screen'));

const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const flag = (name, on) => root.classList.toggle(name, on);

// ---- state classes ----
flag('paused', true);
player.addEventListener('play', () => flag('paused', false));
player.addEventListener('pause', () => flag('paused', true));
player.addEventListener('waiting', () => flag('waiting', true));
player.addEventListener('playing', () => flag('waiting', false));
player.addEventListener('ready', () => { flag('loading', false); flag('ready', true); msg.textContent = ''; });
player.addEventListener('error', (e) => showError(e.detail));

function showError(err) {
  flag('loading', false); flag('waiting', false); flag('ready', false);
  msg.className = 'msg err';
  msg.textContent = String(err?.message || err);
}

// ---- resume state (cookie, 7 days): what was playing and where ----
const playJar = jar('stream-playback', 7 * 86400);
let current = { url: null, info: null }; // info: Jellyfin item info when it came from the Jellyfin modal
let canSave = false, lastSave = 0, loadSeq = 0;
function savePlayback() {
  if (!canSave || !player.duration) return;
  playJar.set({ url: current.url, t: Math.round(player.time * 10) / 10, info: current.info });
}

// ---- loading ----
async function load(url, { info = null, resumeAt = 0 } = {}) {
  const id = ++loadSeq;
  hideCard();
  current = { url, info };
  canSave = false;
  history.replaceState(null, '', '?src=' + encodeURIComponent(url));
  $('url').value = url;
  flag('ready', false); flag('loading', true);
  msg.className = 'msg'; msg.textContent = '';
  try {
    if (!('VideoDecoder' in window)) throw new Error('This browser has no WebCodecs support.');
    await player.load(url, resumeAt);
    if (id !== loadSeq) return;
    if (player.width && player.height) root.style.setProperty('--ar', player.width / player.height);
    if (resumeAt > 0) {
      if (resumeAt >= player.duration - 1) showUpNext(); // it had finished: player already parked at the end
    }
    canSave = true;
    savePlayback();
  } catch (e) { if (id === loadSeq) showError(e); }
}
const fromJellyfin = (url, _title, info) => load(url, { info });
$('load').addEventListener('submit', (e) => { e.preventDefault(); const u = $('url').value.trim(); if (u) load(u); });
$('jellyfin').onclick = () => openJellyfin(fromJellyfin);


// ---- end-of-video card: next episode, or a way back into Jellyfin ----
const card = $('upnext');
let cardSeq = 0;
function hideCard() { cardSeq++; card.hidden = true; card.replaceChildren(); card.onclick = card.onkeydown = null; }
const h = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

// The whole card is the button.
function armCard(action) {
  card.onclick = action;
  card.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); action(); } };
}

async function showUpNext() {
  if (!current.info) return;
  const mine = ++cardSeq;
  let next = null;
  try { next = await findNext(current.info); } catch { /* offline or signed out: fall back to the Jellyfin button */ }
  if (mine !== cardSeq) return;
  card.replaceChildren();
  next ? nextCard(next) : doneCard();
  card.hidden = false;
  card.focus({ preventScroll: true });
}

function doneCard() {
  card.append(
    h('div', { className: 'un-thumb plain' }, h('span', { className: 'un-play', textContent: '☰' })),
    h('div', { className: 'un-text' }, h('small', { textContent: 'Finished' }), h('strong', { textContent: 'Open Jellyfin to pick something else' })));
  armCard(() => openJellyfin(fromJellyfin, { root: true }));
}

function nextCard(next) {
  const note = h('p', { className: 'un-note' });
  const label = h('small', { textContent: 'Up next · ' + next.label });
  card.append(
    h('div', { className: 'un-thumb' }, next.thumb ? h('img', { src: next.thumb, alt: '' }) : '', h('span', { className: 'un-play', textContent: '▶' })),
    h('div', { className: 'un-text' }, label, h('strong', { textContent: next.name }), note));
  const go = (url) => { rememberNav(next.info); load(url, { info: next.info }).then(() => player.play()); };
  let blocked = null, busy = false;
  armCard(async () => {
    if (blocked) return go(blocked);
    if (busy) return;
    busy = true; note.textContent = 'Checking…';
    try {
      const r = await next.prepare();
      if (r.ok) return go(r.url);
      blocked = r.url;
      note.textContent = `The server can't play this (${r.why}). Click again to try anyway.`;
    } catch (e) { note.textContent = String(e.message || e); }
    busy = false;
  });
}

player.addEventListener('ended', () => { savePlayback(); showUpNext(); });
player.addEventListener('play', hideCard);
player.addEventListener('seeking', () => { hideCard(); savePlayback(); });
player.addEventListener('pause', savePlayback);
addEventListener('pagehide', () => { savePlayback(); player.release(); }); // also stops a Jellyfin transcode
document.addEventListener('visibilitychange', () => document.hidden && savePlayback());

// ---- stats for nerds ----
const stats = initStats({ player, button: $('statsbtn'), panel: $('stats'), text: $('stats-text'), copy: $('stats-copy'), close: $('stats-close'), getUrl: () => current.url });

// ---- transport ----
const toggle = () => player.toggle();
$('playbtn').onclick = toggle;
$('bigplay').onclick = toggle;
const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen());
$('fsbtn').onclick = fullscreen;

// ---- tap: single = play/pause, double = ±15s on the left/right half, keep tapping to keep skipping ----
const SKIP = 15;
const fb = { '-1': $('skip-l'), 1: $('skip-r') };
let tapTimer, lastTapAt = 0, lastSide = 0, chain = false, chainTimer, chainTotal = 0;
function skip(side) {
  if (!player.duration) return;
  chainTotal = Math.sign(chainTotal) === side ? chainTotal + side * SKIP : side * SKIP; // signed running total
  player.seek(player.time + side * SKIP);
  const e = fb[side];
  e.textContent = `${side < 0 ? '−' : '+'}${Math.abs(chainTotal)} s`;
  fb[-side].classList.remove('on');
  e.classList.remove('on'); void e.offsetWidth; e.classList.add('on');
  clearTimeout(chainTimer);
  chainTimer = setTimeout(() => { chain = false; chainTotal = 0; }, 700);
}
$('screen').addEventListener('click', (e) => {
  if (!player.duration) return;
  const r = e.currentTarget.getBoundingClientRect();
  const side = e.clientX < r.left + r.width / 2 ? -1 : 1;
  const now = performance.now();
  if (chain) return skip(side);
  if (now - lastTapAt < 300 && side === lastSide) {
    clearTimeout(tapTimer);
    lastTapAt = 0; chain = true; chainTotal = 0;
    return skip(side);
  }
  lastTapAt = now; lastSide = side;
  clearTimeout(tapTimer);
  tapTimer = setTimeout(toggle, 300);
});

// ---- volume ----
const saved = parseFloat(localStorage.getItem('vol'));
if (!isNaN(saved)) player.volume = saved;
$('vol').value = player.volume;
$('vol').oninput = (e) => { player.volume = +e.target.value; player.muted = false; saveVol(); };
$('mutebtn').onclick = () => { player.muted = !player.muted; saveVol(); };
function saveVol() { localStorage.setItem('vol', player.volume); syncVol(); }
function syncVol() { flag('muted', player.muted || player.volume === 0); $('vol').value = player.muted ? 0 : player.volume; }
syncVol();

// ---- seek bar ----
let dragging = false, lastSeek = 0, pending = null, dragFrac = 0;
const fracAt = (e) => { const r = seek.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
function hover(e) {
  const f = fracAt(e);
  $('tip').textContent = fmt(f * player.duration);
  $('tip').style.left = f * 100 + '%';
}
function applySeek(f, force) {
  const now = performance.now();
  if (force || now - lastSeek > 90) { lastSeek = now; clearTimeout(pending); player.seek(f * player.duration); }
  else { clearTimeout(pending); pending = setTimeout(() => applySeek(f, true), 90); }
}
seek.addEventListener('pointerdown', (e) => {
  dragging = true; seek.setPointerCapture(e.pointerId); seek.classList.add('drag');
  dragFrac = fracAt(e); hover(e); if (!player.expensiveSeek) applySeek(dragFrac, true); paint();
});
// On a transcoded stream every seek can restart the server's encoder, so only seek when the drag is released.
seek.addEventListener('pointermove', (e) => { hover(e); if (dragging) { dragFrac = fracAt(e); if (!player.expensiveSeek) applySeek(dragFrac); paint(); } });
seek.addEventListener('pointerup', (e) => { if (!dragging) return; dragging = false; seek.classList.remove('drag'); applySeek(fracAt(e), true); });

// ---- progress paint: a few times a second, not every frame (cheap on weak hardware) ----
let paintTimer, lastText = '';
function paint() {
  clearTimeout(paintTimer);
  paintTimer = setTimeout(paint, player.playing || dragging ? 250 : 750);
  if (performance.now() - lastSave > 2000) { lastSave = performance.now(); savePlayback(); }
  if (!player.duration || document.hidden) return;
  const d = player.duration;
  const t = dragging ? dragFrac * d : player.time;
  $('played').style.transform = `scaleX(${t / d})`;
  $('thumb').style.left = (t / d) * 100 + '%';
  $('buf').style.transform = `scaleX(${player.bufferedEnd / d})`;
  const text = `${fmt(t)} / ${fmt(d)}`;
  if (text !== lastText) $('time').textContent = lastText = text;
}
paint();
for (const ev of ['ready', 'seeking', 'play', 'pause']) player.addEventListener(ev, paint);

// ---- idle cursor / controls ----
let idleTimer;
const wake = () => { flag('idle', false); clearTimeout(idleTimer); idleTimer = setTimeout(() => player.playing && flag('idle', true), 2500); };
root.addEventListener('pointermove', wake);
root.addEventListener('pointerdown', wake);
root.addEventListener('pointerleave', () => flag('idle', false));

// ---- keyboard ----
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (e.metaKey || e.ctrlKey || e.altKey || !player.duration) return;
  const jump = (s) => player.seek(player.time + s);
  const k = e.key;
  let handled = true;
  if (k === ' ' || k === 'k') toggle();
  else if (k === 'ArrowLeft') jump(-5);
  else if (k === 'ArrowRight') jump(5);
  else if (k === 'j') jump(-10);
  else if (k === 'l') jump(10);
  else if (k === 'ArrowUp') { player.volume += 0.05; player.muted = false; saveVol(); }
  else if (k === 'ArrowDown') { player.volume -= 0.05; saveVol(); }
  else if (k === 'm') { player.muted = !player.muted; saveVol(); }
  else if (k === 'f') fullscreen();
  else if (k === 'i') stats.toggle();
  else if (k === 'Home') player.seek(0);
  else if (k === 'End') player.seek(player.duration);
  else if (/^[0-9]$/.test(k)) player.seek((+k / 10) * player.duration);
  else handled = false;
  if (handled) { e.preventDefault(); wake(); flag('show', true); clearTimeout(showT); showT = setTimeout(() => flag('show', false), 1500); }
});
let showT;

// ---- start: ?src= wins, otherwise resume the last video (cookie) ----
const srcParam = new URLSearchParams(location.search).get('src');
const saved0 = playJar.get();
if (srcParam) load(srcParam, srcParam === saved0?.url ? { info: saved0.info, resumeAt: saved0.t } : {});
else if (saved0?.url) load(saved0.url, { info: saved0.info, resumeAt: saved0.t });
