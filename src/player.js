// Video player engine: Media (file or HLS) -> WebCodecs -> <canvas> + WebAudio. No <video> element.
// Tuned for weak hardware: hardware decode preferred, a tiny decoded-frame queue, event-driven
// back-pressure (no polling), batched audio buffers, canvas capped at source resolution, and the
// render loop only runs at display rate while something is actually playing.
import { FileMedia } from './media-file.js';
import { HlsMedia } from './media-hls.js';

const DEFAULTS = {
  maxFrames: 5, // decoded frames held ahead of the clock (each is a GPU/RAM surface)
  reorder: 3, // extra chunks allowed inside the decoder (B-frame reordering needs a few inputs before it can output)
  audioAhead: 2.5, // seconds of decoded audio kept ahead
  audioBatch: 0.25, // seconds per AudioBuffer (fewer nodes = less GC / scheduling work)
  idleMs: 100, // loop period when nothing is playing
};

// Tiny running-stat accumulator (count / sum / max) used by the stats panel; costs a few adds per frame.
const acc = () => ({ n: 0, sum: 0, max: 0 });
const add = (a, v) => { a.n++; a.sum += v; if (v > a.max) a.max = v; };
const avg = (a) => (a.n ? a.sum / a.n : 0);
const r1 = (v) => Math.round(v * 10) / 10;

export class Player extends EventTarget {
  constructor(canvas, opts = {}) {
    super();
    this.o = { ...DEFAULTS, ...opts };
    this.canvas = canvas;
    this.g = canvas.getContext('2d', { alpha: false });
    this.g.imageSmoothingQuality = 'low';
    this.duration = 0;
    this.width = 0;
    this.height = 0;
    this.ended = false;
    this.wantPlay = false;
    this.waiting = false; // wants to play but clock is not running
    this._running = false;
    this._anchorMedia = 0;
    this._anchorCtx = 0;
    this._vq = []; // decoded VideoFrames, presentation order
    this._vgen = 0;
    this._agen = 0;
    this._loadId = 0;
    this._aq = [];
    this._aqDur = 0;
    this._acc = null;
    this._nodes = new Set();
    this._aNext = 0;
    this._vDone = true;
    this._aDone = true;
    this._volume = 1;
    this._muted = false;
    this._lastPrefetch = 0;

    // --- stats (always-on counters are cheap; the panel only reads them) ---
    this.m = { decoded: 0, drawn: 0, dropped: 0, stalls: 0, stallMs: 0, stallSince: 0, lastStall: '', startMs: 0, seekMs: 0, longTasks: 0, longTaskMs: 0, errors: [] };
    this._w = this._newWindow();
    this._ring = []; // one sample per second, last 2 minutes
    this._decT = new Map(); // chunk timestamp -> decode() call time, for decode latency
    this._lastLoop = 0;
    try {
      new PerformanceObserver((l) => { for (const e of l.getEntries()) { this.m.longTasks++; this.m.longTaskMs += e.duration; this._w.longTasks++; } }).observe({ type: 'longtask' });
    } catch { /* not supported */ }

    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(canvas);
    this._resize();
    this._loop = () => {
      const t0 = performance.now();
      if (this._lastLoop && this._running) add(this._w.gap, t0 - this._lastLoop);
      this._lastLoop = t0;
      this._tick();
      add(this._w.tick, performance.now() - t0);
      this._w.ticks++;
      this._schedule();
    };
    this._schedule();
  }

