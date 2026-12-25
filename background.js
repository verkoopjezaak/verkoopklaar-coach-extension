// background.js - Service Worker (Manifest V3)
// Centrale router voor de Verkoopklaar Coach extensie.
//
// MV3-hardening (1.0.18): een service worker kan tussen events worden
// gesuspendeerd, waarna in-memory state verdwijnt. sessionState en tabContexts
// leven daarom in chrome.storage.session (overleeft worker-herstart binnen de
// browsersessie). De keepalive gebruikt chrome.alarms i.p.v. een setInterval
// (die wordt bij suspensie gewist). Zo overleeft de token-refresh + WS_EVENT-
// relay een worker-herstart, de hoofdverdachte voor wegvallende mic-audio.

const DEFAULT_SESSION_STATE = {
  state: 'idle', // 'idle' | 'active' | 'error'
  meetingId: null,
  tabId: null,
  message: null,
};

// ---- Persistente state via chrome.storage.session -------------------------
async function getSessionState() {
  const { sessionState } = await chrome.storage.session.get('sessionState');
  return sessionState ?? { ...DEFAULT_SESSION_STATE };
}
async function setSessionState(next) {
  await chrome.storage.session.set({ sessionState: next });
}
async function getTabContexts() {
  const { tabContexts } = await chrome.storage.session.get('tabContexts');
  return tabContexts ?? {};
}
async function getTabContext(tabId) {
  if (tabId == null) return null;
  const map = await getTabContexts();
  return map[tabId] ?? null;
}
async function setTabContext(tabId, ctx) {
  const map = await getTabContexts();
  map[tabId] = ctx;
  await chrome.storage.session.set({ tabContexts: map });
}
async function deleteTabContext(tabId) {
  const map = await getTabContexts();
  if (map[tabId]) {
    delete map[tabId];
    await chrome.storage.session.set({ tabContexts: map });
  }
}

// ---- Pending start na ontbrekende activeTab-invocatie ----------------------
// Chrome staat chrome.tabCapture.getMediaStreamId({targetTabId}) alleen toe op
// een tab waarvoor de extensie zelf is "aangeroepen" (icoon-klik, sneltoets of
// contextmenu) - een klik op een knop OP DE WEBPAGINA telt daar niet voor mee,
// ook al heeft de extensie host_permissions voor die pagina. Start de coach
// dus rechtstreeks vanaf de web-app (het normale pad, via content-script.js)
// zonder dat het extensie-icoon ooit is aangeklikt, dan weigert Chrome met
// "Extension has not been invoked for the current page (see activeTab
// permission)." Bewaar die mislukte poging hier zodat het enkel OPENEN van de
// popup (dat wél als invocatie telt en meteen activeTab verleent) 'm alsnog
// automatisch hervat, zonder dat de gebruiker nogmaals iets hoeft te starten.
const ACTIVE_TAB_REQUIRED_RE = /activeTab|has not been invoked/i;
async function getPendingStart(tabId) {
  if (tabId == null) return null;
  const { pendingStarts } = await chrome.storage.session.get('pendingStarts');
  return (pendingStarts ?? {})[tabId] ?? null;
}
async function setPendingStart(tabId, payload) {
  if (tabId == null) return;
  const { pendingStarts } = await chrome.storage.session.get('pendingStarts');
  const map = pendingStarts ?? {};
  if (payload) map[tabId] = payload;
  else delete map[tabId];
  await chrome.storage.session.set({ pendingStarts: map });
}

// ---- Toolbar-icoon ---------------------------------------------------------
// Drie states: default (grijs), ready (groen), active (rood).
function setToolbarIcon(variant, tabId) {
  const path = {
    16: `icons/icon-${variant}-16.png`,
    48: `icons/icon-${variant}-48.png`,
    128: `icons/icon-${variant}-128.png`,
  };
  const details = tabId !== undefined ? { path, tabId } : { path };
  chrome.action.setIcon(details).catch(() => { /* ignore */ });
}

