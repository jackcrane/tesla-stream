// Jellyfin browser: sign in, search the library, hand back a direct-stream URL for the player.
// Direct stream (`static=true`) serves the original file with Range support, so the file must be
// MP4 / H.264 / AAC to play here; items that aren't are flagged.

const KEY = 'jellyfin-session';

// Auth state lives in a cookie (1 year, this site only). Not HttpOnly: JS has to read it.
const cookie = {
  get() {
    const m = document.cookie.match(new RegExp('(?:^|; )' + KEY + '=([^;]*)'));
    try { return m ? JSON.parse(decodeURIComponent(m[1])) : null; } catch { return null; }
  },
  set(v) {
    document.cookie = `${KEY}=${encodeURIComponent(JSON.stringify(v))}; Path=/; Max-Age=31536000; SameSite=Lax` + (location.protocol === 'https:' ? '; Secure' : '');
  },
  clear() { document.cookie = `${KEY}=; Path=/; Max-Age=0; SameSite=Lax`; },
};
const deviceId = (() => {
  let id = localStorage.getItem('jellyfin-device');
  if (!id) localStorage.setItem('jellyfin-device', (id = crypto.randomUUID()));
  return id;
})();
const authHeader = (token) =>
  `MediaBrowser Client="Stream", Device="Web", DeviceId="${deviceId}", Version="1.0"` + (token ? `, Token="${token}"` : '');

const normalize = (u) => {
  u = u.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(u) ? u : 'http://' + u;
};

async function api(s, path, init = {}) {
  const res = await fetch(s.server + path, { ...init, headers: { ...init.headers, Authorization: authHeader(s.token) } });
  if (res.status === 401) throw Object.assign(new Error('Session expired, sign in again.'), { auth: true });
  if (!res.ok) throw new Error(`Jellyfin returned HTTP ${res.status}`);
  return res.json();
}

async function post(server, path, body) {
  const res = await fetch(server + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader() },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) throw new Error('Wrong username or password.');
  if (!res.ok) throw new Error(`Jellyfin returned HTTP ${res.status}`);
  return res.json();
}
const toSession = (server, j) => ({ server, token: j.AccessToken, userId: j.User.Id, name: j.User.Name });

const signIn = async (server, username, password) =>
  toSession(server, await post(server, '/Users/AuthenticateByName', { Username: username, Pw: password }));

/** Quick Connect: returns {code, wait(signal)} ; wait resolves to a session once approved on another device. */
async function quickConnect(server) {
  const enabled = await fetch(server + '/QuickConnect/Enabled').then((r) => (r.ok ? r.json() : false));
  if (!enabled) throw new Error('Quick Connect is not enabled on this server (Dashboard → General).');
  const { Secret, Code } = await post(server, '/QuickConnect/Initiate');
  const wait = async (signal) => {
    while (!signal.aborted) {
      await new Promise((r) => setTimeout(r, 2000));
      if (signal.aborted) return null;
      const st = await fetch(`${server}/QuickConnect/Connect?secret=${Secret}`).then((r) => r.json());
      if (st.Authenticated) return toSession(server, await post(server, '/Users/AuthenticateWithQuickConnect', { Secret }));
    }
    return null;
  };
  return { code: Code, wait };
}

// Ask the server whether it would play this item as-is for a client that only does MP4 / H.264 / AAC.
const DEVICE_PROFILE = {
  Name: 'Stream',
  MaxStreamingBitrate: 1e9,
  DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4,m4v,mov', VideoCodec: 'h264', AudioCodec: 'aac' }],
  // Without a transcoding profile the server can't say *why* direct play was refused.
  TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', Context: 'Streaming', VideoCodec: 'h264', AudioCodec: 'aac' }],
  CodecProfiles: [],
  SubtitleProfiles: [],
};

