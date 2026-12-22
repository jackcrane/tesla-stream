// Video player engine: MP4 over Range requests -> WebCodecs -> <canvas> + WebAudio. No <video> element.
import { RangeSource } from './source.js';
import { readMoov, parseMoov } from './mp4.js';

const MAX_VIDEO_QUEUE = 8;
const MAX_AUDIO_AHEAD = 2.5; // seconds of decoded audio kept ahead
const PREFETCH_SECONDS = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Player extends EventTarget {
  constructor(canvas) {
    super();
    this.canvas = canvas;
    this.g = canvas.getContext('2d', { alpha: false });
    this.g.imageSmoothingQuality = 'high';
    this.duration = 0;
    this.ended = false;
    this.wantPlay = false;
    this.waiting = false; // wants to play but clock is not running
    this._running = false;
    this._anchorMedia = 0;
    this._anchorCtx = 0;
    this._vq = []; // decoded VideoFrames, presentation order
    this._vgen = 0;
    this._agen = 0;
    this._aq = [];
    this._aqDur = 0;
    this._nodes = new Set();
    this._aNext = 0;
    this._vDone = true;
    this._aDone = true;
    this._volume = 1;
    this._muted = false;

    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(canvas);
    this._resize();
    const loop = () => {
      this._raf = requestAnimationFrame(loop);
      this._tick();
    };
    this._raf = requestAnimationFrame(loop);
  }

  // ---------- public API ----------
  async load(url) {
    this._reset();
    this.src = new RangeSource(url);
    await this.src.init();
    const moov = parseMoov(await readMoov(this.src));
    this.v = moov.video;
    this.a = moov.audio;
    this.duration = moov.duration;
    this.width = this.v?.width || 0;
    this.height = this.v?.height || 0;

    if (this.v) {
      const s = await VideoDecoder.isConfigSupported(this._vcfg());
      if (!s.supported) throw new Error(`This browser cannot decode video codec ${this.v.codec}.`);
    }
    if (this.a) {
      const s = await AudioDecoder.isConfigSupported(this._acfg());
      if (!s.supported) throw new Error(`This browser cannot decode audio codec ${this.a.codec}.`);
      try { this.ctx = new AudioContext({ sampleRate: this.a.sampleRate }); } catch { this.ctx = new AudioContext(); }
    } else this.ctx = new AudioContext();
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this._applyVolume();

    this._anchorMedia = 0;
    this._restartVideo(0);
    this.dispatchEvent(new Event('ready'));
  }

  get time() {
    if (!this._running) return this._anchorMedia;
    const t = this._anchorMedia + Math.max(0, this.ctx.currentTime - this._anchorCtx);
    return Math.min(t, this.duration);
  }
  get playing() { return this.wantPlay && !this.ended; }

  /** Seconds of media (from the playhead) whose bytes are cached. */
  get bufferedEnd() {
    if (!this.src) return 0;
    let end = Infinity;
    for (const t of [this.v, this.a]) {
      if (!t) continue;
      const raw = this.time * 1e6 + t.editUs;
      const i = bsearch(t.dtsUs, raw);
      const cEnd = this.src.contiguousEnd(t.offset[i]);
      const j = bsearch(t.offset, 0, (k) => t.offset[k] + t.size[k] <= cEnd);
      end = Math.min(end, (t.dtsUs[j] + t.durUs[j] - t.editUs) / 1e6);
    }
    return Math.max(this.time, Math.min(end, this.duration));
  }

  async play() {
    if (!this.ctx) return;
    await this.ctx.resume();
    if (this.ended) this.seek(0);
    this.wantPlay = true;
    this.ended = false;
    this.waiting = true;
    this._restartAudio(this._anchorMedia);
    this.dispatchEvent(new Event('play'));
  }

  pause() {
    if (!this.wantPlay) return;
    this._stopClock();
    this.wantPlay = false;
    this.waiting = false;
    this._stopAudio();
    this.dispatchEvent(new Event('pause'));
  }

  toggle() { return this.wantPlay ? this.pause() : this.play(); }

  seek(t) {
    if (!this.ctx) return;
    t = Math.max(0, Math.min(t, this.duration));
    this._stopClock();
    this._anchorMedia = t;
    this.ended = false;
    this._restartVideo(t);
    if (this.wantPlay) { this.waiting = true; this._restartAudio(t); }
    this.dispatchEvent(new Event('seeking'));
  }

  get volume() { return this._volume; }
  set volume(v) { this._volume = Math.max(0, Math.min(1, v)); this._applyVolume(); }
  get muted() { return this._muted; }
  set muted(m) { this._muted = !!m; this._applyVolume(); }
  _applyVolume() { if (this.gain) this.gain.gain.value = this._muted ? 0 : this._volume; }

  destroy() {
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    this._reset();
  }

  // ---------- internals ----------
  _reset() {
    this._vgen++; this._agen++;
    this._stopClock();
    this._stopAudio();
    this._closeVideo();
    this._clearFrames();
    this.wantPlay = false; this.waiting = false; this.ended = false;
    this._anchorMedia = 0;
    if (this.ctx) this.ctx.close().catch(() => {});
    this.ctx = null; this.src = null; this.v = null; this.a = null;
    this.duration = 0;
  }

  _fail(e) {
    console.error(e);
    this.dispatchEvent(new CustomEvent('error', { detail: e }));
  }

  _resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this._draw(this._vq[0]);
    }
  }

  _vcfg() {
    return { codec: this.v.codec, description: this.v.description, optimizeForLatency: true };
  }
  _acfg() {
    const { codec, description, sampleRate, numberOfChannels } = this.a;
    return { codec, description, sampleRate, numberOfChannels };
  }

  // --- clock ---
  _startClock() {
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

  // --- video ---
  _closeVideo() {
    try { this._vdec?.close(); } catch {}
    this._vdec = null;
  }
  _clearFrames() {
    for (const f of this._vq) f.close();
    this._vq = [];
  }
  _vpts(f) { return (f.timestamp - this.v.editUs) / 1e6; }

  _restartVideo(t) {
    if (!this.v) return;
    const gen = ++this._vgen;
    this._closeVideo();
    this._clearFrames();
    this._vDone = false;
    const dec = new VideoDecoder({
      output: (f) => this._onFrame(f, gen),
      error: (e) => gen === this._vgen && this._fail(e),
    });
    dec.configure(this._vcfg());
    this._vdec = dec;

    // Start at the keyframe at/before the frame shown at time t.
    const v = this.v;
    const raw = t * 1e6 + v.editUs;
    const k = v.order ? bsearch(null, 0, (i) => v.ptsUs[v.order[i]] <= raw, v.count) : bsearch(v.ptsUs, raw);
    let idx = v.order ? v.order[k] : k;
    while (idx > 0 && !v.sync[idx]) idx--;
    this._vNext = idx;
    this._videoPump(gen, dec);
  }

  _onFrame(frame, gen) {
    if (gen !== this._vgen) return frame.close();
    const q = this._vq;
    const now = this.time;
    // Drop a queued frame that is already late if this one is also due: only the newest due frame matters.
    if (q.length && this._vpts(q[q.length - 1]) <= now && this._vpts(frame) <= now) q.pop().close();
    q.push(frame);
  }

  async _videoPump(gen, dec) {
    const v = this.v;
    try {
      while (gen === this._vgen && this._vNext < v.count) {
        if (this._vq.length >= MAX_VIDEO_QUEUE || dec.decodeQueueSize > 6) { await sleep(8); continue; }
        const i = this._vNext++;
        const data = await this.src.read(v.offset[i], v.size[i]);
        if (gen !== this._vgen) return;
        dec.decode(new EncodedVideoChunk({ type: v.sync[i] ? 'key' : 'delta', timestamp: v.ptsUs[i], duration: v.durUs[i], data }));
      }
      if (gen !== this._vgen) return;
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
    try { this._adec?.close(); } catch {}
    this._adec = null;
    this._aDone = true;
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
    dec.configure(this._acfg());
    this._adec = dec;
    const raw = t * 1e6 + this.a.editUs;
    this._aIdx = Math.max(0, bsearch(this.a.dtsUs, raw) - 2); // pre-roll for decoder priming
    this._audioPump(gen, dec);
  }

  _onAudio(data, gen) {
    if (gen !== this._agen) return data.close();
    const frames = data.numberOfFrames;
    const buf = this.ctx.createBuffer(data.numberOfChannels, frames, data.sampleRate);
    const tmp = new Float32Array(frames);
    for (let c = 0; c < data.numberOfChannels; c++) {
      data.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
      buf.copyToChannel(tmp, c);
    }
    const item = { buf, ts: (data.timestamp - this.a.editUs) / 1e6, dur: frames / data.sampleRate };
    data.close();
    this._aq.push(item);
    this._aqDur += item.dur;
  }

  async _audioPump(gen, dec) {
    const a = this.a;
    try {
      while (gen === this._agen && this._aIdx < a.count) {
        const ahead = this._aqDur + (this._running ? Math.max(0, this._aNext - this.ctx.currentTime) : 0);
        if (ahead > MAX_AUDIO_AHEAD || dec.decodeQueueSize > 12) { await sleep(15); continue; }
        const i = this._aIdx++;
        const data = await this.src.read(a.offset[i], a.size[i]);
        if (gen !== this._agen) return;
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: a.dtsUs[i], duration: a.durUs[i], data }));
      }
      if (gen !== this._agen) return;
      await dec.flush();
      if (gen === this._agen) this._aDone = true;
    } catch (e) {
      if (gen === this._agen && e.name !== 'AbortError') this._fail(e);
    }
  }

  _scheduleAudio() {
    if (!this._running) return;
    const ctx = this.ctx;
    while (this._aq.length) {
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
  }

  // --- per-frame update ---
  _tick() {
    if (!this.src) return;
    const now = this.time;
    const q = this._vq;

    // video: drop frames that are superseded, show the newest due frame
    while (q.length >= 2 && this._vpts(q[1]) <= now) q.shift().close();
    const f = q[0];
    if (f && f !== this._shown && (this._vpts(f) <= now + 0.004 || !this._running)) {
      this._draw(f);
      this._shown = f;
    }

    if (this._running) {
      this._scheduleAudio();
      if (now >= this.duration - 0.02) return this._finish();
      // stall detection
      const videoStarved = this.v && !this._vDone && (q.length === 0 || (q.length === 1 && now - this._vpts(q[0]) > 0.3));
      const audioStarved = this.a && !this._aDone && this._aNext && this._aNext < this.ctx.currentTime - 0.05;
      if (videoStarved || audioStarved) {
        this._stopClock();
        this.waiting = true;
        this._restartAudio(this._anchorMedia);
        this.dispatchEvent(new Event('waiting'));
      }
    } else if (this.wantPlay && this.waiting) {
      const videoReady = !this.v || q.length >= Math.min(4, MAX_VIDEO_QUEUE) || (this._vDone && q.length > 0) || (this._vDone && this.duration - now < 0.1);
      const audioReady = !this.a || this._aqDur >= 0.2 || this._aDone;
      if (videoReady && audioReady) this._startClock();
    }

    // read-ahead
    if (this.v) {
      const v = this.v;
      const i = bsearch(v.dtsUs, now * 1e6 + v.editUs);
      const j = bsearch(v.dtsUs, (now + PREFETCH_SECONDS) * 1e6 + v.editUs);
      this.src.prefetch(v.offset[i], v.offset[j] + v.size[j]);
    } else if (this.a) {
      const a = this.a;
      const i = bsearch(a.dtsUs, now * 1e6 + a.editUs);
      const j = bsearch(a.dtsUs, (now + PREFETCH_SECONDS) * 1e6 + a.editUs);
      this.src.prefetch(a.offset[i], a.offset[j] + a.size[j]);
    }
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
    g.fillStyle = '#000';
    g.fillRect(0, 0, cw, ch);
    if (!frame) return;
    const fw = frame.displayWidth, fh = frame.displayHeight;
    const s = Math.min(cw / fw, ch / fh);
    const w = fw * s, h = fh * s;
    g.drawImage(frame, (cw - w) / 2, (ch - h) / 2, w, h);
  }
}

/** Largest index i with arr[i] <= value (0 if none). `test(i)` (monotonic true->false) and length `n` can override. */
function bsearch(arr, value, test, n) {
  test = test || ((i) => arr[i] <= value);
  let lo = 0, hi = (n || arr.length) - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (test(mid)) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
