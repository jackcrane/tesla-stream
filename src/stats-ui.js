// "Stats for nerds": a live panel plus a copyable, token-free JSON report.
// Nothing renders (and no timer runs) while the panel is closed.

const ENV = {
  userAgent: navigator.userAgent,
  cores: navigator.hardwareConcurrency,
  deviceMemoryGB: navigator.deviceMemory ?? null,
  webCodecs: typeof VideoDecoder !== 'undefined',
};

const ms = (v) => `${v}ms`;

function lines(s) {
  const L = s.live, t = s.totals, q = s.queues, m = s.media, st = s.state;
  const out = [];
  out.push(`STREAM   ${m?.kind ?? '–'} · ${s.video ? `${s.video.width}×${s.video.height} ${s.video.codec} (hw: ${s.video.hwPreference})` : 'no video'} · ${s.audio ? `${s.audio.codec} ${s.audio.sampleRate / 1000}k ${s.audio.channels}ch` : 'no audio'}`);
  out.push(`PLAYBACK ${st.playing ? 'playing' : st.waiting ? 'waiting' : st.ended ? 'ended' : 'paused'} · t ${st.time}/${st.duration}s · buffered +${st.buffered}s${st.hidden ? ' · TAB HIDDEN' : ''}`);
  out.push(`VIDEO    ${L ? `${L.fps} fps shown / ${L.decFps} decoded` : '…'} · dropped ${t.dropped} · late avg ${L?.lateAvg ?? 0}ms max ${L?.lateMax ?? 0}ms`);
  out.push(`DECODE   latency avg ${L?.decAvg ?? 0}ms max ${L?.decMax ?? 0}ms · frames queued ${q.frames}/${q.maxFrames} (+${q.inDecoder} in decoder) · decode queue v${q.videoDecodeQueue} a${q.audioDecodeQueue}`);
  out.push(`RENDER   draw avg ${L?.drawAvg ?? 0}ms max ${L?.drawMax ?? 0}ms · tick avg ${L?.tickAvg ?? 0}ms max ${L?.tickMax ?? 0}ms · loop gap max ${L?.gapMax ?? 0}ms`);
  out.push(`CANVAS   ${s.canvas.width}×${s.canvas.height} backing · ${s.canvas.cssWidth}×${s.canvas.cssHeight} css · dpr ${s.canvas.dpr}`);
  out.push(`AUDIO    ahead ${q.audioBuffersSec}s · nodes ${q.audioNodes} · ctx ${st.audioCtx} · latency base ${st.baseLatencyMs}ms out ${st.outputLatencyMs}ms`);
  if (m?.kind === 'hls') out.push(`NETWORK  hls ${m.cached}/${m.segments} segs cached · inflight ${m.inflight} · ${m.fetchedMiB} MiB (~${m.avgMbps} Mbps) · fetch avg ${ms(m.segFetchMs.avg)} max ${ms(m.segFetchMs.max)} · parse avg ${ms(m.segParseMs.avg)}`);
  else if (m?.kind === 'file') out.push(`NETWORK  file ${m.fileMiB} MiB · cached ${m.cachedMiB} MiB · inflight ${m.inflight} · fetched ${m.fetchedMiB} MiB in ${m.requests} requests`);
  out.push(`STALLS   ${t.stalls} (${t.stallSec}s total)${t.lastStall ? ` · last: ${t.lastStall}` : ''} · play start ${t.playStartMs}ms · last seek ${t.lastSeekMs}ms`);
  out.push(`CPU      long tasks ${t.longTasks} (${t.longTaskSec}s)${L ? ` · this second ${L.longTasks}` : ''}`);
  out.push(`MEMORY   js heap ${s.heapMiB ?? 'n/a'} MiB`);
  out.push(`SYSTEM   ${ENV.cores} cores · ${ENV.deviceMemoryGB ?? '?'} GB · viewport ${innerWidth}×${innerHeight}`);
  out.push(s.errors.length ? `ERRORS   ${s.errors.map((e) => `[${e.at}s] ${e.msg}`).join(' | ')}` : 'ERRORS   none');
  return out.join('\n');
}

// Report for sharing: no URL query (it can hold an API key), no cookies.
function report(player, url) {
  const s = player.stats();
  return JSON.stringify({
    generated: new Date().toISOString(),
    source: url ? url.split('?')[0] + (url.includes('?') ? ' (query removed)' : '') : null,
    env: { ...ENV, dpr: devicePixelRatio, viewport: [innerWidth, innerHeight] },
    ...s,
  }, null, 1);
}

export function initStats({ player, button, panel, text, copy, close, getUrl }) {
  let timer = null;
  const render = () => {
    text.textContent = player.media ? lines(player.stats()) : 'Nothing loaded.';
    timer = setTimeout(render, 1000);
  };
  const open = (on) => {
    panel.hidden = !on;
    button.setAttribute('aria-pressed', on);
    localStorage.setItem('stats', on ? '1' : '');
    clearTimeout(timer);
    if (on) render();
  };
  const toggle = () => open(panel.hidden);

  button.onclick = toggle;
  close.onclick = () => open(false);
  copy.onclick = async () => {
    const data = report(player, getUrl());
    try { await navigator.clipboard.writeText(data); }
    catch { // plain-http origins have no async clipboard
      const ta = Object.assign(document.createElement('textarea'), { value: data });
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    copy.textContent = 'Copied ✓';
    setTimeout(() => (copy.textContent = 'Copy report'), 1500);
  };
  if (localStorage.getItem('stats')) open(true);
  return { toggle };
}