async function checkPlayable(s, item) {
  const msId = item.MediaSources[0].Id;
  const info = await api(s, `/Items/${item.Id}/PlaybackInfo?UserId=${s.userId}&MediaSourceId=${msId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ DeviceProfile: DEVICE_PROFILE, EnableDirectPlay: true, EnableDirectStream: false, EnableTranscoding: true }),
  });
  if (info.ErrorCode) return { ok: false, why: info.ErrorCode };
  const ms = info.MediaSources?.find((m) => m.Id === msId) || info.MediaSources?.[0];
  if (!ms) return { ok: false, why: 'no media source' };
  if (ms.SupportsDirectPlay) return { ok: true, msId };
  const reasons = ms.TranscodingUrl && new URL(ms.TranscodingUrl, s.server).searchParams.get('TranscodeReasons');
  return { ok: false, why: reasons ? reasons.split(',').join(', ') : 'needs transcoding', msId };
}

function compat(item) {
  const src = item.MediaSources?.[0];
  if (!src) return { ok: false, why: 'unknown format' };
  const streams = src.MediaStreams || [];
  const v = streams.find((x) => x.Type === 'Video');
  const a = streams.find((x) => x.Type === 'Audio');
  const container = (src.Container || '').split(',');
  const problems = [];
  if (!container.includes('mp4') && !container.includes('m4v') && !container.includes('mov')) problems.push(`container ${src.Container}`);
  if (v && v.Codec !== 'h264') problems.push(`video ${v.Codec}`);
  if (a && a.Codec !== 'aac') problems.push(`audio ${a.Codec}`);
  return { ok: !problems.length, why: problems.join(', ') };
}

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const fmtDur = (ticks) => {
  const m = Math.round(ticks / 6e8);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
};

/** Opens the dialog. `onPick(url, title)` is called when an item is chosen. */
export function openJellyfin(onPick) {
  const dlg = el('dialog', { className: 'jf' });
  const body = el('div', { className: 'jf-body' });
  const close = el('button', { className: 'jf-x', textContent: '×', type: 'button', ariaLabel: 'Close' });
  const shut = () => { qcAbort?.abort(); dlg.close(); dlg.remove(); };
  close.onclick = shut;
  dlg.append(el('h2', { textContent: 'Jellyfin' }), close, body);
  dlg.addEventListener('cancel', () => { qcAbort?.abort(); dlg.remove(); }); // Esc
  dlg.addEventListener('click', (e) => e.target === dlg && shut());
  document.body.append(dlg);
  dlg.showModal();

  let session = null;
  session = cookie.get();
  let qcAbort = null;
  const finish = (sess) => {
    session = sess;
    cookie.set(sess);
    browse(sess);
  };
  const netError = (x) =>
    x instanceof TypeError
      ? "Couldn't reach the server. Check the address and that Jellyfin allows CORS from this origin (Dashboard → Networking)."
      : x.message;

  function login(server = session?.server || '', error = '') {
    qcAbort?.abort();
    dlg.classList.remove('tall');
    const f = el('form', { className: 'jf-login' });
    const srv = el('input', { placeholder: 'Server, e.g. http://192.168.1.10:8096', value: server, required: true, spellcheck: false });
    const usr = el('input', { placeholder: 'Username', required: true, autocomplete: 'username' });
    const pw = el('input', { placeholder: 'Password', type: 'password', autocomplete: 'current-password' });
    const err = el('p', { className: 'jf-err', textContent: error });
    const go = el('button', { type: 'submit', textContent: 'Sign in' });
    const qc = el('button', { type: 'button', className: 'jf-qc', textContent: 'Sign in with Quick Connect' });
    f.append(srv, usr, pw, err, go, el('div', { className: 'jf-or', textContent: 'or' }), qc);
    f.onsubmit = async (e) => {
      e.preventDefault();
      go.disabled = qc.disabled = true; err.textContent = '';
      try { finish(await signIn(normalize(srv.value), usr.value, pw.value)); }
      catch (x) { err.textContent = netError(x); go.disabled = qc.disabled = false; }
    };
    qc.onclick = async () => {
      if (!srv.value.trim()) { srv.focus(); return; }
      go.disabled = qc.disabled = true; err.textContent = '';
      const server = normalize(srv.value);
      try { showQuickConnect(server, await quickConnect(server)); }
      catch (x) { err.textContent = netError(x); go.disabled = qc.disabled = false; }
    };
    body.replaceChildren(f);
    srv.value ? usr.focus() : srv.focus();
  }

  async function showQuickConnect(server, qc) {
    dlg.classList.remove('tall');
    qcAbort = new AbortController();
    const signal = qcAbort.signal;
    const back = el('button', { type: 'button', className: 'jf-out', textContent: '← Back' });
    back.onclick = () => login(server);
    const err = el('p', { className: 'jf-err' });
    body.replaceChildren(el('div', { className: 'jf-qcview' },
      el('p', { textContent: 'On a device already signed in to Jellyfin, open Settings → Quick Connect and enter:' }),
      el('div', { className: 'jf-code', textContent: qc.code }),
      el('p', { className: 'jf-m', textContent: 'Waiting for approval…' }), err, back));
    try {
      const sess = await qc.wait(signal);
      if (sess) finish(sess);
    } catch (x) {
      if (!signal.aborted) { err.textContent = netError(x); }
    }
  }

  function browse(s) {
    dlg.classList.add('tall');
    const q = el('input', { className: 'jf-search', type: 'search', placeholder: `Search ${s.server.replace(/^https?:\/\//, '')}…` });
    const out = el('button', { className: 'jf-out', type: 'button', textContent: `${s.name} · Sign out` });
    out.onclick = () => { cookie.clear(); session = null; login(s.server); };
    const notice = el('p', { className: 'jf-warn' });
    const view = el('div', { className: 'jf-view' });
    body.replaceChildren(notice, view);

    const onError = (x, into) => {
      if (x.auth) { cookie.clear(); return login(s.server, x.message); }
      into.textContent = x instanceof TypeError ? "Couldn't reach the server." : x.message;
    };
    const imgUrl = (it, w) =>
      it.ImageTags?.Primary ? `${s.server}/Items/${it.Id}/Images/Primary?fillWidth=${w}&quality=90&tag=${it.ImageTags.Primary}&api_key=${s.token}` : null;
    const badge = (why) => el('span', { className: 'jf-bad', textContent: '!', title: `May not play: ${why}` });

    // Picking something to watch: ask the server first, then hand the URL to the player.
    const watch = async (it, title, row, meta) => {
      notice.replaceChildren();
      row.disabled = true;
      const prev = meta.textContent;
      meta.textContent = 'Checking…';
      const play = (msId) => {
        shut();
        onPick(`${s.server}/Videos/${it.Id}/stream?static=true&MediaSourceId=${msId}&api_key=${s.token}`, title);
      };
      try {
        const r = await checkPlayable(s, it);
        if (r.ok) return play(r.msId);
        if (!row.querySelector('.jf-bad')) row.append(badge(r.why));
        const again = el('button', { type: 'button', textContent: 'Play anyway' });
        again.onclick = () => play(r.msId || it.MediaSources[0].Id);
        notice.replaceChildren(`“${title}” can't be played directly here (server says: ${r.why}). It needs transcoding, which this player doesn't support. `, again);
      } catch (x) { onError(x, notice); }
      row.disabled = false;
      meta.textContent = prev;
    };

    // ---- tile grid ----
    let timer, seq = 0;
    function showGrid(query = '') {
      q.value = query;
      const grid = el('div', { className: 'jf-grid' }, 'Loading…');
      view.replaceChildren(el('div', { className: 'jf-bar' }, q, out), grid);
      const load = async () => {
        const mine = ++seq;
        const p = new URLSearchParams({
          Recursive: 'true', IncludeItemTypes: 'Movie,Series,Video', SortBy: q.value ? 'SortName' : 'DateCreated',
          SortOrder: q.value ? 'Ascending' : 'Descending', Fields: 'MediaSources', Limit: '120', searchTerm: q.value,
        });
        try {
          const r = await api(s, `/Users/${s.userId}/Items?${p}`);
          if (mine === seq) renderTiles(grid, r.Items);
        } catch (x) { if (mine === seq) onError(x, grid); }
      };
      q.oninput = () => { clearTimeout(timer); timer = setTimeout(load, 250); };
      load();
      q.focus();
    }

    function renderTiles(grid, items) {
      if (!items.length) return (grid.textContent = 'Nothing found.');
      grid.replaceChildren(...items.map((it) => {
        const isSeries = it.Type === 'Series';
        const c = isSeries ? { ok: true } : compat(it);
        const src = imgUrl(it, 300);
        const art = el('div', { className: 'jf-art' }, src ? el('img', { src, loading: 'lazy', alt: '' }) : el('span', { textContent: it.Name }));
        if (!c.ok) art.append(badge(c.why));
        const meta = el('span', { className: 'jf-m', textContent: isSeries ? (it.ProductionYear || 'Series') : [it.ProductionYear, it.RunTimeTicks && fmtDur(it.RunTimeTicks)].filter(Boolean).join(' · ') });
        const tile = el('button', { type: 'button', className: 'jf-tile' }, art, el('span', { className: 'jf-t', textContent: it.Name }), meta);
        tile.onclick = isSeries ? () => showSeries(it) : () => watch(it, it.Name, tile, meta);
        return tile;
      }));
    }

    // ---- series → season tabs → episode rows ----
    async function showSeries(series, pick) {
      notice.replaceChildren();
      const back = el('button', { type: 'button', className: 'jf-out', textContent: '← Back' });
      back.onclick = () => showGrid(q.value);
      const tabs = el('div', { className: 'jf-tabs', role: 'tablist' });
      const list = el('div', { className: 'jf-eps' }, 'Loading…');
      view.replaceChildren(el('div', { className: 'jf-bar' }, back, el('strong', { className: 'jf-title', textContent: series.Name })), tabs, list);
      try {
        const r = await api(s, `/Shows/${series.Id}/Episodes?UserId=${s.userId}&Fields=MediaSources,Overview`);
        const eps = r.Items.filter((e) => e.MediaSources?.length);
        if (!eps.length) return (list.textContent = 'No episodes found.');
        const seasons = new Map();
        for (const e of eps) {
          const k = e.ParentIndexNumber ?? 0;
          if (!seasons.has(k)) seasons.set(k, { name: k ? `Season ${k}` : 'Specials', eps: [] });
          seasons.get(k).eps.push(e);
        }
        const keys = [...seasons.keys()].sort((x, y) => x - y);
        const buttons = new Map();

        const select = (k) => {
          for (const [key, b] of buttons) { b.classList.toggle('on', key === k); b.setAttribute('aria-selected', key === k); }
          notice.replaceChildren();
          list.scrollTop = 0;
          list.replaceChildren(...seasons.get(k).eps.map((e) => episodeRow(series, e)));
        };
        for (const k of keys) {
          const b = el('button', { type: 'button', className: 'jf-tab', role: 'tab', textContent: seasons.get(k).name });
          b.onclick = () => select(k);
          buttons.set(k, b);
          tabs.append(b);
        }
        select(keys.find((k) => k > 0) ?? keys[0]);
      } catch (x) { onError(x, list); }
    }

    function episodeRow(series, e) {
      const c = compat(e);
      const title = `${series.Name} – S${e.ParentIndexNumber ?? 0}E${e.IndexNumber ?? '?'} ${e.Name}`;
      const src = imgUrl(e, 320);
      const thumb = el('div', { className: 'jf-thumb' }, src ? el('img', { src, loading: 'lazy', alt: '' }) : el('span', { textContent: e.IndexNumber ?? '' }));
      const meta = el('span', { className: 'jf-m', textContent: e.RunTimeTicks ? fmtDur(e.RunTimeTicks) : '' });
      const text = el('div', { className: 'jf-ep-text' },
        el('div', { className: 'jf-ep-head' }, el('span', { className: 'jf-t', textContent: `${e.IndexNumber != null ? e.IndexNumber + '. ' : ''}${e.Name}` }), meta),
        el('p', { className: 'jf-ov', textContent: e.Overview || '' }));
      const row = el('button', { type: 'button', className: 'jf-ep' }, thumb, text);
      if (!c.ok) row.append(badge(c.why));
      row.onclick = () => watch(e, title, row, meta);
      return row;
    }

    showGrid();
  }

  session ? browse(session) : login();
}