// URL-patroon dat ook in manifest.content_scripts.matches staat.
const MEETING_URL_RE = /^https:\/\/(preview|app)\.verkoopjezaak\.nl\/(client\/[^/]+\/(meetings\/(?!new(?:[/?#]|$))[^/?#]+|lead-meeting\/[^/]+\/advisor-join)|gesprek\/[^/?#]+)/;

function urlIsMeetingPage(url) {
  return typeof url === 'string' && MEETING_URL_RE.test(url);
}

// /join verlaten beëindigt de sessie, wisselen van tabblad (?tab=...) niet.
function gesprekSleutel(url) {
  return urlIsMeetingPage(url) ? url.split(/[?#]/)[0].replace(/\/$/, '') : null;
}

// Bij lead-meeting staat het contactmoment in de URL, niet het meeting-id.
function pastBijGesprek(sleutel, meetingId) {
  if (!sleutel || !meetingId) return false;
  const id = sleutel.match(/\/(?:meetings|gesprek)\/([^/]+)(?:\/join)?$/)?.[1];
  return id ? id === meetingId : sleutel.endsWith('/advisor-join');
}

// Starten en stoppen gaan strikt na elkaar. Zo kan een gesprek dat tijdens het
// starten wordt gesloten geen half gestarte sessie achterlaten.
let keten = Promise.resolve();
function naElkaar(fn) {
  const klaar = keten.then(fn);
  keten = klaar.catch(() => { /* de aanroeper handelt de fout af */ });
  return klaar;
}

// Zet het juiste icoon per tab op basis van URL en sessie-status.
async function refreshTabIcon(tabId, url) {
  const s = await getSessionState();
  if (s.state === 'active' && s.tabId === tabId) {
    setToolbarIcon('active', tabId);
    return;
  }
  if (urlIsMeetingPage(url)) {
    setToolbarIcon('ready', tabId);
  } else {
    setToolbarIcon('default', tabId);
  }
}

// Houd alle open tabs bij voor icoon-updates.
// Content-script injecteren op een tab die (na SPA-navigatie) op een meeting-
// pagina staat. Manifest-content_scripts draaien alleen bij een volledige
// paginalaad; navigeert de web-app van dashboard naar advisor-join zonder
// herlaad, dan zou er anders nooit een content-script komen en blijft de popup
// op "Wacht op meeting-context..." hangen. Het script heeft een eigen
// injectie-guard, dus dubbel injecteren is onschadelijk.
async function ensureContentScript(tabId, url) {
  if (!urlIsMeetingPage(url)) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-script.js'],
    });
    return true;
  } catch (err) {
    console.warn('[coach-ext/bg] content-script injecteren mislukt:', err?.message ?? err);
    return false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' || changeInfo.url) {
    void refreshTabIcon(tabId, tab.url);
  }
  // changeInfo.url komt ook bij history.pushState (SPA-routewissel).
  if (changeInfo.url) {
    if (urlIsMeetingPage(changeInfo.url)) {
      void ensureContentScript(tabId, changeInfo.url);
    }
    verlaatGesprek(tabId, gesprekSleutel(changeInfo.url));
  }
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab) return;
    void refreshTabIcon(tabId, tab.url);
  });
});

// ---- Keepalive via chrome.alarms ------------------------------------------
// Het wekken van de worker door de alarm is zelf de keepalive; de handler hoeft
// niets te doen. chrome.alarms overleeft worker-suspensie, setInterval niet.
const KEEPALIVE_ALARM = 'coach-keepalive';
function startKeepAlive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}
function stopKeepAlive() {
  chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => { /* ignore */ });
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) { /* wake = keepalive, geen actie nodig */ }
});

// ---- Offscreen document ----------------------------------------------------
async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (existingContexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Audio-capture voor de Verkoopklaar gesprekscoach via tabCapture en getUserMedia.',
  });
}

// Ruim context op wanneer een tab sluit.
chrome.tabs.onRemoved.addListener((tabId) => verlaatGesprek(tabId, null));

// Ook opruimen als de pagina zelf geen einde meer kon melden. Lees de
// wachtende start binnen dezelfde rij als starten, stoppen en hervatten.
function verlaatGesprek(tabId, nieuweSleutel) {
  if (startBezig?.tabId === tabId && startBezig.sleutel !== nieuweSleutel) startBezig.annuleer();
  void naElkaar(async () => {
    const ctx = await getTabContext(tabId);
    if (ctx && ctx.sleutel !== nieuweSleutel) await deleteTabContext(tabId);
    const pending = await getPendingStart(tabId);
    if (pending && pending.sleutel !== nieuweSleutel) await setPendingStart(tabId, null);
    const s = await getSessionState();
    if (s.tabId === tabId && s.sleutel !== nieuweSleutel) await handleStopSession(true);
  });
}

