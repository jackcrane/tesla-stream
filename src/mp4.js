// Minimal progressive-MP4 demuxer (H.264 + AAC). Reads `moov` and builds flat sample tables.
// Expects a non-fragmented file; `-movflags +faststart` is recommended but not required.

const fourcc = (v, p) => String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));

export function* boxes(v, start, end) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = v.getUint32(pos);
    let header = 8;
    if (size === 1) {
      size = Number(v.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) size = end - pos;
    if (size < header || pos + size > end) return;
    yield { type: fourcc(v, pos + 4), start: pos, body: pos + header, end: pos + size };
    pos += size;
  }
}
export const child = (v, b, type) => {
  for (const c of boxes(v, b.body, b.end)) if (c.type === type) return c;
  return null;
};

/** Locate and read the moov box through `source.read`. Returns its bytes. */
export async function readMoov(source) {
  let pos = 0;
  while (pos + 8 <= source.size) {
    const h = await source.read(pos, 16);
    const v = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let size = v.getUint32(0);
    const type = fourcc(v, 4);
    if (size === 1) size = Number(v.getBigUint64(8));
    else if (size === 0) size = source.size - pos;
    if (size < 8) break;
    if (type === 'moov') return source.read(pos, size);
    pos += size;
  }
  throw new Error('No moov box found. Is this an MP4 file? (Fragmented MP4 is not supported.)');
}

/** The moov box (header included) inside a buffer such as an fMP4 init segment. */
export function findMoov(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const b of boxes(v, 0, bytes.byteLength)) if (b.type === 'moov') return bytes.subarray(b.start, b.end);
  throw new Error('No moov box in the init segment.');
}

export function parseMoov(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = { body: 8, end: bytes.byteLength };
  const mvhd = child(v, moov, 'mvhd');
  let movieTimescale = 1000, movieDuration = 0;
  if (mvhd) {
    const ver = v.getUint8(mvhd.body);
    movieTimescale = v.getUint32(mvhd.body + (ver ? 20 : 12));
    movieDuration = ver ? Number(v.getBigUint64(mvhd.body + 24)) : v.getUint32(mvhd.body + 16);
  }
  // mvex/trex: per-track defaults used by fragmented MP4
  const trex = new Map();
  const mvex = child(v, moov, 'mvex');
  if (mvex) for (const t of boxes(v, mvex.body, mvex.end)) {
    if (t.type !== 'trex') continue;
    trex.set(v.getUint32(t.body + 4), { duration: v.getUint32(t.body + 12), size: v.getUint32(t.body + 16), flags: v.getUint32(t.body + 20) });
  }
  const tracks = [];
  for (const trak of boxes(v, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const t = parseTrak(v, trak);
    if (t) { t.trex = trex.get(t.trackId) || { duration: 0, size: 0, flags: 0 }; tracks.push(t); }
  }
  const video = tracks.find((t) => t.kind === 'video') || null;
  const audio = tracks.find((t) => t.kind === 'audio') || null;
  if (!video && !audio) throw new Error('No supported H.264/AAC tracks found. Re-encode with the ffmpeg command in the README.');
  let duration = movieDuration / movieTimescale;
  for (const t of [video, audio]) if (t) duration = Math.max(duration, (t.lastEndUs - t.editUs) / 1e6);
  if (!isFinite(duration) || duration <= 0) duration = Math.max(...[video, audio].filter(Boolean).map((t) => (t.lastEndUs - t.editUs) / 1e6));
  return { video, audio, duration };
}

function parseTrak(v, trak) {
  const mdia = child(v, trak, 'mdia');
  if (!mdia) return null;
  const mdhd = child(v, mdia, 'mdhd');
  const hdlr = child(v, mdia, 'hdlr');
  const minf = child(v, mdia, 'minf');
  const stbl = minf && child(v, minf, 'stbl');
  if (!mdhd || !hdlr || !stbl) return null;
  const handler = fourcc(v, hdlr.body + 8);
  if (handler !== 'vide' && handler !== 'soun') return null;
  const kind = handler === 'vide' ? 'video' : 'audio';
  const tkhd = child(v, trak, 'tkhd');
  const trackId = tkhd ? v.getUint32(tkhd.body + (v.getUint8(tkhd.body) ? 20 : 12)) : 0;
  const timescale = v.getUint32(mdhd.body + (v.getUint8(mdhd.body) ? 20 : 12));

  const stsd = child(v, stbl, 'stsd');
  const entry = [...boxes(v, stsd.body + 8, stsd.end)][0];
  if (!entry) return null;
  const cfg = kind === 'video' ? parseVideoEntry(v, entry) : parseAudioEntry(v, entry);
  if (!cfg) return null;

  const table = buildSamples(v, stbl, timescale);
  const us = (x) => Math.round((x * 1e6) / timescale);

  // Edit list: first non-empty edit's media_time shifts presentation time.
  let editUs = 0;
  const elst = child(v, trak, 'edts') && child(v, child(v, trak, 'edts'), 'elst');
  if (elst) {
    const ver = v.getUint8(elst.body);
    const n = v.getUint32(elst.body + 4);
    let p = elst.body + 8;
    for (let i = 0; i < n; i++) {
      const mt = ver ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
      p += ver ? 20 : 12;
      if (mt >= 0) {
        editUs = us(mt);
        break;
      }
    }
  }

  const count = table.count;
  const dtsUs = new Float64Array(count);
  const ptsUs = new Float64Array(count);
  const durUs = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    dtsUs[i] = us(table.dts[i]);
    ptsUs[i] = us(table.dts[i] + table.cto[i]);
  }
  for (let i = 0; i < count; i++) durUs[i] = i + 1 < count ? dtsUs[i + 1] - dtsUs[i] : us(table.lastDelta);

  // Presentation order (only differs from decode order with B-frames).
  let order = null;
  if (kind === 'video') {
    let sorted = true;
    for (let i = 1; i < count; i++) if (ptsUs[i] < ptsUs[i - 1]) { sorted = false; break; }
    if (!sorted) order = Uint32Array.from({ length: count }, (_, i) => i).sort((a, b) => ptsUs[a] - ptsUs[b]);
  }
  let lastEndUs = 0;
  for (let i = 0; i < count; i++) lastEndUs = Math.max(lastEndUs, ptsUs[i] + durUs[i]);

  return { kind, trackId, timescale, count, offset: table.offset, size: table.size, sync: table.sync, dtsUs, ptsUs, durUs, order, editUs, lastEndUs, ...cfg };
}

