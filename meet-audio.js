// meet-audio.js
// Draait in het videogesprek zelf (het 8x8.vc-frame op de meetingpagina).
//
// Waarom: chrome.tabCapture mag pas nadat het extensie-icoon is aangeklikt. Om
// de live transcriptie vanzelf te laten starten, lezen we hier de stemmen van
// de andere deelnemers rechtstreeks uit de audio-elementen van het gesprek. De
// eigen microfoon komt net als altijd uit offscreen.js.
//
// Doet niets totdat de service worker FRAME_AUDIO_START stuurt, en stopt bij
// FRAME_AUDIO_STOP of als offscreen.js de poort sluit.
(() => {
  // Alleen het gespreksframe zelf, geen frames die daar weer in zitten.
  if (window.parent !== window.top) return;
  if (globalThis.__vkMeetAudioLoaded) return;
  globalThis.__vkMeetAudioLoaded = true;

  const PORT_NAME = 'coach-frame-audio';
  const SCAN_MS = 1000;
  let context = null;
  let worklet = null;
  let port = null;
  let scanTimer = null;
  const sources = new Map(); // track.id -> MediaStreamAudioSourceNode

  function toBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  // Deelnemers komen en gaan; koppel nieuwe stemmen aan en verdwenen af.
  function scan() {
    if (!context || !worklet) return;
    if (context.state === 'suspended') context.resume().catch(() => { /* volgende tik opnieuw */ });
    const live = new Set();
    for (const el of document.querySelectorAll('audio')) {
      const stream = el.srcObject;
      if (el.muted || typeof stream?.getAudioTracks !== 'function') continue;
      for (const track of stream.getAudioTracks()) {
        if (track.readyState !== 'live') continue;
        live.add(track.id);
        if (sources.has(track.id)) continue;
        try {
          const node = context.createMediaStreamSource(new MediaStream([track]));
          node.connect(worklet);
          sources.set(track.id, node);
        } catch (err) {
          console.warn('[coach-ext/meet] stem koppelen mislukt:', err?.message);
        }
      }
    }
    for (const [id, node] of sources) {
      if (live.has(id)) continue;
      try { node.disconnect(); } catch { /* ignore */ }
      sources.delete(id);
    }
  }

  function stop() {
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = null;
    for (const node of sources.values()) { try { node.disconnect(); } catch { /* ignore */ } }
    sources.clear();
    try { worklet?.disconnect(); } catch { /* ignore */ }
    worklet = null;
    context?.close().catch(() => { /* ignore */ });
    context = null;
    try { port?.disconnect(); } catch { /* ignore */ }
    port = null;
  }

  async function start(frameId) {
    stop();
    const ctx = new AudioContext({ sampleRate: 48000 });
    context = ctx;
    await ctx.audioWorklet.addModule(chrome.runtime.getURL('worklet-processor.js'));
    if (context !== ctx) return; // intussen gestopt of opnieuw gestart
    worklet = new AudioWorkletNode(ctx, 'coach-pcm-worklet-labeled', {
      processorOptions: { sourceLabel: 0x02 },
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    // Stille uitgang: houdt de keten draaiend, je hoort niets dubbel.
    const silent = ctx.createGain();
    silent.gain.value = 0;
    worklet.connect(silent);
    silent.connect(ctx.destination);
    port = chrome.runtime.connect({ name: `${PORT_NAME}:${frameId}` });
    const p = port;
    p.onDisconnect.addListener(() => { if (port === p) stop(); });
    worklet.port.onmessage = (ev) => {
      if (port !== p || !(ev.data?.buffer instanceof ArrayBuffer)) return;
      try { p.postMessage({ pcm: toBase64(ev.data.buffer), rms: ev.data.rms }); } catch { stop(); }
    };
    scan();
    scanTimer = setInterval(scan, SCAN_MS);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'FRAME_AUDIO_START') {
      start(message.frameId)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => { stop(); sendResponse({ ok: false, error: err?.message ?? String(err) }); });
      return true;
    }
    if (message?.type === 'FRAME_AUDIO_STOP') stop();
    return false;
  });

  // Frame opnieuw geladen tijdens een lopende sessie: background hervat dan.
  chrome.runtime.sendMessage({ type: 'FRAME_READY' }).catch(() => { /* ignore */ });
})();
