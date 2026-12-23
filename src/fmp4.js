// Fragmented-MP4 media segment parser: moof/traf/trun -> flat per-track sample tables.
// Sample bytes stay in the segment buffer; tables only hold offsets.
import { boxes } from './mp4.js';

/** `tracks`: [{trackId, timescale, kind, trex}]. Returns Map(trackId -> sample table). */
export function parseFragment(bytes, tracks) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byId = new Map(tracks.map((t) => [t.trackId, t]));
  const acc = new Map();

  for (const moof of boxes(v, 0, bytes.byteLength)) {
    if (moof.type !== 'moof') continue;
    for (const traf of boxes(v, moof.body, moof.end)) {
      if (traf.type !== 'traf') continue;
      let tfhd = null, decode = 0, trId = 0;
      const runs = [];
      for (const b of boxes(v, traf.body, traf.end)) {
        if (b.type === 'tfhd') {
          const f = v.getUint32(b.body) & 0xffffff;
          let p = b.body + 8;
          tfhd = { flags: f, base: moof.start, dur: 0, size: 0, sflags: null };
          trId = v.getUint32(b.body + 4);
          if (f & 1) { tfhd.base = Number(v.getBigUint64(p)); p += 8; }
          if (f & 2) p += 4;
          if (f & 8) { tfhd.dur = v.getUint32(p); p += 4; }
          if (f & 0x10) { tfhd.size = v.getUint32(p); p += 4; }
          if (f & 0x20) { tfhd.sflags = v.getUint32(p); p += 4; }
        } else if (b.type === 'tfdt') {
          decode = v.getUint8(b.body) ? Number(v.getBigUint64(b.body + 4)) : v.getUint32(b.body + 4);
        } else if (b.type === 'trun') runs.push(b);
      }
      const tr = byId.get(trId);
      if (!tfhd || !tr) continue;
      const us = (x) => Math.round((x * 1e6) / tr.timescale);
      let t = acc.get(trId);
      if (!t) acc.set(trId, (t = { pts: [], dts: [], dur: [], off: [], size: [], key: [] }));

      let next = tfhd.base;
      for (const r of runs) {
        const f = v.getUint32(r.body) & 0xffffff, ver = v.getUint8(r.body);
        const n = v.getUint32(r.body + 4);
        let p = r.body + 8, first = null;
        if (f & 1) { next = tfhd.base + v.getInt32(p); p += 4; }
        if (f & 4) { first = v.getUint32(p); p += 4; }
        for (let i = 0; i < n; i++) {
          let d = tfhd.dur || tr.trex.duration, sz = tfhd.size || tr.trex.size, fl = tfhd.sflags ?? tr.trex.flags, cto = 0;
          if (f & 0x100) { d = v.getUint32(p); p += 4; }
          if (f & 0x200) { sz = v.getUint32(p); p += 4; }
          if (f & 0x400) { fl = v.getUint32(p); p += 4; }
          if (f & 0x800) { cto = ver ? v.getInt32(p) : v.getUint32(p); p += 4; }
          if (i === 0 && first !== null) fl = first;
          t.dts.push(us(decode)); t.pts.push(us(decode + cto)); t.dur.push(us(d));
          t.off.push(next); t.size.push(sz);
          t.key.push(tr.kind === 'audio' || !(fl & 0x10000) ? 1 : 0);
          next += sz; decode += d;
        }
      }
    }
  }

  const out = new Map();
  for (const [id, t] of acc) {
    out.set(id, {
      n: t.pts.length, pts: Float64Array.from(t.pts), dts: Float64Array.from(t.dts), dur: Float64Array.from(t.dur),
      off: Float64Array.from(t.off), size: Uint32Array.from(t.size), key: Uint8Array.from(t.key),
      minPts: t.pts.length ? Math.min(...t.pts) : Infinity,
    });
  }
  return out;
}
