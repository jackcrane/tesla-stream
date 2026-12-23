// Minimal HLS playlist parser (master + media playlists, fMP4 segments).

const attrs = (str) => {
  const out = {};
  for (const m of str.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
};

export function parsePlaylist(text, baseUrl, resolve = (u) => new URL(u, baseUrl).href) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Not an HLS playlist.');
  const out = { variants: [], segments: [], map: null, endList: false };
  let dur = null, variant = null;
  for (const l of lines) {
    if (l.startsWith('#EXT-X-STREAM-INF:')) variant = attrs(l.slice(18));
    else if (l.startsWith('#EXT-X-MAP:')) {
      const a = attrs(l.slice(11));
      if (a.BYTERANGE) throw new Error('Byte-range HLS segments are not supported.');
      out.map = resolve(a.URI);
    } else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8));
    else if (l === '#EXT-X-ENDLIST') out.endList = true;
    else if (l.startsWith('#EXT-X-BYTERANGE')) throw new Error('Byte-range HLS segments are not supported.');
    else if (l.startsWith('#EXT-X-KEY:') && attrs(l.slice(11)).METHOD !== 'NONE') throw new Error('Encrypted HLS is not supported.');
    else if (l[0] !== '#') {
      if (variant) { out.variants.push({ bandwidth: +variant.BANDWIDTH || 0, url: resolve(l) }); variant = null; }
      else if (dur != null) { out.segments.push({ url: resolve(l), dur }); dur = null; }
    }
  }
  return out;
}
