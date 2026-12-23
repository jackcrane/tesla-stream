// Media back end for HLS with fragmented-MP4 segments (what Jellyfin produces when it transcodes).
// Segments are fetched lazily and strictly in order, only a few are kept in memory, and requests
// that are no longer needed (after a seek) are aborted so a weak server isn't asked to do wasted work.
import { parsePlaylist } from './m3u8.js';
import { parseMoov, findMoov } from './mp4.js';
import { parseFragment } from './fmp4.js';
import { bsearch } from './util.js';

const MAX_CACHED = 4; // segments held in memory (≈ a few MB each)

// Jellyfin puts the auth key in the master URL's query; make sure derived URLs carry it too.
const authQuery = (base) => {
  const q = new URL(base).searchParams;
  return ['api_key', 'ApiKey'].map((k) => [k, q.get(k)]).find(([, v]) => v);
};
const withAuth = (u, base) => {
  const a = authQuery(base);
  if (!a) return u;
  const url = new URL(u);
  if (!url.searchParams.has('api_key') && !url.searchParams.has('ApiKey')) url.searchParams.set(a[0], a[1]);
  return url.href;
};

async function getBytes(url, signal) {
  let err;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url.split('?')[0].split('/').pop()}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      err = e;
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  throw err;
}

export class HlsMedia {
  static async open(url) {
    url = new URL(url, location.href).href;
    const text = async (u) => new TextDecoder().decode(await getBytes(u));
    let pl = parsePlaylist(await text(url), url, (u) => withAuth(new URL(u, url).href, url));
    let playlistUrl = url;
    if (pl.variants.length) {
      playlistUrl = pl.variants.sort((a, b) => a.bandwidth - b.bandwidth)[0].url; // one variant per Jellyfin request
      pl = parsePlaylist(await text(playlistUrl), playlistUrl, (u) => withAuth(new URL(u, playlistUrl).href, url));
    }
    if (!pl.map) throw new Error('This stream uses MPEG-TS segments; only fragmented MP4 (fMP4) HLS is supported.');
    if (!pl.endList) throw new Error('Live HLS streams are not supported.');
    if (!pl.segments.length) throw new Error('The playlist has no segments.');
    const moov = parseMoov(findMoov(await getBytes(pl.map)));
    return new HlsMedia(url, pl, moov);
  }

  constructor(url, pl, moov) {
    this.url = url;
    this.segs = pl.segments;
    this.starts = new Float64Array(this.segs.length + 1);
    this.segs.forEach((s, i) => (this.starts[i + 1] = this.starts[i] + s.dur));
    this.duration = this.starts[this.segs.length];
    this.video = moov.video;
    this.audio = moov.audio;
    this.expensiveSeek = true; // a seek can make the server restart its transcode
    this.tracks = [moov.video, moov.audio].filter(Boolean);
    this.offsetUs = null; // presentation shift, learned from the first segment we parse
    this.cache = new Map();
    this.inflight = new Map(); // index -> {promise, abort}
    this.closed = false;
    this.net = { bytes: 0, n: 0, fetchSum: 0, fetchMax: 0, fetchLast: 0, parseSum: 0, parseMax: 0 }; // for the stats panel
  }

  _segIndexAt(t) {
    return Math.min(this.segs.length - 1, bsearch(this.starts, t, null, this.segs.length));
  }

  _segment(i) {
    const hit = this.cache.get(i);
    if (hit) { this.cache.delete(i); this.cache.set(i, hit); return Promise.resolve(hit); }
    const flying = this.inflight.get(i);
    if (flying) return flying.promise;
    const abort = new AbortController();
    const promise = (async () => {
      const t0 = performance.now();
      const bytes = await getBytes(this.segs[i].url, abort.signal);
      const t1 = performance.now();
      const seg = { i, bytes, tracks: parseFragment(bytes, this.tracks) };
      const t2 = performance.now(), n = this.net;
      n.bytes += bytes.length; n.n++; n.fetchSum += t1 - t0; n.fetchLast = t1 - t0; n.fetchMax = Math.max(n.fetchMax, t1 - t0);
      n.parseSum += t2 - t1; n.parseMax = Math.max(n.parseMax, t2 - t1);
      if (this.offsetUs === null) this._learnOffset(seg);
      this.cache.set(i, seg);
      while (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value);
      return seg;
    })();
    this.inflight.set(i, { promise, abort });
    const done = () => this.inflight.delete(i);
    promise.then(done, done);
    return promise;
  }