function parseVideoEntry(v, entry) {
  const format = fourcc(v, entry.start + 4);
  if (format !== 'avc1' && format !== 'avc3') return null;
  const w = v.getUint16(entry.body + 24), h = v.getUint16(entry.body + 26);
  const avcC = child(v, { body: entry.body + 78, end: entry.end }, 'avcC');
  if (!avcC) return null;
  const hex = (n) => n.toString(16).padStart(2, '0');
  const codec = 'avc1.' + hex(v.getUint8(avcC.body + 1)) + hex(v.getUint8(avcC.body + 2)) + hex(v.getUint8(avcC.body + 3));
  const description = new Uint8Array(v.buffer, v.byteOffset + avcC.body, avcC.end - avcC.body).slice();
  return { codec, description, width: w, height: h };
}

function parseAudioEntry(v, entry) {
  const format = fourcc(v, entry.start + 4);
  if (format !== 'mp4a') return null;
  const channels = v.getUint16(entry.body + 16);
  const sampleRate = v.getUint16(entry.body + 24);
  const esds = child(v, { body: entry.body + 28, end: entry.end }, 'esds');
  if (!esds) return null;
  const asc = findDecoderSpecific(v, esds.body + 4, esds.end);
  if (!asc) return null;
  let aot = asc[0] >> 3;
  if (aot === 31) aot = 32 + (((asc[0] & 7) << 3) | (asc[1] >> 5));
  return { codec: `mp4a.40.${aot}`, description: asc, sampleRate, numberOfChannels: channels };
}

function findDecoderSpecific(v, pos, end) {
  while (pos < end) {
    const tag = v.getUint8(pos++);
    let len = 0, b;
    do { b = v.getUint8(pos++); len = (len << 7) | (b & 0x7f); } while (b & 0x80);
    if (tag === 0x03) {
      const flags = v.getUint8(pos + 2);
      let p = pos + 3;
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + v.getUint8(p);
      if (flags & 0x20) p += 2;
      const r = findDecoderSpecific(v, p, pos + len);
      if (r) return r;
    } else if (tag === 0x04) {
      const r = findDecoderSpecific(v, pos + 13, pos + len);
      if (r) return r;
    } else if (tag === 0x05) {
      return new Uint8Array(v.buffer, v.byteOffset + pos, len).slice();
    }
    pos += len;
  }
  return null;
}

function buildSamples(v, stbl, timescale) {
  const get = (t) => child(v, stbl, t);
  const stsz = get('stsz'), stts = get('stts'), stsc = get('stsc'), stco = get('stco') || get('co64'), ctts = get('ctts'), stss = get('stss');
  const is64 = !get('stco');

  const defSize = v.getUint32(stsz.body + 4);
  const count = v.getUint32(stsz.body + 8);
  const size = new Uint32Array(count);
  for (let i = 0; i < count; i++) size[i] = defSize || v.getUint32(stsz.body + 12 + i * 4);

  const dts = new Float64Array(count);
  let n = v.getUint32(stts.body + 4), p = stts.body + 8, si = 0, t = 0, lastDelta = 0;
  for (let e = 0; e < n; e++, p += 8) {
    const c = v.getUint32(p), d = v.getUint32(p + 4);
    for (let k = 0; k < c && si < count; k++) { dts[si++] = t; t += d; }
    lastDelta = d;
  }

  const cto = new Float64Array(count);
  if (ctts) {
    const ver = v.getUint8(ctts.body);
    n = v.getUint32(ctts.body + 4); p = ctts.body + 8; si = 0;
    for (let e = 0; e < n; e++, p += 8) {
      const c = v.getUint32(p), o = ver ? v.getInt32(p + 4) : v.getUint32(p + 4);
      for (let k = 0; k < c && si < count; k++) cto[si++] = o;
    }
  }

  const sync = new Uint8Array(count);
  if (stss) {
    n = v.getUint32(stss.body + 4);
    for (let i = 0; i < n; i++) sync[v.getUint32(stss.body + 8 + i * 4) - 1] = 1;
  } else sync.fill(1);

  const nChunks = v.getUint32(stco.body + 4);
  const chunkOff = (i) => (is64 ? Number(v.getBigUint64(stco.body + 8 + i * 8)) : v.getUint32(stco.body + 8 + i * 4));
  const nsc = v.getUint32(stsc.body + 4);
  const sc = [];
  for (let i = 0; i < nsc; i++) sc.push([v.getUint32(stsc.body + 8 + i * 12), v.getUint32(stsc.body + 12 + i * 12)]);

  const offset = new Float64Array(count);
  si = 0;
  for (let c = 0, e = 0; c < nChunks && si < count; c++) {
    while (e + 1 < sc.length && sc[e + 1][0] <= c + 1) e++;
    let off = chunkOff(c);
    for (let k = 0; k < sc[e][1] && si < count; k++) { offset[si] = off; off += size[si]; si++; }
  }
  return { count, size, dts, cto, sync, offset, lastDelta };
}