  // ---------- public API ----------
  /** `startAt`: begin decoding here (resume) instead of fetching the start of the stream first. */
  async load(url, startAt = 0) {
    this._reset();
    const id = ++this._loadId;
    const media = /\.m3u8(\?|$)/i.test(url) ? await HlsMedia.open(url) : await FileMedia.open(url);
    if (id !== this._loadId) return media.close(); // superseded by a newer load()
    this.media = media;
    this.v = media.video;
    this.a = media.audio;
    this.duration = media.duration;
    this.width = this.v?.width || 0;
    this.height = this.v?.height || 0;

    if (this.v) {
      const base = { codec: this.v.codec, description: this.v.description, optimizeForLatency: true };
      let cfg = { ...base, hardwareAcceleration: 'prefer-hardware' };
      if (!(await VideoDecoder.isConfigSupported(cfg)).supported) {
        cfg = base;
        if (!(await VideoDecoder.isConfigSupported(cfg)).supported) throw new Error(`This browser cannot decode video codec ${this.v.codec}.`);
      }
      this._vconf = cfg;
    }
    if (this.a) {
      const { codec, description, sampleRate, numberOfChannels } = this.a;
      this._aconf = { codec, description, sampleRate, numberOfChannels };
      if (!(await AudioDecoder.isConfigSupported(this._aconf)).supported) throw new Error(`This browser cannot decode audio codec ${codec}.`);
    }
    if (id !== this._loadId) return media.close();
    try { this.ctx = new AudioContext({ sampleRate: this.a?.sampleRate, latencyHint: 'playback' }); } catch { this.ctx = new AudioContext(); }
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this._applyVolume();

    this._anchorMedia = Math.max(0, Math.min(startAt, this.duration));
    this._resize();
    this._restartVideo(this._anchorMedia);
    this.dispatchEvent(new Event('ready'));
  }

  get time() {
    if (!this._running) return this._anchorMedia;
    const t = this._anchorMedia + Math.max(0, this.ctx.currentTime - this._anchorCtx);
    return Math.min(t, this.duration);
  }
  get playing() { return this.wantPlay && !this.ended; }
  get expensiveSeek() { return !!this.media?.expensiveSeek; }

  /** Seconds of media (from the playhead) that are already downloaded. */
  get bufferedEnd() {
    if (!this.media) return 0;
    return Math.max(this.time, Math.min(this.media.bufferedEnd(this.time), this.duration));
  }

  async play() {
    if (!this.ctx) return;
    await this.ctx.resume();
    if (this.ended || this._anchorMedia >= this.duration - 0.05) this.seek(0);
    this.wantPlay = true;
    this.ended = false;
    this.waiting = true;
    this.m.playT0 = performance.now();
    this._restartAudio(this._anchorMedia);
    this._schedule();
    this.dispatchEvent(new Event('play'));
  }

  pause() {
    if (!this.wantPlay) return;
    this._stopClock();
    this.wantPlay = false;
    this.waiting = false;
    this._stopAudio();
    this._schedule();
    this.dispatchEvent(new Event('pause'));
  }

  toggle() { return this.wantPlay ? this.pause() : this.play(); }

  seek(t) {
    if (!this.ctx) return;
    t = Math.max(0, Math.min(t, this.duration));
    this._stopClock();
    this._anchorMedia = t;
    this.ended = false;
    this.m.seekT0 = performance.now();
    this._restartVideo(t);
    if (this.wantPlay) { this.waiting = true; this._restartAudio(t); }
    this._schedule();
    this.dispatchEvent(new Event('seeking'));
  }

  get volume() { return this._volume; }
  set volume(v) { this._volume = Math.max(0, Math.min(1, v)); this._applyVolume(); }
  get muted() { return this._muted; }
  set muted(m) { this._muted = !!m; this._applyVolume(); }
  _applyVolume() { if (this.gain) this.gain.gain.value = this._muted ? 0 : this._volume; }

  /** Release server-side resources (e.g. Jellyfin's ffmpeg job) without tearing the page down. */
  release() { this.media?.close(); }

  destroy() {
    cancelAnimationFrame(this._raf);
    clearTimeout(this._timer);
    this._ro.disconnect();
    this._reset();
  }

  // ---------- internals ----------
  _schedule() {
    cancelAnimationFrame(this._raf);
    clearTimeout(this._timer);
    if (this._running || this.wantPlay) {
      // vsync-aligned while frames are flowing; the timer only fires if rAF is starved (background tab, overloaded device)
      this._raf = requestAnimationFrame(this._loop);
      this._timer = setTimeout(this._loop, 100);
    } else this._timer = setTimeout(this._loop, this.o.idleMs);
  }

