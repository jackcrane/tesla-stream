// Range-request byte source with a block cache, in-flight de-duplication and prefetch.
// Works against anything that honours `Range:` (S3, CloudFront, nginx...).

export class RangeSource {
  constructor(url, { blockSize = 1 << 20, maxBlocks = 128, maxRun = 4 } = {}) {
    this.url = url;
    this.bs = blockSize;
    this.maxBlocks = maxBlocks;
    this.maxRun = maxRun;
    this.cache = new Map(); // blockIndex -> Uint8Array (Map order = LRU order)
    this.inflight = new Map(); // blockIndex -> Promise<Uint8Array>
    this.size = 0;
    this.bytes = 0; // total downloaded (for the stats panel)
    this.requests = 0;
  }

  async init() {
    const res = await this._request(0, this.bs - 1);
    const cr = res.headers.get('Content-Range'); // "bytes 0-1048575/12345678"
    const m = cr && /\/(\d+)\s*$/.exec(cr);
    if (m) this.size = Number(m[1]);
    else {
      // Content-Range isn't exposed by CORS; Content-Length on a HEAD is always readable.
      const head = await fetch(this.url, { method: 'HEAD' });
      this.size = Number(head.headers.get('Content-Length'));
      if (!this.size) throw new Error('Could not determine file size (no readable Content-Range or Content-Length).');
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    this.bytes += buf.length; this.requests++;
    this._store(0, buf);
  }

  async _request(start, end) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(this.url, { headers: { Range: `bytes=${start}-${end}` } });
        if (res.status === 206) return res;
        if (res.status === 200) throw new Error('Server ignored the Range header (got 200); range requests are required.');
        throw new Error(`HTTP ${res.status} fetching video`);
      } catch (e) {
        lastErr = e;
        if (/Range header/.test(e.message)) break;
        await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
      }
    }
    throw lastErr;
  }

  _store(i, bytes) {
    this.cache.delete(i);
    this.cache.set(i, bytes);
    while (this.cache.size > this.maxBlocks) this.cache.delete(this.cache.keys().next().value);
  }

  _fetchRun(a, b) {
    const start = a * this.bs;
    const end = Math.min((b + 1) * this.bs, this.size) - 1;
    const p = (async () => {
      const res = await this._request(start, end);
      const buf = new Uint8Array(await res.arrayBuffer());
      this.bytes += buf.length; this.requests++;
      const blocks = [];
      for (let i = a; i <= b; i++) {
        const blk = buf.subarray((i - a) * this.bs, (i - a + 1) * this.bs);
        blocks.push(blk);
        this._store(i, blk);
      }
      return blocks;
    })();
    for (let i = a; i <= b; i++) this.inflight.set(i, p.then((blocks) => blocks[i - a]));
    const done = () => {
      for (let i = a; i <= b; i++) this.inflight.delete(i);
    };
    p.then(done, done);
    return p;
  }

  _ensure(first, last) {
    let runStart = -1;
    const flush = (end) => {
      if (runStart >= 0) this._fetchRun(runStart, end).catch(() => {});
      runStart = -1;
    };
    for (let b = first; b <= last; b++) {
      if (this.cache.has(b) || this.inflight.has(b)) {
        flush(b - 1);
      } else if (runStart < 0) {
        runStart = b;
      } else if (b - runStart >= this.maxRun) {
        flush(b - 1);
        runStart = b;
      }
    }
    flush(last);
  }

  async _block(b) {
    const hit = this.cache.get(b);
    if (hit) {
      this.cache.delete(b);
      this.cache.set(b, hit); // touch
      return hit;
    }
    return this.inflight.get(b);
  }

  async read(offset, length) {
    length = Math.min(length, this.size - offset);
    if (length <= 0) return new Uint8Array(0);
    const first = Math.floor(offset / this.bs);
    const last = Math.floor((offset + length - 1) / this.bs);
    this._ensure(first, last);
    const blocks = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this._block(first + i)));
    const base = offset - first * this.bs;
    if (blocks.length === 1) return blocks[0].subarray(base, base + length);
    const out = new Uint8Array(length);
    let pos = 0;
    for (let i = 0; i < blocks.length && pos < length; i++) {
      const src = blocks[i].subarray(i === 0 ? base : 0);
      const n = Math.min(src.length, length - pos);
      out.set(src.subarray(0, n), pos);
      pos += n;
    }
    return out;
  }

  /** Background read-ahead; never throws. */
  prefetch(from, to) {
    if (this.inflight.size >= 3) return;
    to = Math.min(to, from + (this.maxBlocks >> 1) * this.bs, this.size - 1);
    const first = Math.floor(from / this.bs);
    const last = Math.floor(to / this.bs);
    for (let b = first; b <= last; b++) {
      if (!this.cache.has(b) && !this.inflight.has(b)) {
        this._ensure(b, Math.min(last, b + this.maxRun * 2));
        return;
      }
    }
  }

  /** End offset of the cached bytes that are contiguous from `offset`. */
  contiguousEnd(offset) {
    let b = Math.floor(offset / this.bs);
    if (!this.cache.has(b)) return offset;
    while (this.cache.has(b)) b++;
    return Math.min(b * this.bs, this.size);
  }
}