  // Timestamps inside segments may be shifted relative to the playlist timeline. One shift for both
  // tracks (keeps A/V sync): earliest sample in this segment vs. its nominal start.
  _learnOffset(seg) {
    let min = Infinity;
    for (const t of seg.tracks.values()) min = Math.min(min, t.minPts);
    this.offsetUs = isFinite(min) ? min - Math.round(this.starts[seg.i] * 1e6) : 0;
    for (const t of this.tracks) t.editUs = this.offsetUs;
  }

  _abortOutside(from, to) {
    for (const [i, f] of this.inflight) if (i < from || i > to) f.abort.abort();
  }

  async cursor(kind, t) {
    const track = kind === 'video' ? this.video : this.audio;
    const first = this._segIndexAt(t);
    if (kind === 'video') this._abortOutside(first, first + 2);
    let seg = await this._segment(first);

    const tr = seg.tracks.get(track.trackId);
    const raw = t * 1e6 + this.offsetUs;
    let i = 0;
    if (tr && kind === 'video') {
      let best = -1;
      for (let k = 0; k < tr.n; k++) if (tr.pts[k] <= raw && (best < 0 || tr.pts[k] > tr.pts[best])) best = k;
      i = Math.max(0, best);
      while (i > 0 && !tr.key[i]) i--;
    } else if (tr) {
      i = Math.max(0, bsearch(tr.dts, raw) - 2);
    }

    const tid = track.trackId;
    let warmed = false;
    const self = this;
    return {
      async next() {
        for (;;) {
          const t = seg.tracks.get(tid);
          if (t && i < t.n) {
            if (!warmed && i >= t.n >> 1) { warmed = true; if (seg.i + 1 < self.segs.length) self._segment(seg.i + 1).catch(() => {}); }
            const k = i++;
            return { key: !!t.key[k], ts: t.pts[k], dur: t.dur[k], data: seg.bytes.subarray(t.off[k], t.off[k] + t.size[k]) };
          }
          if (seg.i + 1 >= self.segs.length) return null;
          seg = await self._segment(seg.i + 1);
          i = 0; warmed = false;
        }
      },
    };
  }

  bufferedEnd(t) {
    const i = this._segIndexAt(t);
    let j = i;
    while (this.cache.has(j)) j++;
    return j > i ? this.starts[j] : t;
  }

  /** Keep the next couple of segments coming, one request at a time and strictly in order. */
  prefetch(t) {
    if (this.inflight.size) return;
    const i = this._segIndexAt(t);
    for (let j = i; j <= Math.min(i + 2, this.segs.length - 1); j++) {
      if (!this.cache.has(j)) { this._segment(j).catch(() => {}); return; }
    }
  }

  stats() {
    const n = this.net, r = (v) => Math.round(v * 10) / 10;
    return {
      kind: 'hls', segments: this.segs.length, segmentSec: r(this.duration / this.segs.length), cached: this.cache.size, inflight: this.inflight.size,
      fetchedMiB: r(n.bytes / 1048576), avgMbps: n.n ? r((n.bytes * 8) / 1e6 / (this.duration / this.segs.length) / n.n) : 0,
      segFetchMs: { avg: n.n ? Math.round(n.fetchSum / n.n) : 0, max: Math.round(n.fetchMax), last: Math.round(n.fetchLast) },
      segParseMs: { avg: n.n ? r(n.parseSum / n.n) : 0, max: r(n.parseMax) }, ptsOffsetMs: r((this.offsetUs || 0) / 1000),
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const f of this.inflight.values()) f.abort.abort();
    this.cache.clear();
    this._stopServerEncoding();
  }

  // Jellyfin keeps ffmpeg running until told otherwise; free the server as soon as we're done.
  _stopServerEncoding() {
    try {
      const u = new URL(this.url);
      const at = u.pathname.toLowerCase().indexOf('/videos/');
      const dev = u.searchParams.get('DeviceId') || u.searchParams.get('deviceId');
      const key = u.searchParams.get('api_key') || u.searchParams.get('ApiKey');
      if (at < 0 || !dev || !key || !/\.m3u8$/i.test(u.pathname)) return;
      const q = new URLSearchParams({ deviceId: dev, api_key: key });
      const ps = u.searchParams.get('PlaySessionId');
      if (ps) q.set('playSessionId', ps);
      fetch(`${u.origin}${u.pathname.slice(0, at)}/Videos/ActiveEncodings?${q}`, { method: 'DELETE', keepalive: true }).catch(() => {});
    } catch { /* not Jellyfin */ }
  }
}
