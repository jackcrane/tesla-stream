import { Player } from './player.js';
import { openJellyfin } from './jellyfin.js';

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

// ---- loading ----
async function load(url) {
  history.replaceState(null, '', '?src=' + encodeURIComponent(url));
  $('url').value = url;
  flag('ready', false); flag('loading', true);
  msg.className = 'msg'; msg.textContent = '';
  try {
    if (!('VideoDecoder' in window)) throw new Error('This browser has no WebCodecs support.');
    await player.load(url);
    root.style.aspectRatio = player.width && player.height ? `${player.width} / ${player.height}` : '';
  } catch (e) { showError(e); }
}
$('load').addEventListener('submit', (e) => { e.preventDefault(); const u = $('url').value.trim(); if (u) load(u); });
$('jellyfin').onclick = () => openJellyfin((url) => load(url));
const initial = new URLSearchParams(location.search).get('src');
if (initial) load(initial);

// ---- transport ----
const toggle = () => player.toggle();
$('playbtn').onclick = toggle;
$('bigplay').onclick = toggle;
$('screen').onclick = toggle;
$('screen').ondblclick = () => fullscreen();
const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen());
$('fsbtn').onclick = fullscreen;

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
  dragFrac = fracAt(e); hover(e); applySeek(dragFrac, true);
});
seek.addEventListener('pointermove', (e) => { hover(e); if (dragging) { dragFrac = fracAt(e); applySeek(dragFrac); } });
seek.addEventListener('pointerup', (e) => { if (!dragging) return; dragging = false; seek.classList.remove('drag'); applySeek(fracAt(e), true); });

// ---- progress paint ----
function paint() {
  requestAnimationFrame(paint);
  if (!player.duration) return;
  const d = player.duration;
  const t = dragging ? dragFrac * d : player.time;
  $('played').style.width = (t / d) * 100 + '%';
  $('thumb').style.left = (t / d) * 100 + '%';
  $('buf').style.width = (player.bufferedEnd / d) * 100 + '%';
  $('time').textContent = `${fmt(t)} / ${fmt(d)}`;
}
requestAnimationFrame(paint);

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
  else if (k === 'Home') player.seek(0);
  else if (k === 'End') player.seek(player.duration);
  else if (/^[0-9]$/.test(k)) player.seek((+k / 10) * player.duration);
  else handled = false;
  if (handled) { e.preventDefault(); wake(); flag('show', true); clearTimeout(showT); showT = setTimeout(() => flag('show', false), 1500); }
});
let showT;