  _reset() {
    this._loadId++;
    this._vgen++; this._agen++;
    this._stopClock();
    this._stopAudio();
    this._closeVideo();
    this._clearFrames();
    this.wantPlay = false; this.waiting = false; this.ended = false;
    this._anchorMedia = 0;
    this.media?.close();
    if (this.ctx) this.ctx.close().catch(() => {});
    this.ctx = null; this.media = null; this.v = null; this.a = null;
    this.duration = 0;
  }

  _fail(e) {
    console.error(e);
    this.m.errors.push({ at: Math.round(this.time), msg: String(e?.message || e).slice(0, 160) });
    if (this.m.errors.length > 10) this.m.errors.shift();
    this.dispatchEvent(new CustomEvent('error', { detail: e }));
  }

  _resize() {
    // Never allocate a backing store larger than the video itself; the compositor scales the rest.
    const dpr = window.devicePixelRatio || 1;
    let w = this.canvas.clientWidth * dpr, h = this.canvas.clientHeight * dpr;
    if (this.width && this.height) {
      const s = Math.min(1, this.width / w, this.height / h);
      w *= s; h *= s;
    }
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this._shown = null;
      this._draw(this._vq[0]);
    }
  }

  // --- clock ---
  _startClock() {
    const t = performance.now();
    if (this.m.stallSince) { this.m.stallMs += t - this.m.stallSince; this.m.stallSince = 0; }
    else if (this.m.playT0) this.m.startMs = t - this.m.playT0;
    this.m.playT0 = 0;
    this._anchorCtx = this.ctx.currentTime + 0.08;
    this._running = true;
    this.waiting = false;
    this._aNext = 0;
    this._scheduleAudio();
    this.dispatchEvent(new Event('playing'));
  }
  _stopClock() {
    if (this._running) {
      this._anchorMedia = this.time;
      this._running = false;
    }
  }

  // Back-pressure without polling: pumps park here and are woken when room appears (with a safety timeout).
  _park(slot) {
    return new Promise((res) => {
      const t = setTimeout(res, 250);
      this[slot] = () => { clearTimeout(t); res(); };
    });
  }

  // --- video ---
  _closeVideo() {
    try { this._vdec?.close(); } catch {}
    this._vdec = null;
    this._vWake?.();
  }
  _clearFrames() {
    for (const f of this._vq) f.close();
    this._vq = [];
    this._shown = null;
  }
  _vpts(f) { return (f.timestamp - this.v.editUs) / 1e6; }

  _restartVideo(t) {
    if (!this.v) return;
    const gen = ++this._vgen;
    this._closeVideo();
    this._clearFrames();
    this._vDone = false;
    this._vIn = 0; this._vOut = 0; // chunks submitted / frames returned since this decoder started
    this._decT.clear();
    const dec = new VideoDecoder({
      output: (f) => this._onFrame(f, gen),
      error: (e) => gen === this._vgen && this._fail(e),
    });
    dec.addEventListener('dequeue', () => this._vWake?.());
    dec.configure(this._vconf);
    this._vdec = dec;
    this._videoPump(gen, dec, t);
  }

  _onFrame(frame, gen) {
    if (gen !== this._vgen) return frame.close();
    const q = this._vq;
    const now = this.time;
    this.m.decoded++; this._w.decoded++; this._vOut++;
    const t0 = this._decT.get(frame.timestamp);
    if (t0 !== undefined) { add(this._w.dec, performance.now() - t0); this._decT.delete(frame.timestamp); }
    // Only the newest already-due frame matters; drop the older one straight away.
    if (q.length && this._vpts(q[q.length - 1]) <= now && this._vpts(frame) <= now) {
      const old = q.pop();
      if (old !== this._shown && this._running) { this.m.dropped++; this._w.dropped++; }
      old.close();
    }
    q.push(frame);
  }

  async _videoPump(gen, dec, t) {
    try {
      const cur = await this.media.cursor('video', t);
      let needKey = true;
      for (;;) {
        while (gen === this._vgen && (this._vq.length >= this.o.maxFrames || this._vq.length + (this._vIn - this._vOut) >= this.o.maxFrames + this.o.reorder || dec.decodeQueueSize > 4)) await this._park('_vWake');
        if (gen !== this._vgen) return;
        const s = await cur.next();
        if (gen !== this._vgen) return;
        if (!s) break;
        if (needKey && !s.key) continue; // decoder must start on a keyframe
        needKey = false;
        if (this._decT.size > 64) this._decT.delete(this._decT.keys().next().value);
        this._decT.set(s.ts, performance.now());
        this._vIn++;
        dec.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: s.ts, duration: s.dur, data: s.data }));
      }
      await dec.flush();
      if (gen === this._vgen) this._vDone = true;
    } catch (e) {
      if (gen === this._vgen && e.name !== 'AbortError') this._fail(e);
    }
  }

  // --- audio ---
  _stopAudio() {
    this._agen++;
    for (const n of this._nodes) { n.onended = null; try { n.stop(); } catch {} n.disconnect(); }
    this._nodes.clear();
    this._aq = []; this._aqDur = 0; this._aNext = 0;
    if (this._acc) this._acc.frames = 0;
    try { this._adec?.close(); } catch {}
    this._adec = null;
    this._aDone = true;
    this._aWake?.();
  }

  _restartAudio(t) {
    this._stopAudio();
    if (!this.a) return;
    const gen = this._agen;
    this._aDone = false;
    const dec = new AudioDecoder({
      output: (d) => this._onAudio(d, gen),
      error: (e) => gen === this._agen && this._fail(e),
    });
    dec.addEventListener('dequeue', () => this._aWake?.());
    dec.configure(this._aconf);
    this._adec = dec;
    this._audioPump(gen, dec, t);
  }

  // Small AAC packets (~21 ms) are merged into ~250 ms AudioBuffers before scheduling.
  _onAudio(data, gen) {
    if (gen !== this._agen) return data.close();
    const n = data.numberOfFrames, ch = data.numberOfChannels, rate = data.sampleRate;
    const ts = (data.timestamp - this.a.editUs) / 1e6;
    let a = this._acc;
    if (!a || a.ch !== ch || a.rate !== rate) {
      const cap = Math.ceil(rate * this.o.audioBatch) + 8192;
      a = this._acc = { ch, rate, frames: 0, ts, planes: Array.from({ length: ch }, () => new Float32Array(cap)) };
    }
    if (a.frames && (Math.abs(ts - (a.ts + a.frames / rate)) > 0.005 || a.frames + n > a.planes[0].length)) this._emitAudio();
    if (a.frames === 0) a.ts = ts;
    for (let c = 0; c < ch; c++) data.copyTo(a.planes[c].subarray(a.frames, a.frames + n), { planeIndex: c, format: 'f32-planar' });
    a.frames += n;
    data.close();
    if (a.frames >= rate * this.o.audioBatch) this._emitAudio();
  }

  _emitAudio() {
    const a = this._acc;
    if (!a || !a.frames || !this.ctx) return;
    const buf = this.ctx.createBuffer(a.ch, a.frames, a.rate);
    for (let c = 0; c < a.ch; c++) buf.copyToChannel(a.planes[c].subarray(0, a.frames), c);
    const dur = a.frames / a.rate;
    this._aq.push({ buf, ts: a.ts, dur });
    this._aqDur += dur;
    a.frames = 0;
  }

  async _audioPump(gen, dec, t) {
    try {
      const cur = await this.media.cursor('audio', t);
      for (;;) {
        for (;;) {
          const ahead = this._aqDur + (this._running ? Math.max(0, this._aNext - this.ctx.currentTime) : 0);
          if (gen !== this._agen || (ahead <= this.o.audioAhead && dec.decodeQueueSize <= 12)) break;
          await this._park('_aWake');
        }
        if (gen !== this._agen) return;
        const s = await cur.next();
        if (gen !== this._agen) return;
        if (!s) break;
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: s.ts, duration: s.dur, data: s.data }));
      }
      await dec.flush();
      if (gen !== this._agen) return;
      this._emitAudio();
      this._aDone = true;
    } catch (e) {
      if (gen === this._agen && e.name !== 'AbortError') this._fail(e);
    }
  }

  _scheduleAudio() {
    if (!this._running) return;
    const ctx = this.ctx;
    let took = false;
    while (this._aq.length) {
      took = true;
      const it = this._aq.shift();
      this._aqDur -= it.dur;
      const startAt = Math.max(it.ts, this._anchorMedia);
      let offset = startAt - it.ts;
      let when = this._anchorCtx + (startAt - this._anchorMedia);
      if (offset === 0 && this._aNext && Math.abs(when - this._aNext) < 0.003) when = this._aNext; // gapless
      if (when < ctx.currentTime) { offset += ctx.currentTime - when; when = ctx.currentTime; }
      if (offset >= it.dur - 1e-4) continue;
      const node = ctx.createBufferSource();
      node.buffer = it.buf;
      node.connect(this.gain);
      node.onended = () => { this._nodes.delete(node); node.disconnect(); };
      node.start(when, offset);
      this._nodes.add(node);
      this._aNext = when + (it.dur - offset);
    }
    if (took) this._aWake?.();
  }

  // --- per-tick update ---
  _tick() {
    if (!this.media) return;
    const now = this.time;
    const q = this._vq;

    // video: drop superseded frames, show the newest due frame (draws only when the frame changes)
    let popped = false;
    while (q.length >= 2 && this._vpts(q[1]) <= now) {
      const old = q.shift();
      if (old !== this._shown && this._running) { this.m.dropped++; this._w.dropped++; } // skipped without ever being shown
      old.close(); popped = true;
    }
    if (popped) this._vWake?.();
    const f = q[0];
    if (f && f !== this._shown && (this._vpts(f) <= now + 0.004 || !this._running)) {
      if (!document.hidden) {
        const d0 = performance.now();
        this._draw(f);
        const d1 = performance.now();
        add(this._w.draw, d1 - d0);
        if (this._running) add(this._w.late, (now - this._vpts(f)) * 1000);
        this.m.drawn++; this._w.drawn++;
        if (this.m.seekT0) { this.m.seekMs = d1 - this.m.seekT0; this.m.seekT0 = 0; }
      }
      this._shown = f;
    }

    if (this._running) {
      this._scheduleAudio();
      if (now >= this.duration - 0.02) return this._finish();
      const videoStarved = this.v && !this._vDone && (q.length === 0 || (q.length === 1 && now - this._vpts(q[0]) > 0.3));
      const audioStarved = this.a && !this._aDone && this._aNext && this._aNext < this.ctx.currentTime - 0.05;
      if (videoStarved || audioStarved) {
        this.m.stalls++; this.m.stallSince = performance.now(); this.m.lastStall = videoStarved ? 'video' : 'audio';
        this._stopClock();
        this.waiting = true;
        this._restartAudio(this._anchorMedia);
        this.dispatchEvent(new Event('waiting'));
      }
    } else if (this.wantPlay && this.waiting) {
      const videoReady = !this.v || q.length >= Math.min(3, this.o.maxFrames) || (this._vDone && q.length > 0) || (this._vDone && this.duration - now < 0.1);
      const audioReady = !this.a || this._aqDur >= 0.2 || this._aDone;
      if (videoReady && audioReady) this._startClock();
    }

    const t = performance.now();
    if (t - this._lastPrefetch > 500) { this._lastPrefetch = t; this.media.prefetch(now); }
    if (t - this._w.t0 >= 1000) this._pushSample(t);
  }

  // ---------- stats ----------
  _newWindow() {
    return { t0: performance.now(), drawn: 0, decoded: 0, dropped: 0, ticks: 0, longTasks: 0, draw: acc(), tick: acc(), dec: acc(), late: acc(), gap: acc() };
  }

  _pushSample(t) {
    const w = this._w, secs = (t - w.t0) / 1000;
    this._ring.push({
      at: Math.round(this.time), playing: this._running, fps: r1(w.drawn / secs), decFps: r1(w.decoded / secs), dropped: w.dropped,
      tickAvg: r1(avg(w.tick)), tickMax: r1(w.tick.max), drawAvg: r1(avg(w.draw)), drawMax: r1(w.draw.max),
      decAvg: r1(avg(w.dec)), decMax: r1(w.dec.max), lateAvg: r1(avg(w.late)), lateMax: r1(w.late.max), gapMax: r1(w.gap.max),
      vq: this._vq.length, vdq: this._vdec?.decodeQueueSize ?? 0, aAhead: r1(this._aqDur + (this._running ? Math.max(0, this._aNext - this.ctx.currentTime) : 0)),
      longTasks: w.longTasks, ticks: w.ticks,
    });
    if (this._ring.length > 120) this._ring.shift();
    this._w = this._newWindow();
  }

  /** Snapshot for the stats panel / copyable report. */
  stats() {
    const m = this.m, last = this._ring[this._ring.length - 1] || null;
    const mem = performance.memory;
    return {
      state: {
        time: r1(this.time), duration: r1(this.duration), buffered: r1(this.bufferedEnd - this.time), playing: this._running, waiting: this.waiting, ended: this.ended,
        hidden: document.hidden, audioCtx: this.ctx?.state, baseLatencyMs: this.ctx ? r1(this.ctx.baseLatency * 1000) : 0, outputLatencyMs: this.ctx ? r1((this.ctx.outputLatency || 0) * 1000) : 0,
      },
      video: this.v ? { codec: this.v.codec, width: this.v.width, height: this.v.height, hwPreference: this._vconf?.hardwareAcceleration || 'no-preference' } : null,
      audio: this.a ? { codec: this.a.codec, sampleRate: this.a.sampleRate, channels: this.a.numberOfChannels } : null,
      canvas: { width: this.canvas.width, height: this.canvas.height, cssWidth: this.canvas.clientWidth, cssHeight: this.canvas.clientHeight, dpr: window.devicePixelRatio },
      queues: { frames: this._vq.length, maxFrames: this.o.maxFrames, inDecoder: Math.max(0, (this._vIn || 0) - (this._vOut || 0)), videoDecodeQueue: this._vdec?.decodeQueueSize ?? 0, audioDecodeQueue: this._adec?.decodeQueueSize ?? 0, audioBuffersSec: r1(this._aqDur), audioNodes: this._nodes.size },
      live: last,
      totals: {
        decoded: m.decoded, drawn: m.drawn, dropped: m.dropped, stalls: m.stalls, stallSec: r1(m.stallMs / 1000), lastStall: m.lastStall,
        playStartMs: Math.round(m.startMs), lastSeekMs: Math.round(m.seekMs), longTasks: m.longTasks, longTaskSec: r1(m.longTaskMs / 1000),
      },
      media: this.media?.stats?.() ?? null,
      heapMiB: mem ? r1(mem.usedJSHeapSize / 1048576) : null,
      errors: m.errors,
      history: this._ring.slice(-60),
    };
  }

  _finish() {
    this._stopClock();
    this._anchorMedia = this.duration;
    this.wantPlay = false;
    this.waiting = false;
    this.ended = true;
    this._stopAudio();
    this.dispatchEvent(new Event('ended'));
    this.dispatchEvent(new Event('pause'));
  }

  _draw(frame) {
    const g = this.g, cw = this.canvas.width, ch = this.canvas.height;
    if (!frame) { g.fillStyle = '#000'; g.fillRect(0, 0, cw, ch); return; }
    const fw = frame.displayWidth, fh = frame.displayHeight;
    const s = Math.min(cw / fw, ch / fh);
    const w = Math.round(fw * s), h = Math.round(fh * s);
    const x = (cw - w) >> 1, y = (ch - h) >> 1;
    if (w < cw || h < ch) { g.fillStyle = '#000'; g.fillRect(0, 0, cw, ch); } // letterbox bars only when needed
    g.drawImage(frame, x, y, w, h);
  }
}
