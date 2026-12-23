// Media back end for a plain progressive MP4 served with Range support.
import { RangeSource } from './source.js';
import { readMoov, parseMoov } from './mp4.js';
import { bsearch } from './util.js';

const PREFETCH_SECONDS = 20;

export class FileMedia {
  static async open(url) {
    const src = new RangeSource(url);
    await src.init();
    return new FileMedia(src, parseMoov(await readMoov(src)));
  }

  constructor(src, m) {
    this.src = src;
    this.video = m.video;
    this.audio = m.audio;
    this.duration = m.duration;
    this.expensiveSeek = false;
  }

  /** Cursor over encoded samples starting at a keyframe at/before time `t` (video) or just before it (audio). */
  async cursor(kind, t) {
    const tr = kind === 'video' ? this.video : this.audio;
    const raw = t * 1e6 + tr.editUs;
    let i;
    if (kind === 'video') {
      const k = tr.order ? bsearch(null, 0, (j) => tr.ptsUs[tr.order[j]] <= raw, tr.count) : bsearch(tr.ptsUs, raw);
      i = tr.order ? tr.order[k] : k;
      while (i > 0 && !tr.sync[i]) i--;
    } else i = Math.max(0, bsearch(tr.dtsUs, raw) - 2); // pre-roll for decoder priming
    const src = this.src, times = kind === 'video' ? tr.ptsUs : tr.dtsUs;
    return {
      async next() {
        if (i >= tr.count) return null;
        const k = i++;
        return { key: !!tr.sync[k], ts: times[k], dur: tr.durUs[k], data: await src.read(tr.offset[k], tr.size[k]) };
      },
    };
  }

  /** Presentation time up to which bytes are cached, measured from `t`. */
  bufferedEnd(t) {
    let end = Infinity;
    for (const tr of [this.video, this.audio]) {
      if (!tr) continue;
      const i = bsearch(tr.dtsUs, t * 1e6 + tr.editUs);
      const cEnd = this.src.contiguousEnd(tr.offset[i]);
      const j = bsearch(tr.offset, 0, (k) => tr.offset[k] + tr.size[k] <= cEnd);
      end = Math.min(end, (tr.dtsUs[j] + tr.durUs[j] - tr.editUs) / 1e6);
    }
    return end;
  }

  prefetch(t) {
    const tr = this.video || this.audio;
    const i = bsearch(tr.dtsUs, t * 1e6 + tr.editUs);
    const j = bsearch(tr.dtsUs, (t + PREFETCH_SECONDS) * 1e6 + tr.editUs);
    this.src.prefetch(tr.offset[i], tr.offset[j] + tr.size[j]);
  }

  stats() {
    const s = this.src;
    return { kind: 'file', fileMiB: Math.round(s.size / 1048576), cachedMiB: Math.round((s.cache.size * s.bs) / 1048576), inflight: s.inflight.size, fetchedMiB: Math.round((s.bytes / 1048576) * 10) / 10, requests: s.requests };
  }

  close() {}
}