// ---- Gespreksaudio uit het videogesprek zelf (1.0.29) ----------------------
// Zonder icoon-klik weigert Chrome tabCapture. meet-audio.js levert dan de
// stemmen van de andere deelnemers aan offscreen.js. Alleen het 8x8-frame van
// deze tab antwoordt.
async function startFrameAudio(tabId, frameId) {
  try {
    const reply = await metTijdslimiet(chrome.tabs.sendMessage(tabId, { type: 'FRAME_AUDIO_START', frameId }), 5_000);
    return reply?.ok === true;
  } catch {
    return false;
  }
}

// ---- Message-router --------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Mic-device-voorkeur (1.0.26). Jitsi-label komt via content-script; de
  // handmatige override komt uit de popup (chrome.storage.local). Offscreen
  // kan chrome.storage niet lezen en vraagt het hier op (GET_MIC_DEVICE).
  if (message.type === 'SET_MIC_DEVICE') {
    (async () => {
      await chrome.storage.session.set({
        micDevice: { label: message.label ?? null, deviceId: message.deviceId ?? null },
      });
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (message.type === 'GET_MIC_DEVICE') {
    (async () => {
      const { micDevice } = await chrome.storage.session.get('micDevice');
      const { micOverrideLabel } = await chrome.storage.local.get('micOverrideLabel');
      sendResponse({
        jitsiLabel: micDevice?.label ?? null,
        overrideLabel: typeof micOverrideLabel === 'string' && micOverrideLabel ? micOverrideLabel : null,
      });
    })();
    return true;
  }

  if (message.type === 'SET_CONTEXT') {
    (async () => {
      const tabId = sender.tab?.id;
      const sleutel = gesprekSleutel(sender.tab?.url);
      if (tabId != null && pastBijGesprek(sleutel, message.meetingId)) {
        // Oude foutstand (bv. reconnect_failed) mag een nieuwe meeting niet blokkeren.
        const cur = await getSessionState();
        if (cur.state === 'error') await setSessionState({ ...DEFAULT_SESSION_STATE });
        await setTabContext(tabId, {
          tabId, sleutel,
          coachToken: message.coachToken,
          meetingId: message.meetingId,
          supabaseUrl: message.supabaseUrl,
          nonce: message.nonce,
          updatedAt: Date.now(),
        });
      }
      sendResponse({ ok: true });
    })();
    return true; // async response
  }

  // Popup vraagt om (verse) meeting-context voor een tab: zorg dat het
  // content-script er is en laat dat de pagina om een context-publish vragen.
  if (message.type === 'REQUEST_CONTEXT') {
    (async () => {
      const tabId = message.tabId;
      if (tabId == null) { sendResponse({ ok: false, error: 'tabId ontbreekt' }); return; }
      let url = null;
      try { url = (await chrome.tabs.get(tabId))?.url ?? null; } catch { /* tab weg */ }
      if (!urlIsMeetingPage(url)) { sendResponse({ ok: false, error: 'geen meetingpagina' }); return; }
      const injected = await ensureContentScript(tabId, url);
      let reply = null;
      try {
        reply = await chrome.tabs.sendMessage(tabId, { type: 'REQUEST_CONTEXT' });
      } catch (err) {
        sendResponse({ ok: false, injected, error: err?.message ?? String(err) });
        return;
      }
      sendResponse({ ok: true, injected, handshake: reply?.handshake ?? null });
    })();
    return true;
  }

  if (message.type === 'GET_CONTEXT') {
    (async () => {
      const tabId = message.tabId ?? sender.tab?.id;
      const ctx = await getTabContext(tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      sendResponse({ context: ctx?.sleutel && ctx.sleutel === gesprekSleutel(tab?.url) ? ctx : null });
    })();
    return true;
  }

  if (message.type === 'SESSION_FAILED') {
    (async () => {
      // Offscreen heeft opgegeven na reconnect-falen. Update sessionState zodat
      // de popup 'Fout' toont met Reset-knop in plaats van 'Sessie actief'.
      const cur = await getSessionState();
      const endedTabId = cur.tabId;
      await setSessionState({
        state: 'error',
        meetingId: cur.meetingId,
        tabId: endedTabId,
        message: message.reason || 'Sessie verbroken',
      });
      stopKeepAlive();
      if (endedTabId) {
        chrome.tabs.get(endedTabId, (tab) => {
          if (!chrome.runtime.lastError && tab) void refreshTabIcon(tab.id, tab.url);
        });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'GET_FRESH_CONTEXT') {
    (async () => {
      // Offscreen vraagt bij reconnect om de meest recente kortlevende coach-token.
      const s = await getSessionState();
      const ctx = await getTabContext(s.tabId);
      if (!ctx || ctx.sleutel !== s.sleutel || ctx.meetingId !== s.meetingId) {
        sendResponse({});
        return;
      }
      sendResponse({
        coachToken: ctx?.coachToken ?? null,
        meetingId: ctx?.meetingId ?? s.meetingId,
        supabaseUrl: ctx?.supabaseUrl ?? null,
        nonce: ctx?.nonce ?? null,
      });
    })();
    return true;
  }

  if (message.type === 'WS_EVENT') {
    (async () => {
      // Relay coach-stream events van offscreen naar de meeting-tab.
      const s = await getSessionState();
      if (s.state === 'active' && s.tabId != null) {
        chrome.tabs.sendMessage(s.tabId, {
          type: 'COACH_EXT_WS_EVENT', meetingId: s.meetingId,
          payload: message.payload,
        }).catch(() => { /* content-script kan weg zijn */ });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'FRAME_READY') {
    (async () => {
      const s = await getSessionState();
      if (s.state === 'active' && s.frameId && s.tabId === sender.tab?.id && s.sleutel === gesprekSleutel(sender.tab.url)) {
        await startFrameAudio(s.tabId, s.frameId);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'GET_STATUS') {
    (async () => {
      sendResponse(await getSessionState());
    })();
    return true;
  }

  if (message.type === 'START_SESSION') {
    const { coachToken, meetingId, supabaseUrl, nonce } = message;
    // Leg de afzender vast vóór het wachten. De popup geeft de tab en
    // pagina mee die bij het publiceren van de token zijn opgeslagen.
    const tabId = sender.tab?.id ?? message.initiatorTabId;
    const sleutel = sender.tab ? gesprekSleutel(sender.tab.url) : message.sleutel;
    naElkaar(() => handleStartSession({ coachToken, meetingId, supabaseUrl, nonce, tabId, sleutel }))
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'STOP_SESSION' || message.type === 'CONFERENCE_END' || message.type === 'RESET_SESSION') {
    const tabId = sender.tab?.id;
    const eigen = (s) => tabId == null || (s.tabId === tabId && (!message.meetingId || message.meetingId === s.meetingId));
    if (startBezig && eigen(startBezig)) startBezig.annuleer();
    naElkaar(async () => {
      // Bij een mislukte start is er soms alleen nog een wachtende poging.
      const pending = await getPendingStart(tabId);
      if (pending && eigen(pending)) await setPendingStart(tabId, null);
      const s = await getSessionState();
      if (eigen(s)) await handleStopSession(message.type === 'CONFERENCE_END');
    })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Popup is zojuist geopend (= een echte extensie-invocatie, verleent
  // activeTab voor de huidige tab). Was er een eerdere Start-poging vanaf de
  // webpagina die daarop wachtte, hervat die nu vanzelf.
  if (message.type === 'RESUME_PENDING_START') {
    const tabId = message.tabId;
    naElkaar(async () => {
      const pending = await getPendingStart(tabId);
      if (!pending) return false;
      await setPendingStart(tabId, null);
      try { await controleerTab(tabId, pending.sleutel); } catch { return false; }
      await handleStartSession({ ...pending, tabId });
      chrome.tabs.sendMessage(tabId, { type: 'COACH_EXT_RESUMED' }).catch(() => { /* pagina weg */ });
      return true;
    })
      .then((resumed) => sendResponse({ ok: true, resumed }))
      .catch((err) => sendResponse({ ok: false, resumed: true, error: err.message }));
    return true;
  }

  return false;
});

// Hangt de audiostart (bijvoorbeeld op een microfoonvraag), dan mag dat latere
// starts en stops niet blijven ophouden.
let startBezig = null;
function metTijdslimiet(belofte, ms) {
  let t;
  const op = new Promise((_, nee) => { t = setTimeout(() => nee(new Error('Audio starten duurde te lang')), ms); });
  return Promise.race([belofte, op]).finally(() => clearTimeout(t));
}

async function controleerTab(tabId, sleutel) {
  const tab = await metTijdslimiet(chrome.tabs.get(tabId), 5_000).catch(() => null);
  if (!sleutel || gesprekSleutel(tab?.url) !== sleutel) throw new Error('Het gesprek is niet meer geopend');
}

async function handleStartSession(start) {
  const { tabId, sleutel, meetingId, coachToken, supabaseUrl, nonce } = start;
  if (tabId == null || !pastBijGesprek(sleutel, meetingId)) throw new Error('Geen passende gesprekstab');
  await controleerTab(tabId, sleutel);

  // Een stop mag ook een hangende microfoonvraag of een stil frame afbreken.
  let annuleer;
  const gestopt = new Promise((klaar) => { annuleer = klaar; });
  const afgebroken = () => { throw new Error('Start afgebroken'); };
  startBezig = { tabId, sleutel, meetingId, annuleer };
  const wacht = (belofte) => metTijdslimiet(Promise.race([belofte, gestopt.then(afgebroken)]), 20_000);
  try {
    await handleStopSession();
    await wacht(setPendingStart(tabId, null));
    await wacht(controleerTab(tabId, sleutel));
    let streamId = null;
    try {
      streamId = await wacht(chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }));
      if (!streamId) throw new Error('tabCapture gaf geen stream-ID');
    } catch (err) {
      if (!ACTIVE_TAB_REQUIRED_RE.test(err.message)) throw err;
    }

    await wacht(ensureOffscreenDocument());
    await wacht(controleerTab(tabId, sleutel));
    const frameId = streamId ? null : crypto.randomUUID();
    const antwoord = await wacht(chrome.runtime.sendMessage({
      type: 'START_AUDIO', streamId, frameId, tabId, sleutel, coachToken, meetingId, supabaseUrl, nonce,
    }));
    if (!antwoord?.ok) throw new Error(antwoord?.error || 'Audio starten mislukt');

    if (frameId) await wacht(controleerTab(tabId, sleutel));
    if (frameId && !(await wacht(startFrameAudio(tabId, frameId)))) {
      await wacht(controleerTab(tabId, sleutel));
      await wacht(setPendingStart(tabId, start));
      throw new Error('ACTIVE_TAB_REQUIRED: Klik op het Verkoopklaar Coach-icoon in de werkbalk.');
    }

    await wacht(controleerTab(tabId, sleutel));
    await wacht(setSessionState({ state: 'active', meetingId, tabId, sleutel, message: null, frameId }));
    setToolbarIcon('active', tabId);
    startKeepAlive();
  } catch (err) {
    await sluitAudio(false);
    await setSessionState({ state: 'error', meetingId, tabId, sleutel, message: err.message });
    throw err;
  } finally {
    startBezig = null;
  }
}

async function sluitAudio(einde) {
  stopKeepAlive();
  try {
    await metTijdslimiet(chrome.runtime.sendMessage({ type: einde ? 'CONFERENCE_END_AUDIO' : 'STOP_AUDIO' }), 1500);
  } catch { /* geen antwoord: sluit het document alsnog */ }
  // Ook als START_AUDIO of STOP_AUDIO niet antwoordt, sluit de microfoon.
  await metTijdslimiet(chrome.offscreen.closeDocument(), 1500).catch(() => { /* al dicht */ });
}

async function handleStopSession(einde = false) {
  await sluitAudio(einde);
  const { tabId } = await getSessionState();
  await setSessionState({ ...DEFAULT_SESSION_STATE });
  await setPendingStart(tabId, null);
  if (tabId != null) {
    chrome.tabs.get(tabId, (tab) => {
      if (!chrome.runtime.lastError && tab) void refreshTabIcon(tab.id, tab.url);
    });
  }
}
