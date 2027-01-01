'use strict';

/* =========================================================================
   Telinha Café — compartilhamento de tela/câmera P2P (WebRTC em malha via PeerJS)

   - Cada pessoa tem um ID pessoal aleatório no servidor do PeerJS e conecta
     direto em cada outra (malha).
   - O código da sala é só a "porta" (ID "telinha-sala-CODIGO", formato fixo
     entre versões). Quem segura a porta recebe quem chega e entrega a lista de
     membros; se essa pessoa sai, outra assume sozinha.
     Contrato da porta (não mudar entre versões): quem chega manda metadata
     { room, v, ... } e recebe { t:'welcome', ... } ou { t:'reject', reason, msg }.
   - O host é quem tem a chave da sala (par ECDSA guardado no PC dele). Ele
     prova isso assinando seu ID pessoal; assim pode sair e voltar como host.
   ========================================================================= */

const PeerCtor = window.Peer || (window.peerjs && window.peerjs.Peer);
// No APK do Android a ponte (mobile-shim.js) se identifica; lá não dá pra compartilhar a tela ainda
// nem ser controlado, mas dá pra assistir, usar a câmera e controlar o PC dos outros.
const IS_MOBILE = !!(window.telinha && window.telinha.platform === 'android');
// No Linux ainda não dá pra mostrar ponteiros por cima da tela nem receber controle remoto.
const IS_LINUX = !!(window.telinha && window.telinha.platform === 'linux');
// Wayland: quem mostra a lista de telas e janelas é o próprio sistema, na hora de capturar.
const SYSTEM_PICKER = !!(window.telinha && window.telinha.systemPicker);
const SYSTEM_SOURCE_ID = 'system:picker';

const DOOR_PREFIX = 'telinha-sala-';
const PROTO = 3;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PEOPLE = 6;
const PEER_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 20000;
const HEARTBEAT_MS = 2000;
const DEAD_AFTER_MS = 12000;
const DONATE_URL = 'https://livepix.gg/fatecafe';
const REACTIONS = ['😂', '🔥', '👏', '😮', '❤️', '💀', '👀', '🎉'];

const {
  loadPref, savePref, loadJsonPref, saveJsonPref,
  getClientId, cleanName, cleanAvatar, cmpVersion,
  SCANCODES, charToKeys,
  DEFAULT_ICE, BLOCKED_HELP, ANSWER_ICE_DELAY_MS,
  flipFirst, iceFlag, answerWaits, cleanTurn,
  cleanSignalServer, formatSignalServer, buildPeerOptions, backoffDelay,
  collectPcStats, UploadHealthMonitor, runNetworkDiagnostic,
  splitChatLinks, isValidChatImage, gpuSlots, preferCpuH264,
} = window.TelinhaLib;

// Quem bate primeiro numa conexão nova faz diferença: alguns roteadores/CGNAT trocam a porta de
// saída quando recebem um pacote antes de ter mandado algum, e aí a conexão direta nunca fecha.
// Quem tem esse roteador precisa mandar o primeiro pacote. Normalmente quem RESPONDE bate primeiro
// (recebe tudo antes); se quem pede manda ice 'o', quem responde espera ANSWER_ICE_DELAY_MS.
// O app tenta uma ordem, se não abrir tenta a outra, e lembra qual funcionou com cada pessoa.
(() => {
  const proto = RTCPeerConnection.prototype;
  const setRemote = proto.setRemoteDescription;
  const addCandidate = proto.addIceCandidate;
  proto.setRemoteDescription = function (desc, ...rest) {
    if (desc && desc.type === 'offer' && !this.__answeredAt) this.__answeredAt = performance.now();
    return setRemote.call(this, desc, ...rest);
  };
  proto.addIceCandidate = function (...args) {
    // __iceWait é marcado logo depois de responder (no mesmo passo); por isso decide num microtask.
    return Promise.resolve().then(() => {
      const wait = this.__iceWait && this.__answeredAt ? this.__answeredAt + ANSWER_ICE_DELAY_MS - performance.now() : 0;
      if (wait <= 0) return addCandidate.apply(this, args);
      return new Promise((r) => setTimeout(r, wait)).then(() => {
        if (this.signalingState === 'closed') return undefined;
        return addCandidate.apply(this, args);
      });
    });
  };
})();

async function checkForUpdates(manual = false) {
  if (!telinha.checkUpdate) return;
  const res = await telinha.checkUpdate();
  if (!res || !res.ok) {
    if (manual) toast('Não consegui verificar atualizações agora.', 'error');
    return;
  }
  if (!res.hasUpdate) {
    if (manual) toast(`Você já está na última versão (v${res.current})!`);
    return;
  }
  const box = $('#updateBanner');
  if (box) {
    box.innerHTML = '';
    box.classList.remove('hidden');
    const row = document.createElement('div');
    row.className = 'update-row';
    const msg = document.createElement('span');
    msg.className = 'update-msg';
    msg.textContent = `Nova versão v${res.latest} disponível!`;
    const btn = document.createElement('button');
    btn.className = 'btn primary small';
    btn.textContent = res.canAutoInstall ? 'Atualizar agora' : 'Baixar';
    const bar = document.createElement('div');
    bar.className = 'update-bar hidden';
    bar.innerHTML = '<i></i>';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      if (res.canAutoInstall) {
        bar.classList.remove('hidden');
        msg.textContent = 'Baixando atualização… 0%';
      }
      const r = await telinha.installUpdate(res);
      if (!r || !r.ok) {
        btn.disabled = false;
        bar.classList.add('hidden');
        msg.textContent = `Nova versão v${res.latest} disponível!`;
        toast((r && r.error) || 'Não deu pra baixar automaticamente. Abrindo página de download.', 'error');
        openExternalUrl(res.releaseUrl);
      } else if (r.openedBrowser) {
        btn.disabled = false;
      }
    });
    row.append(msg, btn);
    box.append(row, bar);
  }
  if (manual) toast(`Nova versão v${res.latest} disponível! Veja o aviso na tela inicial.`);
}

// Ordem pra tentar primeiro com alguém novo: a que já precisou funcionar na minha rede.
function firstGuess(p) {
  return (p && p.first) || state.iceHint || 'them';
}
function learnFirst(first) {
  if (state.iceHint === first) return;
  state.iceHint = first;
  savePref('iceFirst', first);
}
function markAnswer(pc, wait) {
  if (pc) pc.__iceWait = wait;
}

const QUALITY = {
  '720p30':  { label: '720p · 30 fps',               w: 1280, h: 720,  fps: 30, kbps: 2500 },
  '1080p30': { label: '1080p · 30 fps',              w: 1920, h: 1080, fps: 30, kbps: 4500 },
  '1080p60': { label: '1080p · 60 fps',              w: 1920, h: 1080, fps: 60, kbps: 8000 },
  'max60':   { label: 'Máxima (até 1440p) · 60 fps', w: 2560, h: 1440, fps: 60, kbps: 12000 },
};
const CAMERA_KBPS = 1500;
const AUDIO_KBPS = 160;
const MAX_KBPS = Math.max(...Object.values(QUALITY).map((q) => q.kbps));

const $ = (sel) => document.querySelector(sel);

const state = {
  appVersion: '0.0.0',
  portable: false,
  menuEntry: null,             // Linux: { available, installed } do atalho no menu de aplicativos
  name: '',
  avatar: loadPref('avatar', ''),
  clientId: getClientId(),
  iceHint: ['me', 'them'].includes(loadPref('iceFirst', '')) ? loadPref('iceFirst', '') : null,
  code: '',
  peer: null,                  // peer pessoal
  myId: '',
  leaving: false,
  inRoom: false,               // true depois de entrar de fato (antes disso não participa da eleição da porta)
  room: null,                  // { hostPub, settings:{locked, onlyHost}, blocked:[clientId], banned:[{clientId,name}], turn, ver }
  amHost: false,
  hostSig: null,
  door: { peer: null, owner: null, claiming: false, ownerLostAt: 0 },
  peers: new Map(),            // id -> ver registerConn
  local: { screen: null, camera: null },
  screenSel: null,             // { sourceId, audioMode, appTarget, audioOn }
  sa: null,                    // áudio da tela: { ctx, dest, node, loopSrc, loopTrack }
  hidden: new Set(),           // "peerId:kind" que eu tirei da tela
  gone: new Map(),             // id -> quando saiu (não reconectar por fofoca desatualizada)
  annotAllow: loadPref('annotAllow', '1') === '1',
  ctrlAllow: loadPref('ctrlAllow', '1') === '1',
  ptrColor: loadPref('ptrColor', ''),
  drawColor: loadPref('drawColor', ''),
  drawSize: Number(loadPref('drawSize', '1')) || 1,
  drawTool: 'pen',             // 'pen' | 'arrow' | 'circle' | 'rect' | 'eraser'
  drawPin: false,              // false = temporário (some sozinho), true = Modo Desenho Real (fixo)
  drawHistory: [],             // [{ ownerId, id }] para Ctrl+Z / Desfazer
  unreadCount: 0,
  // Controle remoto. Como dono da tela: granted (quem controla) e pending (pedidos na fila).
  // Como quem assiste: asking (pedi e estou esperando) e controlling (estou controlando).
  ctrl: { granted: null, pending: [], asking: null, controlling: null, cooldown: new Map() },
  quality: loadPref('quality', '1080p60'),
  cameraId: loadPref('cameraId', ''),
  turn: loadJsonPref('turn', null, cleanTurn),
  signalServer: loadJsonPref('signalServer', null, cleanSignalServer),
  reconnectAttempt: 0,
  reconnectTimer: null,
  statsPrev: new WeakMap(),
  uploadMonitor: new UploadHealthMonitor(),
  lastTelemetry: [],
  focusKey: null,
  knownAtJoin: new Set(),
  heartbeat: null,
  join: null,
  sounds: loadPref('sounds', '1') === '1',
  overlayReactions: loadPref('overlayReactions', '1') === '1',
  theme: loadPref('theme', 'cafe'),
  screenPaused: false,
  pausedTrack: null,
  liveVideoTrack: null,
  hidePreview: loadPref('hidePreview', '0') === '1',
  lastReact: 0,
};

const tiles = new Map();       // key -> { key, el, video, kind, local, peerId, stream, lastFrames, layer }
const volumes = new Map();     // peerId -> volume

/* ---------------------------------------------------------------- util */

function iceServers() {
  const list = [...DEFAULT_ICE];
  if (state.turn) list.push(state.turn);
  const roomTurn = state.room && state.room.turn;
  if (roomTurn && (!state.turn || roomTurn.urls !== state.turn.urls)) list.push(roomTurn);
  return list;
}

function genCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

const PALETTE = ['#d4a373', '#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#0a84ff', '#bf5af2', '#ffffff', '#111111'];
const isHex = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const myPtrColor = () => (isHex(state.ptrColor) ? state.ptrColor : colorFor(state.name || '?'));
const myDrawColor = () => (isHex(state.drawColor) ? state.drawColor : colorFor(state.name || '?'));

function colorFor(name) {
  const palette = ['#C8894F', '#A2564C', '#6E8F5E', '#B5754C', '#8B6A9E', '#4F8A8B', '#C0705C', '#7C8FB0'];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

function avatarNode(name, avatar, extraClass = '') {
  const el = document.createElement('span');
  el.className = 'avatar ' + extraClass;
  if (avatar) {
    const img = new Image();
    img.src = avatar;
    img.alt = '';
    el.appendChild(img);
  } else {
    el.style.background = colorFor(name);
    el.textContent = name.charAt(0).toUpperCase();
  }
  return el;
}

function timeNow() {
  return new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3000);
}

async function withBusy(btn, label, fn) {
  if (btn.classList.contains('busy')) return;
  const span = btn.querySelector('span');
  const prev = span.textContent;
  btn.classList.add('busy');
  span.textContent = label;
  try {
    await fn();
  } finally {
    btn.classList.remove('busy');
    if (span.textContent === label) span.textContent = prev;
    updateControls();
  }
}

function describePeerError(e) {
  switch (e && e.type) {
    case 'unavailable-id': return 'Esse código já está em uso.';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed': return 'Sem conexão com o servidor de salas. Verifique sua internet.';
    case 'timeout': return 'O servidor de salas demorou pra responder. Tente de novo.';
    case 'browser-incompatible': return 'WebRTC indisponível.';
    default: return (e && e.message) || 'Erro desconhecido.';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- sons */

let sfxCtx = null;
function beep(kind) {
  if (!state.sounds) return;
  try {
    sfxCtx = sfxCtx || new AudioContext();
    const notes = { join: [523, 784], leave: [659, 440], chat: [880], react: [990] }[kind] || [660];
    let t = sfxCtx.currentTime;
    for (const f of notes) {
      const o = sfxCtx.createOscillator();
      const g = sfxCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.12, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      o.connect(g).connect(sfxCtx.destination);
      o.start(t);
      o.stop(t + 0.17);
      t += 0.11;
    }
  } catch {}
}

/* ---------------------------------------------------------------- chave do host */

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

function pubOnly(jwk) {
  return jwk && { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}
function samePub(a, b) {
  return !!(a && b && a.x === b.x && a.y === b.y);
}

async function genHostKeys() {
  const kp = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  return {
    priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
    pub: pubOnly(await crypto.subtle.exportKey('jwk', kp.publicKey)),
  };
}

async function signHost(privJwk, code, peerId) {
  const key = await crypto.subtle.importKey('jwk', privJwk, ECDSA, false, ['sign']);
  return b64(await crypto.subtle.sign(SIGN, key, new TextEncoder().encode(`${code}|${peerId}`)));
}

async function verifyHost(pubJwk, code, peerId, sig) {
  try {
    if (!pubJwk || typeof sig !== 'string') return false;
    const key = await crypto.subtle.importKey('jwk', pubOnly(pubJwk), ECDSA, false, ['verify']);
    return await crypto.subtle.verify(SIGN, key, unb64(sig), new TextEncoder().encode(`${code}|${peerId}`));
  } catch {
    return false;
  }
}

function getHostKeys() {
  try { return JSON.parse(loadPref('hostKeys', '{}')) || {}; } catch { return {}; }
}
function hostKeyFor(code) {
  return getHostKeys()[code] || null;
}
function saveHostKey(code, keys) {
  const all = getHostKeys();
  all[code] = { ...keys, t: Date.now() };
  // Guarda só as 10 salas mais recentes.
  const trimmed = Object.fromEntries(Object.entries(all).sort((a, b) => b[1].t - a[1].t).slice(0, 10));
  savePref('hostKeys', JSON.stringify(trimmed));
}
function touchHostKey(code) {
  const k = hostKeyFor(code);
  if (k) saveHostKey(code, { priv: k.priv, pub: k.pub });
}

/* ---------------------------------------------------------------- estado da sala (regras do host) */

function freshRoom(hostPub) {
  return { hostPub: pubOnly(hostPub), settings: { locked: false, onlyHost: false }, blocked: [], banned: [], turn: null, ver: 1 };
}

function sanitizeRoom(r, keepPub) {
  r = r && typeof r === 'object' ? r : {};
  const s = r.settings || {};
  return {
    hostPub: keepPub || pubOnly(r.hostPub),
    settings: { locked: !!s.locked, onlyHost: !!s.onlyHost },
    blocked: (Array.isArray(r.blocked) ? r.blocked : []).filter((x) => typeof x === 'string').slice(0, 50),
    banned: (Array.isArray(r.banned) ? r.banned : [])
      .filter((b) => b && typeof b.clientId === 'string')
      .map((b) => ({ clientId: b.clientId, name: cleanName(b.name) }))
      .slice(0, 50),
    turn: cleanTurn(r.turn),
    ver: Number(r.ver) || 1,
  };
}

function isBanned(clientId) {
  return !!(state.room && state.room.banned.some((b) => b.clientId === clientId));
}

function canShare(clientId, isHost) {
  if (isHost) return true;
  if (!state.room) return true;
  if (state.room.settings.onlyHost) return false;
  return !state.room.blocked.includes(clientId);
}
const canShareMe = () => canShare(state.clientId, state.amHost);
const canSharePeer = (p) => canShare(p.clientId, p.isHost);

// Só o host chama isto.
function updateRoom(mutate) {
  if (!state.amHost) return;
  const r = sanitizeRoom(JSON.parse(JSON.stringify(state.room)), state.room.hostPub);
  mutate(r);
  r.ver = state.room.ver + 1;
  state.room = r;
  broadcast({ t: 'room', room: r });
  applyRoomEffects();
}

function applyRoomEffects() {
  // A porta também: senão um TURN salvo com a sala aberta não vale pra quem ainda vai entrar.
  for (const peer of [state.peer, state.door.peer]) {
    if (peer) peer.options.config = { ...(peer.options.config || {}), iceServers: iceServers() };
  }
  // Eu fui bloqueado? Para o que estiver transmitindo.
  if (!canShareMe() && (state.local.screen || state.local.camera)) {
    stopScreen();
    stopCamera();
    toast('O host desativou seu compartilhamento nesta sala.', 'error');
  }
  // Recusa o vídeo de quem não pode compartilhar.
  for (const p of state.peers.values()) {
    if (!canSharePeer(p)) for (const kind of Object.keys(p.in)) closeIncoming(p, kind);
  }
  $('#lockBadge').classList.toggle('hidden', !state.room.settings.locked);
  updateControls();
  updatePeopleUI();
  if (!$('#settings').classList.contains('hidden')) renderSettings();
}

/* ---------------------------------------------------------------- tela inicial */

function setHomeStatus(msg, isError = false) {
  const el = $('#homeStatus');
  el.textContent = msg || '';
  el.classList.toggle('error', !!isError);
}

function setBusy(busy, msg) {
  $('#createBtn').disabled = busy;
  $('#joinBtn').disabled = busy;
  document.querySelectorAll('.recent-btn').forEach((b) => (b.disabled = busy));
  if (busy) setHomeStatus(msg);
}

function requireName() {
  const raw = $('#nameInput').value.trim();
  if (!raw) {
    setHomeStatus('Digite seu nome primeiro.', true);
    $('#nameInput').focus();
    return false;
  }
  state.name = cleanName(raw);
  savePref('name', state.name);
  return true;
}

function renderHomeAvatar() {
  const box = $('#avatarPreview');
  const fresh = avatarNode(cleanName($('#nameInput').value || '?'), state.avatar, 'xl');
  fresh.id = 'avatarPreview';
  box.replaceWith(fresh);
  $('#avatarRemove').classList.toggle('hidden', !state.avatar);
}

function renderRecentRooms() {
  const box = $('#recentRooms');
  const recent = Object.entries(getHostKeys())
    .filter(([, k]) => Date.now() - k.t < 7 * 24 * 3600 * 1000)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, 3);
  box.innerHTML = '';
  box.classList.toggle('hidden', !recent.length);
  if (!recent.length) return;
  const title = document.createElement('div');
  title.className = 'recent-title';
  title.textContent = 'Suas salas (você é o host)';
  box.appendChild(title);
  for (const [code] of recent) {
    const b = document.createElement('button');
    b.className = 'recent-btn';
    b.innerHTML = `<span>Voltar pra sala <b></b></span><span class="muted">entrar →</span>`;
    b.querySelector('b').textContent = code;
    b.addEventListener('click', () => {
      $('#codeInput').value = code;
      joinRoom();
    });
    box.appendChild(b);
  }
}

async function fileToAvatar(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('Não consegui abrir essa imagem.'));
      i.src = url;
    });
    const size = 128;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function pickAvatar() {
  const input = $('#avatarFile');
  input.value = '';
  const file = await new Promise((resolve) => {
    input.onchange = () => resolve(input.files[0] || null);
    input.click();
  });
  if (!file) return null;
  try {
    return await fileToAvatar(file);
  } catch (e) {
    toast(e.message, 'error');
    return null;
  }
}

function setAvatar(dataUrl) {
  state.avatar = cleanAvatar(dataUrl);
  savePref('avatar', state.avatar);
  renderHomeAvatar();
  if (state.peer) {
    broadcast({ t: 'profile', name: state.name, avatar: state.avatar });
    updatePeopleUI();
  }
}

/* ---------------------------------------------------------------- sessão */

function openPeer(id) {
  return new Promise((resolve, reject) => {
    const opts = buildPeerOptions(iceServers(), state.signalServer);
    const peer = id ? new PeerCtor(id, opts) : new PeerCtor(opts);
    const timer = setTimeout(() => {
      cleanup();
      peer.destroy();
      reject(Object.assign(new Error('timeout'), { type: 'timeout' }));
    }, PEER_TIMEOUT_MS);
    const onOpen = () => { cleanup(); resolve(peer); };
    const onErr = (e) => { cleanup(); peer.destroy(); reject(e); };
    function cleanup() {
      clearTimeout(timer);
      peer.off('open', onOpen);
      peer.off('error', onErr);
    }
    peer.on('open', onOpen);
    peer.on('error', onErr);
  });
}

function schedulePeerReconnect(peer) {
  if (state.leaving || state.peer !== peer || peer.destroyed || !peer.disconnected) return;
  if (state.reconnectTimer) return;
  const delay = backoffDelay(state.reconnectAttempt, 1500, 15000);
  state.reconnectAttempt += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.leaving || state.peer !== peer || peer.destroyed || !peer.disconnected) return;
    try { peer.reconnect(); } catch {}
    // Se continuar desconectado, agenda nova tentativa com backoff.
    setTimeout(() => {
      if (state.peer === peer && !peer.destroyed && peer.disconnected) schedulePeerReconnect(peer);
    }, 3500);
  }, delay);
}

function startSession(peer, code) {
  state.peer = peer;
  state.myId = peer.id;
  state.code = code;
  state.leaving = false;
  state.inRoom = false;
  state.amHost = false;
  state.hostSig = null;
  state.room = null;
  state.reconnectAttempt = 0;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.uploadMonitor.reset();
  state.lastTelemetry = [];
  state.door = { peer: null, owner: null, claiming: false, ownerLostAt: Date.now() };
  state.knownAtJoin.clear();
  state.hidden.clear();
  state.gone.clear();

  peer.on('connection', onIncomingConnection);
  peer.on('call', onIncomingCall);
  peer.on('open', () => {
    if (state.peer !== peer) return;
    state.reconnectAttempt = 0;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  });
  peer.on('disconnected', () => {
    // Caiu só o servidor de salas; as conexões P2P continuam enquanto reconecta com backoff.
    if (state.leaving || state.peer !== peer) return;
    schedulePeerReconnect(peer);
  });
  peer.on('error', (e) => {
    if (state.peer !== peer) return;
    if (state.join) {
      const isDoor = e.type === 'peer-unavailable' && String(e.message).includes(DOOR_PREFIX + state.code);
      state.join.reject(isDoor
        ? Object.assign(new Error('Sala não encontrada. Confira o código.'), { code: 'no-room' })
        : new Error(describePeerError(e)));
      return;
    }
    if (e.type !== 'peer-unavailable') console.warn('peer error', e.type, e);
  });

  state.heartbeat = setInterval(heartbeat, HEARTBEAT_MS);
}

function endSession() {
  clearInterval(state.heartbeat);
  state.heartbeat = null;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectAttempt = 0;
  state.uploadMonitor.reset();
  state.lastTelemetry = [];
  releaseDoor();
  for (const id of [...state.peers.keys()]) removePeer(id, true);
  if (state.peer) {
    try { state.peer.destroy(); } catch {}
  }
  state.peer = null;
}

async function becomeHost(keys) {
  state.amHost = true;
  if (!state.hostSig) state.hostSig = await signHost(keys.priv, state.code, state.myId);
  touchHostKey(state.code);
}

async function createRoom() {
  if (!requireName()) return;
  setBusy(true, 'Criando sala…');
  try {
    const keys = await genHostKeys();
    const peer = await openPeer();
    startSession(peer, genCode());
    state.room = freshRoom(keys.pub);
    if (state.turn) state.room.turn = state.turn;
    let ok = false;
    for (let i = 0; i < 5 && !ok; i++) {
      if (i > 0) state.code = genCode();
      try {
        await claimDoor();
        ok = true;
      } catch (e) {
        if (e.type !== 'unavailable-id') throw e;
      }
    }
    if (!ok) throw new Error('Não consegui gerar um código livre.');
    saveHostKey(state.code, keys);
    await becomeHost(keys);
    enterRoom(`Sala criada. Passe o código ${state.code} pros amigos.`);
  } catch (e) {
    endSession();
    setHomeStatus(describePeerError(e), true);
  } finally {
    setBusy(false);
  }
}

async function joinRoom() {
  if (!requireName()) return;
  const code = $('#codeInput').value.trim().toUpperCase();
  if (code.length !== 6) {
    setHomeStatus('O código tem 6 caracteres.', true);
    return;
  }
  savePref('lastCode', code);
  setBusy(true, 'Entrando na sala…');
  try {
    const peer = await openPeer();
    startSession(peer, code);
    const keys = hostKeyFor(code);
    let message = 'Você entrou na sala.';
    try {
      await doorJoinChecked(keys);
    } catch (e) {
      if (e.code !== 'no-room') throw e;
      let reopened = false;
      if (keys) {
        // Sala vazia e eu sou o host: reabre com o mesmo código.
        setHomeStatus('Reabrindo a sala…');
        state.room = freshRoom(keys.pub);
        if (state.turn) state.room.turn = state.turn;
        try {
          await claimDoor();
          reopened = true;
          message = `Sala ${code} reaberta. Os amigos já podem entrar de novo.`;
        } catch (claimErr) {
          if (claimErr.type !== 'unavailable-id') throw claimErr;
          state.room = null; // alguém segura a porta: a sala existe
        }
      }
      if (!reopened) {
        // Pode ser a porta trocando de dono; tenta de novo antes de desistir.
        setHomeStatus('Procurando a sala…');
        await sleep(2500);
        await doorJoinChecked(keys);
      }
    }
    if (keys && samePub(keys.pub, state.room.hostPub)) {
      await becomeHost(keys);
      if (message === 'Você entrou na sala.') message = 'Você voltou pra sala como host.';
    }
    enterRoom(message);
  } catch (e) {
    endSession();
    setHomeStatus(describePeerError(e), true);
  } finally {
    if (state.join) clearTimeout(state.join.timer);
    state.join = null;
    setBusy(false);
  }
}

// A porta da sala existe? Tenta pegar o código dela por um instante: se já estiver ocupado,
// alguém está segurando (a sala existe); se conseguir, solta na hora (a sala não existe).
async function doorExists() {
  try {
    const probe = await openPeer(DOOR_PREFIX + state.code);
    probe.destroy();
    return false;
  } catch (e) {
    if (e.type === 'unavailable-id') return true;
    throw e;
  }
}

// doorJoin + diagnóstico: diferencia "sala não existe" de "a rede bloqueou a conexão".
// Tenta na ordem que costuma funcionar na minha rede; se a porta não abrir, tenta na outra.
async function doorJoinChecked(keys) {
  const first = state.iceHint || 'them';
  try {
    return await doorJoin(keys, first, first === 'me' ? 7000 : 4500);
  } catch (e) {
    if (e.code !== 'no-open') throw e;
  }
  setHomeStatus('Tentando outro caminho…');
  try {
    await doorJoin(keys, flipFirst(first), 8000);
    learnFirst(flipFirst(first));
  } catch (e) {
    if (e.code !== 'no-open') throw e;
    setHomeStatus('Conferindo a sala…');
    if (await doorExists()) {
      throw Object.assign(new Error(`A sala ${state.code} existe, mas a sua rede e a de quem está nela não conseguiram se conectar (bloqueio do provedor). ${BLOCKED_HELP}`), { code: 'blocked' });
    }
    throw Object.assign(new Error('Sala não encontrada. Confira o código.'), { code: 'no-room' });
  }
}

// Bate na porta da sala e recebe a lista de membros + regras.
function doorJoin(keys, first, openMs) {
  return new Promise(async (resolve, reject) => {
    const hostSig = keys ? await signHost(keys.priv, state.code, state.myId) : undefined;
    state.hostSig = hostSig || null;
    const conn = state.peer.connect(DOOR_PREFIX + state.code, {
      reliable: true,
      serialization: 'json',
      metadata: { room: state.code, v: PROTO, version: state.appVersion, clientId: state.clientId, hostSig, ice: iceFlag(first) },
    });
    // A conexão com a porta não abriu: ou a sala não existe, ou a rede bloqueou. Quem chamou confere qual foi.
    const noOpen = () => Object.assign(new Error('A conexão com a sala não abriu.'), { code: 'no-open' });
    const openTimer = setTimeout(() => done(reject, noOpen()), openMs);
    const done = (fn, arg) => {
      if (!state.join || state.join.conn !== conn) return;
      clearTimeout(state.join.timer);
      clearTimeout(openTimer);
      state.join = null;
      setTimeout(() => { try { conn.close(); } catch {} }, 500);
      fn(arg);
    };
    state.join = {
      conn,
      reject: (e) => done(reject, e),
      timer: setTimeout(() => done(reject, new Error('A sala não respondeu. Tente de novo.')), PEER_TIMEOUT_MS),
    };
    conn.on('open', () => clearTimeout(openTimer));
    conn.on('data', (d) => {
      if (!d || typeof d !== 'object') return;
      if (d.t === 'welcome') {
        state.room = sanitizeRoom(d.room);
        // Se a chave bate com a da sala, eu sou o host (antes de conectar, pro hello já ir assinado).
        if (keys && samePub(keys.pub, state.room.hostPub)) state.amHost = true;
        state.door.owner = typeof d.doorOwner === 'string' ? d.doorOwner : null;
        state.peer.options.config = { ...(state.peer.options.config || {}), iceServers: iceServers() };
        for (const m of Array.isArray(d.members) ? d.members : []) {
          if (m && typeof m.id === 'string') {
            state.knownAtJoin.add(m.id);
            // Quem segura a porta está na mesma rede dela: começa pela ordem que abriu a porta.
            connectTo(m.id, typeof m.name === 'string' ? cleanName(m.name) : null, false, m.id === d.doorOwner ? first : undefined);
          }
        }
        done(resolve);
      } else if (d.t === 'reject') {
        let msg = {
          full: `A sala está cheia (máximo ${MAX_PEOPLE} pessoas).`,
          locked: 'O host trancou a sala. Ninguém novo pode entrar agora.',
          banned: 'Você foi removido dessa sala pelo host.',
        }[d.reason];
        if (d.reason === 'version') {
          msg = Number(d.proto) > PROTO
            ? `A sala está numa versão mais nova do Telinha Café (${d.version || '?'}). A sua é ${state.appVersion}: atualize pra entrar.`
            : `Quem está na sala usa uma versão mais antiga do Telinha Café (${d.version || '?'}). A sua é ${state.appVersion}: peça pra atualizarem.`;
        }
        done(reject, new Error(msg || (typeof d.msg === 'string' ? d.msg.slice(0, 200) : 'Entrada recusada.')));
      }
    });
  });
}

/* ---------------------------------------------------------------- porta da sala */

async function claimDoor() {
  if (state.door.peer || state.door.claiming) return;
  state.door.claiming = true;
  try {
    const door = await openPeer(DOOR_PREFIX + state.code);
    if (!state.peer || state.leaving) { door.destroy(); return; }
    state.door.peer = door;
    state.door.owner = state.myId;
    door.on('connection', onDoorConnection);
    door.on('disconnected', () => {
      setTimeout(() => {
        if (state.door.peer === door && !door.destroyed && door.disconnected) door.reconnect();
      }, 2000);
    });
    door.on('error', (e) => {
      if (e.type === 'unavailable-id' && state.door.peer === door) releaseDoor();
    });
    door.on('close', () => { if (state.door.peer === door) releaseDoor(); });
    broadcast({ t: 'door' });
  } finally {
    state.door.claiming = false;
  }
}

function releaseDoor() {
  const door = state.door.peer;
  state.door.peer = null;
  if (state.door.owner === state.myId) {
    state.door.owner = null;
    state.door.ownerLostAt = Date.now();
  }
  if (door) { try { door.destroy(); } catch {} }
}

function onDoorConnection(conn) {
  const md = conn.metadata || {};
  if (md.room !== state.code || !state.room) {
    conn.close();
    return;
  }
  markAnswer(conn.peerConnection, answerWaits(md, null));
  conn.on('open', async () => {
    const room = state.room;
    if (!room) return conn.close();
    if (md.v !== PROTO) {
      conn.send({
        t: 'reject', reason: 'version', proto: PROTO, version: state.appVersion,
        msg: `Versão diferente do Telinha Café: a sala usa a ${state.appVersion}. Atualize pra entrar.`,
      });
      setTimeout(() => { try { conn.close(); } catch {} }, 3000);
      return;
    }
    const hostComing = !!md.hostSig && await verifyHost(room.hostPub, state.code, conn.peer, md.hostSig);
    const members = [
      { id: state.myId, name: state.name },
      ...[...state.peers.values()].filter((p) => p.helloed).map((p) => ({ id: p.id, name: p.name })),
    ];
    let reason = null;
    if (!hostComing) {
      if (isBanned(md.clientId)) reason = 'banned';
      else if (room.settings.locked) reason = 'locked';
      else if (members.length >= MAX_PEOPLE) reason = 'full';
    }
    conn.send(reason ? { t: 'reject', reason } : { t: 'welcome', room, doorOwner: state.myId, members });
    setTimeout(() => { try { conn.close(); } catch {} }, 3000);
  });
}

// Se ninguém está segurando a porta, o membro com menor ID assume (os outros esperam um pouco).
function doorCheck() {
  if (!state.peer || !state.inRoom || state.leaving || state.door.peer || state.door.claiming) return;
  const owner = state.door.owner;
  if (owner && (owner === state.myId || state.peers.has(owner))) return;
  if (owner) {
    state.door.owner = null;
    state.door.ownerLostAt = Date.now();
  }
  const candidates = [state.myId, ...[...state.peers.values()].filter((p) => p.helloed && p.ready).map((p) => p.id)].sort();
  const myTurn = candidates[0] === state.myId;
  if (!myTurn && Date.now() - state.door.ownerLostAt < 12000) return;
  claimDoor().catch(() => {});
}

/* ---------------------------------------------------------------- malha */

function heartbeat() {
  const now = Date.now();
  for (const p of [...state.peers.values()]) {
    if (p.ready && now - p.lastSeen > DEAD_AFTER_MS) {
      removePeer(p.id);
      continue;
    }
    // Se a conexão travou por mais de 6s, tenta recuperar silenciosamente (ICE restart / reconexão).
    if (p.ready && now - p.lastSeen > 6000 && !p.recovering) {
      p.recovering = true;
      for (const kind of ['screen', 'camera']) {
        const pc = p.out[kind] && p.out[kind].peerConnection;
        if (pc && typeof pc.restartIce === 'function') { try { pc.restartIce(); } catch {} }
      }
      if (state.peer && !state.peer.disconnected && state.myId < p.id) {
        connectTo(p.id, p.name, true, p.first, false);
      }
    } else if (p.ready && now - p.lastSeen <= 4000) {
      p.recovering = false;
    }
    if (!p.ready && now - p.createdAt > CONNECT_TIMEOUT_MS) {
      if (p.outgoing && !state.leaving) {
        addSystem(`Não consegui conectar com ${p.name && p.name !== '…' ? p.name : 'uma pessoa da sala'}. A rede de um de vocês está bloqueando a conexão direta. ${BLOCKED_HELP}`);
      }
      removePeer(p.id, true);
      continue;
    }
    if (p.ready) send(p, { t: 'ping', ts: now });
  }
  // A cada ~6s, conta pros outros quem eu conheço (pega quem entrou ao mesmo tempo).
  state.beat = (state.beat || 0) + 1;
  if (state.inRoom && state.beat % 3 === 0) for (const p of state.peers.values()) if (p.helloed) send(p, peersMsg(p.id));
  doorCheck();
  pollTelemetry();
}

let telemetryBusy = false;
async function pollTelemetry() {
  if (!state.inRoom || state.leaving || telemetryBusy) return;
  telemetryBusy = true;
  try {
    const rows = [];
    const outScreen = [];
    for (const p of state.peers.values()) {
      for (const kind of ['screen', 'camera']) {
        for (const dir of ['out', 'in']) {
          const call = p[dir] && p[dir][kind];
          const pc = call && call.peerConnection;
          if (!pc) continue;
          const st = await collectPcStats(pc, state.statsPrev.get(pc));
          if (!st) continue;
          state.statsPrev.set(pc, st.snapshot);
          rows.push({ peer: p.name, kind, dir, ...st });
          if (dir === 'out' && kind === 'screen') outScreen.push(st);
        }
      }
    }
    state.lastTelemetry = rows;
    const alert = state.uploadMonitor.sample(outScreen);
    if (alert && (state.quality === '1080p60' || state.quality === 'max60')) {
      toast(`Seu upload está no limite (~${alert.avgKbps} kbps). Se travar pros amigos, tente baixar a qualidade no seletor lá em cima.`);
    }
    const telBox = document.getElementById('telemetryLive');
    if (telBox && !$('#settings').classList.contains('hidden')) renderTelemetryTable(telBox);
  } finally {
    telemetryBusy = false;
  }
}

function renderTelemetryTable(el) {
  el.innerHTML = '';
  if (!state.lastTelemetry.length) {
    const p = document.createElement('small');
    p.className = 'muted';
    p.textContent = 'Nenhum vídeo ativo no momento.';
    el.appendChild(p);
    return;
  }
  for (const r of state.lastTelemetry) {
    const line = document.createElement('div');
    line.className = 'tel-row';
    const arrow = r.dir === 'out' ? '↑' : '↓';
    const what = r.kind === 'screen' ? 'tela' : 'câm';
    const res = r.height ? `${r.height}p${r.fps ? '@' + r.fps : ''}` : '';
    const bits = [
      `${arrow} ${r.peer} (${what})`,
      res,
      r.kbps ? `${r.kbps} kbps` : '',
      r.encoder ? `${r.codec} na ${r.encoder}` : r.codec,
      r.lossPct > 0 ? `perda ${r.lossPct}%` : '',
      r.rttMs != null ? `${r.rttMs} ms` : '',
      r.route,
      r.limitedBy !== 'none' ? `limite: ${r.limitedBy}` : '',
    ].filter(Boolean);
    line.textContent = bits.join(' · ');
    el.appendChild(line);
  }
}

function send(p, msg) {
  try {
    if (p.conn && p.conn.open) p.conn.send(msg);
  } catch (e) {
    console.warn('send', e);
  }
}

function broadcast(msg) {
  for (const p of state.peers.values()) send(p, msg);
}

function sharingInfo(kind) {
  if (!state.local[kind]) return null;
  if (kind === 'camera') return {};
  return {
    audio: !!(state.screenSel && state.screenSel.audioOn),
    annot: state.annotAllow,
    ctrl: state.ctrlAllow && sharingWholeScreen(),
  };
}

function helloMsg() {
  return {
    t: 'hello',
    name: state.name,
    avatar: state.avatar,
    clientId: state.clientId,
    version: state.appVersion,
    hostSig: state.amHost ? state.hostSig : undefined,
    door: !!state.door.peer,
    sharing: { screen: sharingInfo('screen'), camera: sharingInfo('camera') },
  };
}

function peersMsg(exceptId) {
  return { t: 'peers', ids: [...state.peers.values()].filter((x) => x.helloed && x.id !== exceptId).map((x) => x.id) };
}

function broadcastSharing(kind) {
  broadcast({ t: 'sharing', kind, info: sharingInfo(kind) });
}

function connectTo(id, name, quiet = false, first = undefined, retry = true) {
  if (!state.peer || typeof id !== 'string' || id === state.myId) return;
  const existing = state.peers.get(id);
  if (existing && existing.conn && existing.conn.open) return;
  const order = first || firstGuess(existing);
  const conn = state.peer.connect(id, {
    reliable: true,
    serialization: 'json',
    metadata: { room: state.code, v: PROTO, ice: iceFlag(order), r: retry ? undefined : 1 },
  });
  if (conn) {
    conn.__first = order;
    conn.__retried = !retry;
    const p = registerConn(conn);
    p.outgoing = !quiet;
    if (name && p.name === '…') p.name = name;
    // Não abriu: tenta uma vez na ordem inversa (quem bate primeiro).
    if (retry) {
      setTimeout(() => {
        if (state.peers.get(id) === p && p.conn === conn && !conn.open && !state.leaving) {
          connectTo(id, null, quiet, flipFirst(order), false);
        }
      }, order === 'me' ? 7000 : 4500);
    }
  }
}

function onIncomingConnection(conn) {
  const md = conn.metadata || {};
  if (md.room !== state.code || md.v !== PROTO) {
    conn.close();
    return;
  }
  const known = state.peers.get(conn.peer);
  const wait = answerWaits(md, known && known.first);
  markAnswer(conn.peerConnection, wait);
  conn.__first = wait ? 'them' : 'me';
  conn.__retried = !!md.r;
  registerConn(conn);
}

function registerConn(conn) {
  const id = conn.peer;
  let p = state.peers.get(id);
  if (p) {
    if (p.conn && p.conn !== conn) {
      const old = p.conn;
      p.conn = conn;
      try { old.close(); } catch {}
    }
  } else {
    p = {
      id, name: '…', avatar: '', clientId: '', version: '', conn, out: {}, in: {},
      sharing: { screen: null, camera: null },
      unsub: { screen: false, camera: false },   // essa pessoa tirou minha tela/câmera da tela dela
      ready: false, helloed: false, isHost: false, outgoing: false, relay: false,
      createdAt: Date.now(), lastSeen: Date.now(), rtt: null,
      queue: Promise.resolve(),
    };
    p.helloP = new Promise((res) => { p.helloRes = res; });
    state.peers.set(id, p);
  }

  conn.on('open', () => {
    if (p.conn !== conn) return;
    p.ready = true;
    // Essa ordem funcionou com essa pessoa; se precisou da segunda tentativa, vale pra minha rede.
    if (conn.__first) {
      p.first = conn.__first;
      if (conn.__retried) learnFirst(conn.__first);
    }
    p.lastSeen = Date.now();
    send(p, helloMsg());
    for (const kind of ['screen', 'camera']) if (state.local[kind]) callPeer(p, kind);
    setTimeout(() => detectRelay(p, conn), 3000);
  });
  conn.on('data', (d) => {
    if (p.conn !== conn) return;
    p.lastSeen = Date.now();
    // Processa em ordem (o hello verifica assinatura de forma assíncrona).
    p.queue = p.queue.then(() => handleData(p, d)).catch((e) => console.warn('handleData', e));
  });
  conn.on('close', () => {
    if (state.peers.get(id) === p && p.conn === conn) removePeer(id);
  });
  conn.on('error', (e) => console.warn('conn error', id, e));
  return p;
}

// A conexão com essa pessoa é direta ou passa por um servidor de retransmissão (TURN)?
async function detectRelay(p, conn) {
  try {
    const pc = conn.peerConnection;
    if (!pc || !state.peers.has(p.id)) return;
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    if (!pair) return;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    p.relay = (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay');
    updatePeopleUI();
  } catch {}
}

async function handleData(p, d) {
  if (!d || typeof d !== 'object' || !state.peers.has(p.id)) return;
  switch (d.t) {
    case 'hello': {
      const clientId = typeof d.clientId === 'string' ? d.clientId.slice(0, 64) : '';
      if (isBanned(clientId)) {
        removePeer(p.id, true);
        return;
      }
      const first = !p.helloed;
      p.name = cleanName(d.name);
      p.avatar = cleanAvatar(d.avatar);
      p.clientId = clientId;
      p.version = typeof d.version === 'string' ? d.version.slice(0, 20) : '';
      p.isHost = !!d.hostSig && !!state.room && await verifyHost(state.room.hostPub, state.code, p.id, d.hostSig);
      if (d.door) state.door.owner = p.id;
      if (d.sharing && typeof d.sharing === 'object') {
        setSharing(p, 'screen', d.sharing.screen);
        setSharing(p, 'camera', d.sharing.camera);
      }
      p.helloed = true;
      p.helloRes();
      if (first) send(p, peersMsg(p.id));
      if (first && !state.knownAtJoin.has(p.id)) {
        addSystem(p.isHost ? `${p.name} (host) entrou` : `${p.name} entrou`);
        beep('join');
      }
      if (first && p.version && cmpVersion(p.version, state.appVersion) !== 0) {
        addSystem(cmpVersion(p.version, state.appVersion) > 0
          ? `${p.name} está com o Telinha Café ${p.version}, mais novo que o seu (${state.appVersion}). Vale atualizar.`
          : `${p.name} está com o Telinha Café ${p.version}, mais antigo que o seu (${state.appVersion}). Peça pra atualizar.`);
      }
      refreshTileLabels(p.id);
      updatePeopleUI();
      break;
    }
    case 'profile':
      if (!p.helloed) break;
      p.name = cleanName(d.name);
      p.avatar = cleanAvatar(d.avatar);
      refreshTileLabels(p.id);
      updatePeopleUI();
      break;
    case 'door':
      state.door.owner = p.id;
      break;
    case 'peers':
      // Completa a malha: se alguém conhece uma pessoa com quem eu ainda não falo, conecto.
      // Só o lado com ID menor inicia, pra não abrirem duas conexões ao mesmo tempo.
      for (const id of Array.isArray(d.ids) ? d.ids.slice(0, MAX_PEOPLE * 2) : []) {
        const goneAt = state.gone.get(id);
        if (goneAt && Date.now() - goneAt < 60000) continue;
        if (typeof id === 'string' && id !== state.myId && !state.peers.has(id) && state.myId < id) connectTo(id, null, true);
      }
      break;
    case 'room':
      if (p.isHost && state.room && Number(d.room && d.room.ver) > state.room.ver) {
        state.room = sanitizeRoom(d.room, state.room.hostPub);
        applyRoomEffects();
      }
      break;
    case 'kick':
      if (!p.isHost || typeof d.clientId !== 'string') break;
      if (d.clientId === state.clientId) {
        leaveRoom('Você foi removido da sala pelo host.');
        return;
      }
      for (const x of [...state.peers.values()]) {
        if (x.clientId === d.clientId) {
          addSystem(`${x.name} foi removido pelo host`);
          removePeer(x.id, true);
        }
      }
      break;
    case 'chat':
      if (typeof d.text === 'string' && d.text.trim()) {
        const text = d.text.slice(0, 500);
        addChat(p, text, false);
        showChatOnPointers(p.id, p.name, colorFor(p.name), text);
        if (document.hidden || !document.hasFocus() || $('#side').classList.contains('collapsed')) beep('chat');
      }
      break;
    case 'chat-img':
      if (isValidChatImage(d.img)) {
        addChatImage(p, d.img, false);
        if (document.hidden || !document.hasFocus() || $('#side').classList.contains('collapsed')) beep('chat');
      }
      break;
    case 'react':
      if (REACTIONS.includes(d.emoji)) showReaction(d.emoji, p.name);
      break;
    case 'sharing':
      if (d.kind === 'screen' || d.kind === 'camera') setSharing(p, d.kind, d.info);
      break;
    case 'stop': // compatibilidade
      if (d.kind === 'screen' || d.kind === 'camera') setSharing(p, d.kind, null);
      break;
    case 'unsub':
      if (d.kind === 'screen' || d.kind === 'camera') {
        p.unsub[d.kind] = true;
        if (p.out[d.kind]) { try { p.out[d.kind].close(); } catch {} delete p.out[d.kind]; }
      }
      break;
    case 'sub':
      if (d.kind === 'screen' || d.kind === 'camera') {
        p.unsub[d.kind] = false;
        if (state.local[d.kind] && !p.out[d.kind]) callPeer(p, d.kind);
      }
      break;
    case 'annot':
      onAnnot(p, d);
      break;
    // --- controle remoto ---
    case 'ctrl-req':
      onCtrlRequest(p);
      break;
    case 'ctrl-grant':
      if (state.ctrl.asking === p.id) startControlling(p);
      break;
    case 'ctrl-deny':
      if (state.ctrl.asking === p.id) {
        state.ctrl.asking = null;
        state.ctrl.cooldown.set(p.id, Date.now());
        toast(typeof d.reason === 'string' ? d.reason.slice(0, 160) : `${p.name} recusou o pedido de controle.`, 'error');
        updateCtrlButtons();
      }
      break;
    case 'ctrl-revoke':
      if (state.ctrl.controlling === p.id) endControlling(`${p.name} encerrou o seu controle.`);
      break;
    case 'ctrl-release':
      if (state.ctrl.granted === p.id) revokeControl(`${p.name} parou de controlar sua tela.`, false);
      state.ctrl.pending = state.ctrl.pending.filter((x) => x !== p.id);
      break;
    case 'ci':
      onCtrlInput(p, d);
      break;
    case 'ping':
      send(p, { t: 'pong', ts: d.ts });
      break;
    case 'pong':
      if (typeof d.ts === 'number') {
        p.rtt = Date.now() - d.ts;
        updatePingUI(p);
      }
      break;
    case 'bye':
      removePeer(p.id);
      break;
  }
}

// Atualiza o que essa pessoa está compartilhando.
function setSharing(p, kind, info) {
  const was = p.sharing[kind];
  p.sharing[kind] = info && typeof info === 'object'
    ? (kind === 'screen' ? { audio: !!info.audio, annot: !!info.annot, ctrl: !!info.ctrl } : {})
    : null;
  if (kind === 'screen' && !(p.sharing.screen && p.sharing.screen.ctrl)) {
    // Parou de compartilhar a tela (ou desligou os pedidos): encerra meu controle/pedido.
    if (state.ctrl.controlling === p.id) endControlling('O controle acabou.');
    if (state.ctrl.asking === p.id) state.ctrl.asking = null;
  }
  if (!p.sharing[kind]) {
    // Parou: esquece que eu tinha tirado da tela (se compartilhar de novo, aparece).
    state.hidden.delete(tileKey(p.id, kind));
    if (p.in[kind] || tiles.has(tileKey(p.id, kind))) closeIncoming(p, kind);
  } else if (kind === 'screen') {
    const t = tiles.get(tileKey(p.id, 'screen'));
    if (t) updateRemoteTileExtras(t, p);
  }
  if (!!was !== !!p.sharing[kind] || kind === 'screen') {
    renderHiddenBar();
    updatePeopleUI();
  }
}

function removePeer(id, silent = false) {
  const p = state.peers.get(id);
  if (!p) return;
  state.peers.delete(id);
  state.gone.set(id, Date.now());
  for (const c of Object.values(p.out)) { try { c.close(); } catch {} }
  for (const c of Object.values(p.in)) { try { c.close(); } catch {} }
  p.out = {};
  p.in = {};
  try { p.conn.close(); } catch {}
  removeTile(tileKey(id, 'screen'));
  removeTile(tileKey(id, 'camera'));
  state.hidden.delete(tileKey(id, 'screen'));
  state.hidden.delete(tileKey(id, 'camera'));
  if (state.ctrl.granted === id) revokeControl(`${p.name} saiu; o controle da sua tela acabou.`, false);
  if (state.ctrl.pending.includes(id)) {
    const wasFirst = state.ctrl.pending[0] === id;
    state.ctrl.pending = state.ctrl.pending.filter((x) => x !== id);
    if (wasFirst) showCtrlPrompt();
  }
  if (state.ctrl.controlling === id) endControlling();
  if (state.ctrl.asking === id) state.ctrl.asking = null;
  if (state.door.owner === id) {
    state.door.owner = null;
    state.door.ownerLostAt = Date.now();
    setTimeout(doorCheck, 300);
  }
  if (!silent && p.helloed && !state.leaving) {
    addSystem(p.isHost ? `${p.name} (host) saiu. Ele pode voltar pela mesma sala.` : `${p.name} saiu`);
    beep('leave');
  }
  renderHiddenBar();
  updatePeopleUI();
}

/* ---------------------------------------------------------------- moderação (host) */

function toggleBlock(p) {
  updateRoom((r) => {
    if (r.blocked.includes(p.clientId)) r.blocked = r.blocked.filter((x) => x !== p.clientId);
    else r.blocked.push(p.clientId);
  });
  const blocked = state.room.blocked.includes(p.clientId);
  addSystem(blocked ? `Você proibiu ${p.name} de compartilhar` : `${p.name} pode compartilhar de novo`);
}

function kick(p) {
  if (!confirm(`Remover ${p.name} da sala? Ele não vai conseguir entrar de novo (dá pra desfazer nas configurações).`)) return;
  updateRoom((r) => {
    if (!r.banned.some((b) => b.clientId === p.clientId)) r.banned.push({ clientId: p.clientId, name: p.name });
  });
  broadcast({ t: 'kick', clientId: p.clientId });
  addSystem(`Você removeu ${p.name} da sala`);
  setTimeout(() => removePeer(p.id, true), 300);
}

function unban(clientId) {
  updateRoom((r) => { r.banned = r.banned.filter((b) => b.clientId !== clientId); });
}

function openPersonMenu(p, anchor) {
  const menu = $('#personMenu');
  menu.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'menu-title';
  title.textContent = p.name;
  menu.appendChild(title);
  const add = (label, fn, cls = '') => {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = cls;
    b.addEventListener('click', () => { closeMenus(); fn(); });
    menu.appendChild(b);
  };
  const blocked = state.room.blocked.includes(p.clientId);
  add(blocked ? 'Permitir compartilhar' : 'Proibir de compartilhar', () => toggleBlock(p));
  add('Remover da sala', () => kick(p), 'danger');
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.min(r.left, window.innerWidth - 220) + 'px';
  menu.style.top = r.bottom + 4 + 'px';
  menu.classList.remove('hidden');
}

function closeMenus() {
  $('#personMenu').classList.add('hidden');
  $('#reactBar').classList.add('hidden');
}

/* ---------------------------------------------------------------- mídia (chamadas) */

function setFmtpParams(line, params) {
  const [head, rest = ''] = line.split(/ (.*)/s);
  const kept = rest.split(';').filter((x) => x && !Object.keys(params).some((k) => x.trim().startsWith(k + '=')));
  for (const [k, v] of Object.entries(params)) kept.push(`${k}=${v}`);
  return `${head} ${kept.join(';')}`;
}

// Ajusta o SDP (roda dos dois lados da chamada):
//  - vídeo: H.264 primeiro (o Windows codifica na placa de vídeo: menos CPU e mais FPS) e
//    bitrate inicial alto, pra não passar os primeiros segundos borrado/travado;
//  - áudio: Opus estéreo com mais bitrate (música/jogo, não voz).
function makeSdpTransform(startKbps) {
  return (sdp) => {
    const lines = sdp.split('\r\n');
    const inserts = [];
    let section = null;
    const sections = [];
    lines.forEach((l, i) => {
      if (l.startsWith('m=')) {
        section = { kind: l.slice(2, 7), mLine: i, lines: [] };
        sections.push(section);
      } else if (section) section.lines.push(i);
    });

    for (const sec of sections) {
      const rtpmap = {};
      const apt = {};
      for (const i of sec.lines) {
        let m = lines[i].match(/^a=rtpmap:(\d+) ([\w-]+)\//);
        if (m) rtpmap[m[1]] = m[2].toUpperCase();
        m = lines[i].match(/^a=fmtp:(\d+) apt=(\d+)/);
        if (m) apt[m[2]] = m[1];
      }
      const fmtpIdx = (pt) => sec.lines.find((i) => lines[i].startsWith(`a=fmtp:${pt} `));

      if (sec.kind === 'video') {
        const h264 = Object.keys(rtpmap).filter((pt) => rtpmap[pt] === 'H264');
        const mode1 = (pt) => /packetization-mode=1/.test(lines[fmtpIdx(pt)] || '');
        h264.sort((a, b) => mode1(b) - mode1(a));
        const parts = lines[sec.mLine].split(' ');
        const pts = parts.slice(3);
        const first = [];
        for (const pt of h264) first.push(pt, ...(apt[pt] ? [apt[pt]] : []));
        const ordered = [...first.filter((x) => pts.includes(x)), ...pts.filter((x) => !first.includes(x))];
        lines[sec.mLine] = [...parts.slice(0, 3), ...ordered].join(' ');

        const hints = {
          'x-google-start-bitrate': Math.round(startKbps * 0.7),
          'x-google-min-bitrate': Math.min(800, Math.round(startKbps * 0.3)),
          'x-google-max-bitrate': MAX_KBPS,
        };
        for (const pt of Object.keys(rtpmap)) {
          if (['RTX', 'RED', 'ULPFEC', 'FLEXFEC-03'].includes(rtpmap[pt])) continue;
          const i = fmtpIdx(pt);
          if (i !== undefined) lines[i] = setFmtpParams(lines[i], hints);
          else inserts.push({ after: sec.mLine, text: `a=fmtp:${pt} ` + Object.entries(hints).map(([k, v]) => `${k}=${v}`).join(';') });
        }
      } else if (sec.kind === 'audio') {
        const opus = Object.keys(rtpmap).find((pt) => rtpmap[pt] === 'OPUS');
        const i = opus && fmtpIdx(opus);
        if (i !== undefined) lines[i] = setFmtpParams(lines[i], { stereo: 1, 'sprop-stereo': 1, maxaveragebitrate: AUDIO_KBPS * 1000 });
      }
    }
    // Linhas novas vão logo depois das já existentes da seção, de trás pra frente pra não deslocar índices.
    inserts.sort((a, b) => b.after - a.after);
    for (const ins of inserts) {
      const sec = sections.find((s) => s.mLine === ins.after);
      const lastLine = sec.lines.length ? sec.lines[sec.lines.length - 1] : sec.mLine;
      const insertAt = lines[lastLine] === '' ? lastLine : lastLine + 1;
      lines.splice(insertAt, 0, ins.text);
    }
    return lines.join('\r\n');
  };
}

function kbpsFor(kind) {
  return kind === 'screen' ? QUALITY[state.quality].kbps : CAMERA_KBPS;
}

function applySenderParams(pc, kind) {
  for (const sender of pc.getSenders()) {
    const track = sender.track;
    if (!track) continue;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) continue;
    const enc = params.encodings[0];
    if (track.kind === 'video') {
      if (kind === 'screen') {
        const q = QUALITY[state.quality];
        enc.maxBitrate = q.kbps * 1000;
        enc.maxFramerate = q.fps;
      } else {
        enc.maxBitrate = CAMERA_KBPS * 1000;
      }
    } else {
      enc.maxBitrate = AUDIO_KBPS * 1000;
    }
    sender.setParameters(params).catch((e) => console.warn('setParameters', e));
  }
}

// Linux: a placa de vídeo atende até gpuSlots() pessoas e o processador atende o resto.
let gpuOk = !!telinha.gpuEncode && typeof RTCRtpScriptTransform !== 'undefined';

function gpuHasRoomFor(p) {
  if (!gpuOk) return false;
  let used = 0;
  for (const o of state.peers.values()) if (o !== p && o.out.screen && o.out.screen.usesGpu) used += 1;
  return used < gpuSlots(QUALITY[state.quality]);
}

// Refaz a chamada de quem passou do limite (a qualidade subiu, ou a placa parou de funcionar).
function rebalanceEncoders() {
  if (!telinha.gpuEncode) return;
  let left = gpuOk ? gpuSlots(QUALITY[state.quality]) : 0;
  for (const p of state.peers.values()) {
    if (!p.out.screen || !p.out.screen.usesGpu) continue;
    if (left > 0) left -= 1;
    else callPeer(p, 'screen');
  }
}

// Conserta o H.264 da placa de vídeo (ver lib/h264-fix.js). Um worker serve pra todos.
let h264Worker = null;
function repairGpuVideo(pc) {
  if (!h264Worker) {
    h264Worker = new Worker('lib/h264-fix.js');
    h264Worker.onmessage = (e) => {
      if (e.data !== 'gpu-broken' || !gpuOk) return;
      gpuOk = false;
      console.warn('A placa de vídeo não gerou um vídeo válido; codificando no processador.');
      rebalanceEncoders();
    };
  }
  for (const sender of pc.getSenders()) {
    if (sender.track && sender.track.kind === 'video') sender.transform = new RTCRtpScriptTransform(h264Worker);
  }
}

function callPeer(p, kind, retry = true, first = undefined) {
  const stream = state.local[kind];
  if (!stream || !p.ready || !state.peer || p.unsub[kind]) return;
  if (p.out[kind]) { try { p.out[kind].close(); } catch {} }
  const order = first || firstGuess(p);
  const usesGpu = kind === 'screen' && gpuHasRoomFor(p);
  const transform = makeSdpTransform(kbpsFor(kind));
  const call = state.peer.call(p.id, stream, {
    metadata: { room: state.code, kind, kbps: kbpsFor(kind), ice: iceFlag(order), r: retry ? undefined : 1 },
    sdpTransform: telinha.gpuEncode && !usesGpu ? (sdp) => transform(preferCpuH264(sdp)) : transform,
  });
  if (!call) return;
  call.usesGpu = usesGpu;
  p.out[kind] = call;
  const pc = call.peerConnection;
  if (pc) {
    if (usesGpu) repairGpuVideo(pc);
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') {
        applySenderParams(pc, kind);
        p.first = order;
        if (!retry) learnFirst(order);
      }
      if (pc.connectionState === 'disconnected' && p.out[kind] === call && state.peers.has(p.id)) {
        // Rede piscou: tenta ICE restart silencioso antes de derrubar.
        setTimeout(() => {
          if (p.out[kind] === call && state.peers.has(p.id) && pc.connectionState === 'disconnected') {
            if (typeof pc.restartIce === 'function') { try { pc.restartIce(); } catch {} }
            else callPeer(p, kind, false, order);
          }
        }, 3500);
      }
      if (pc.connectionState === 'failed' && p.out[kind] === call && state.peers.has(p.id)) {
        // Tenta uma vez de novo (na outra ordem) antes de avisar.
        if (retry) setTimeout(() => callPeer(p, kind, false, flipFirst(order)), 1500);
        else toast(`A conexão de vídeo com ${p.name} falhou: a rede de um de vocês está bloqueando. ${BLOCKED_HELP}`, 'error');
      }
    });
    // Não conectou logo: tenta na ordem inversa sem esperar o "failed" (que demora ~30s).
    if (retry) {
      setTimeout(() => {
        if (p.out[kind] === call && state.peers.has(p.id) && state.local[kind] && pc.connectionState !== 'connected') {
          callPeer(p, kind, false, flipFirst(order));
        }
      }, order === 'me' ? 8000 : 5500);
    }
  }
  call.on('close', () => { if (p.out[kind] === call) delete p.out[kind]; });
  call.on('error', (e) => console.warn('call error', e));
}

async function onIncomingCall(call) {
  const md = call.metadata || {};
  const p = state.peers.get(call.peer);
  const kind = md.kind;
  if (!p || md.room !== state.code || (kind !== 'screen' && kind !== 'camera')) {
    try { call.close(); } catch {}
    return;
  }
  // Espera o hello (precisa saber quem é pra checar a permissão).
  await Promise.race([p.helloP, sleep(5000)]);
  if (!state.peers.has(p.id) || !canSharePeer(p)) {
    try { call.close(); } catch {}
    return;
  }
  if (state.hidden.has(tileKey(p.id, kind))) {
    // Eu tirei isso da tela: recusa e lembra a pessoa de não mandar.
    try { call.close(); } catch {}
    send(p, { t: 'unsub', kind });
    return;
  }
  if (!p.sharing[kind]) p.sharing[kind] = kind === 'screen' ? { audio: false, annot: false } : {};
  const old = p.in[kind];
  p.in[kind] = call;
  if (old && old !== call) { try { old.close(); } catch {} }

  call.on('stream', (stream) => {
    if (p.in[kind] === call) showRemote(p, kind, stream);
  });
  call.on('close', () => {
    if (p.in[kind] === call) {
      delete p.in[kind];
      removeTile(tileKey(p.id, kind));
      updatePeopleUI();
    }
  });
  call.on('error', (e) => console.warn('incoming call error', e));
  const kbps = Math.min(MAX_KBPS, Math.max(300, Number(md.kbps) || CAMERA_KBPS));
  call.answer(undefined, { sdpTransform: makeSdpTransform(kbps) });
  const wait = answerWaits(md, p.first);
  const pc = call.peerConnection;
  markAnswer(pc, wait);
  if (pc) {
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState !== 'connected') return;
      p.first = wait ? 'them' : 'me';
      if (md.r) learnFirst(p.first);
    });
  }
}

function closeIncoming(p, kind) {
  const c = p.in[kind];
  delete p.in[kind];
  if (c) { try { c.close(); } catch {} }
  removeTile(tileKey(p.id, kind));
  updatePeopleUI();
}

function showRemote(p, kind, stream) {
  addTile({ key: tileKey(p.id, kind), kind, local: false, stream, peerId: p.id });
  if (kind === 'screen' && !state.focusKey) {
    state.focusKey = tileKey(p.id, kind);
    updateStageUI();
  }
  updatePeopleUI();
}

/* ---------------------------------------------------------------- tirar da tela */

function hideRemote(peerId, kind) {
  const p = state.peers.get(peerId);
  if (!p) return;
  state.hidden.add(tileKey(peerId, kind));
  send(p, { t: 'unsub', kind });   // a pessoa para de me mandar esse vídeo (economiza internet e PC)
  closeIncoming(p, kind);
  renderHiddenBar();
}

function showHidden(peerId, kind) {
  const p = state.peers.get(peerId);
  state.hidden.delete(tileKey(peerId, kind));
  if (p) send(p, { t: 'sub', kind });
  renderHiddenBar();
}

function renderHiddenBar() {
  const bar = $('#hiddenBar');
  if (!bar) return;
  const items = [];
  for (const key of state.hidden) {
    const [peerId, kind] = key.split(':');
    const p = state.peers.get(peerId);
    if (p && p.sharing[kind]) items.push({ p, kind });
  }
  bar.innerHTML = '';
  bar.classList.toggle('hidden', !items.length);
  if (!items.length) return;
  const label = document.createElement('span');
  label.className = 'muted';
  label.textContent = 'Fora da sua tela:';
  bar.appendChild(label);
  for (const { p, kind } of items) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.title = 'Mostrar de novo';
    b.append(avatarNode(p.name, p.avatar, 'sm'));
    const t = document.createElement('span');
    t.textContent = `${p.name} · ${kind === 'screen' ? 'Tela' : 'Câmera'}`;
    const plus = document.createElement('b');
    plus.textContent = 'mostrar';
    b.append(t, plus);
    b.addEventListener('click', () => showHidden(p.id, kind));
    bar.appendChild(b);
  }
  if (items.length > 1) {
    const all = document.createElement('button');
    all.className = 'link';
    all.textContent = 'mostrar todos';
    all.addEventListener('click', () => items.forEach(({ p, kind }) => showHidden(p.id, kind)));
    bar.appendChild(all);
  }
}

/* ---------------------------------------------------------------- tela */

// Com o seletor do sistema, getDisplayMedia responde antes de a pessoa escolher. Espera a primeira
// imagem, pra só avisar a sala quando tiver o que mostrar. Se ela cancelar, a faixa termina.
function waitSystemPicker(vt) {
  return new Promise((resolve, reject) => {
    const probe = document.createElement('video');
    probe.muted = true;
    const finish = (fn, arg) => {
      vt.removeEventListener('ended', onEnded);
      probe.onloadeddata = null;
      probe.srcObject = null;
      fn(arg);
    };
    const onEnded = () => finish(reject, new DOMException('Seleção cancelada', 'NotAllowedError'));
    if (vt.readyState === 'ended') return onEnded();
    vt.addEventListener('ended', onEnded);
    probe.onloadeddata = () => finish(resolve);
    probe.srcObject = new MediaStream([vt]);
    probe.play().catch(() => {});
  });
}

// Captura a fonte escolhida (e o áudio do sistema, se for o modo "completo").
async function captureSource(sourceId, audioMode, q) {
  const loopback = audioMode === 'full' && !IS_LINUX; // no Linux o som completo também vem do capturador
  await telinha.selectSource({ id: sourceId, audio: loopback });
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { width: { max: q.w }, height: { max: q.h }, frameRate: { ideal: q.fps, max: q.fps } },
    audio: loopback,
  });
  const vt = stream.getVideoTracks()[0];
  if (SYSTEM_PICKER) await waitSystemPicker(vt);
  vt.contentHint = q.fps >= 60 ? 'motion' : 'detail';
  vt.addEventListener('ended', () => {
    const s = state.local.screen;
    if (s && s.getVideoTracks()[0] === vt) stopScreen();
  });
  return { vt, loop: stream.getAudioTracks()[0] || null };
}

function captureFailed(e) {
  // Fechar o seletor do sistema chega aqui como permissão negada: não é erro.
  if (SYSTEM_PICKER && e.name === 'NotAllowedError') toast('Compartilhamento cancelado.');
  else toast('Não consegui capturar essa tela: ' + e.message, 'error');
}

function audioModeLabel(mode, appTarget) {
  if (mode === 'app') return appTarget === 'window' ? 'window' : 'app';
  return mode;
}

async function startScreen(sel) {
  if (!canShareMe()) {
    toast('O host não permite que você compartilhe nesta sala.', 'error');
    return;
  }
  if (state.local.screen) return switchScreen(sel);
  const q = QUALITY[sel.quality] || QUALITY['1080p60'];
  state.quality = sel.quality;

  let cap;
  try {
    cap = await captureSource(sel.sourceId, sel.audioMode, q);
  } catch (e) {
    captureFailed(e);
    return;
  }
  const sa = await ensureScreenAudio();
  const audioOn = await applyScreenAudio(sel, cap.loop);

  if (!canShareMe() || !state.peer) { // bloqueado enquanto abria
    cap.vt.stop();
    clearScreenAudioInput();
    return;
  }
  state.screenSel = { ...sel, audioOn };
  const stream = new MediaStream([cap.vt, sa.dest.stream.getAudioTracks()[0]]);
  state.local.screen = stream;
  addTile({ key: tileKey('me', 'screen'), kind: 'screen', local: true, stream, peerId: null });
  broadcastSharing('screen');
  for (const p of state.peers.values()) callPeer(p, 'screen');
  updateOverlay();
  updateControls();
  updatePeopleUI();
}

// Troca a tela/janela sem derrubar a transmissão (troca a faixa de vídeo em cada conexão).
async function switchScreen(sel) {
  const stream = state.local.screen;
  if (!stream) return startScreen(sel);
  const q = QUALITY[sel.quality] || QUALITY[state.quality];
  state.quality = sel.quality;
  let cap;
  try {
    cap = await captureSource(sel.sourceId, sel.audioMode, q);
  } catch (e) {
    captureFailed(e);
    return;
  }
  if (state.local.screen !== stream) { cap.vt.stop(); return; }
  const oldVt = stream.getVideoTracks()[0];
  for (const p of state.peers.values()) {
    const pc = p.out.screen && p.out.screen.peerConnection;
    if (!pc) continue;
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) {
      try {
        await sender.replaceTrack(cap.vt);
        applySenderParams(pc, 'screen');
      } catch {
        callPeer(p, 'screen');
      }
    }
  }
  stream.removeTrack(oldVt);
  stream.addTrack(cap.vt);
  oldVt.stop();

  const audioOn = await applyScreenAudio(sel, cap.loop);
  state.screenSel = { ...sel, audioOn };
  if (state.ctrl.granted) {
    // O controle acompanha a troca de monitor; se virou uma janela, acaba.
    if (sharingWholeScreen()) {
      const res = await telinha.controlStart(sel.sourceId);
      if (!res.ok) revokeControl('O controle acabou: ' + res.error, true);
    } else {
      revokeControl('O controle acabou porque agora você está compartilhando uma janela.', true);
    }
  }
  if (!sharingWholeScreen()) denyAllPending('Agora a tela compartilhada é uma janela; o controle só funciona com a tela inteira.');
  const t = tiles.get(tileKey('me', 'screen'));
  if (t) {
    t.video.srcObject = null;
    applyPreview(t);
  }
  broadcastSharing('screen');
  updateOverlay();
  updateControls();
  toast('Compartilhamento trocado.');
}

async function startMobileScreen() {
  if (!canShareMe()) {
    toast('O host não permite que você compartilhe agora.', 'error');
    return;
  }
  if (state.local.screen) return;
  let stream;
  try {
    stream = await telinha.mobileScreenStart(() => {
      if (state.local.screen) stopScreen();
    });
  } catch (e) {
    toast((e && e.message) || 'Não consegui iniciar a captura da tela do celular.', 'error');
    return;
  }
  if (!canShareMe() || !state.peer) {
    for (const tr of stream.getTracks()) tr.stop();
    if (telinha.mobileScreenStop) telinha.mobileScreenStop();
    return;
  }
  state.screenSel = { sourceId: 'mobile:screen', audioMode: 'none', audioOn: false };
  state.local.screen = stream;
  addTile({ key: tileKey('me', 'screen'), kind: 'screen', local: true, stream, peerId: null });
  broadcastSharing('screen');
  for (const p of state.peers.values()) callPeer(p, 'screen');
  updateControls();
  updatePeopleUI();
  toast('Compartilhando a tela do celular!');
}

function applyTheme(theme) {
  state.theme = theme === 'amoled' ? 'amoled' : 'cafe';
  savePref('theme', state.theme);
  document.documentElement.dataset.theme = state.theme;
}

function makePausedTrack() {
  const c = document.createElement('canvas');
  c.width = 1280;
  c.height = 720;
  const g = c.getContext('2d');
  g.fillStyle = '#1C1614';
  g.fillRect(0, 0, c.width, c.height);
  g.strokeStyle = '#D4A373';
  g.lineWidth = 4;
  g.beginPath();
  g.roundRect(380, 260, 520, 200, 20);
  g.stroke();
  g.fillStyle = '#F1DFC8';
  g.font = '700 36px "Segoe UI", sans-serif';
  g.textAlign = 'center';
  g.fillText('⏸  Tela pausada', 640, 345);
  g.fillStyle = '#9C8B7D';
  g.font = '400 22px "Segoe UI", sans-serif';
  g.fillText('Modo privacidade ativo — já volto!', 640, 400);
  return c.captureStream(1).getVideoTracks()[0];
}

async function togglePauseScreen() {
  const stream = state.local.screen;
  if (!stream || IS_MOBILE) return;
  const wantPause = !state.screenPaused;
  if (wantPause) {
    const liveVt = stream.getVideoTracks()[0];
    if (!liveVt) return;
    const pausedVt = makePausedTrack();
    state.liveVideoTrack = liveVt;
    state.pausedTrack = pausedVt;
    state.screenPaused = true;
    for (const p of state.peers.values()) {
      const pc = p.out.screen && p.out.screen.peerConnection;
      if (!pc) continue;
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (sender) { try { await sender.replaceTrack(pausedVt); } catch {} }
    }
    const at = stream.getAudioTracks()[0];
    if (at) at.enabled = false;
    stream.removeTrack(liveVt);
    stream.addTrack(pausedVt);
    toast('Tela pausada (Modo Privacidade).');
  } else {
    const liveVt = state.liveVideoTrack;
    const pausedVt = state.pausedTrack;
    state.screenPaused = false;
    state.liveVideoTrack = null;
    state.pausedTrack = null;
    if (liveVt && liveVt.readyState === 'live') {
      for (const p of state.peers.values()) {
        const pc = p.out.screen && p.out.screen.peerConnection;
        if (!pc) continue;
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) { try { await sender.replaceTrack(liveVt); } catch {} }
      }
      if (pausedVt) stream.removeTrack(pausedVt);
      stream.addTrack(liveVt);
    }
    if (pausedVt) pausedVt.stop();
    const at = stream.getAudioTracks()[0];
    if (at) at.enabled = true;
    toast('Transmissão retomada!');
  }
  const t = tiles.get(tileKey('me', 'screen'));
  if (t) { t.video.srcObject = null; applyPreview(t); }
  updateControls();
}

async function takeTileScreenshot(t) {
  const v = t && t.video;
  if (!v || !v.videoWidth || !v.videoHeight) {
    toast('Nenhum vídeo visível pra tirar print.', 'error');
    return;
  }
  const c = document.createElement('canvas');
  c.width = v.videoWidth;
  c.height = v.videoHeight;
  const g = c.getContext('2d');
  g.drawImage(v, 0, 0, c.width, c.height);
  const annotCanvas = t.el.querySelector('canvas.annot');
  if (annotCanvas && annotCanvas.width && annotCanvas.height) {
    const cr = contentRect(v);
    if (cr.w > 0 && cr.h > 0) {
      const dpr = window.devicePixelRatio || 1;
      g.drawImage(annotCanvas, cr.x * dpr, cr.y * dpr, cr.w * dpr, cr.h * dpr, 0, 0, c.width, c.height);
    }
  }
  const dataUrl = c.toDataURL('image/png');
  const ok = telinha.copyImage ? await telinha.copyImage(dataUrl) : false;
  toast(ok ? (IS_MOBILE ? 'Print salvo!' : 'Print copiado pra área de transferência!') : 'Não consegui copiar o print.', ok ? '' : 'error');
}

async function pasteToRemote(t) {
  const p = state.ctrl.controlling === t.peerId ? state.peers.get(t.peerId) : null;
  if (!p) return;
  const text = telinha.readClipboard ? String(await telinha.readClipboard() || '') : '';
  if (!text) {
    toast('Área de transferência vazia. Copie um texto antes.', 'error');
    return;
  }
  typeText(p, text.slice(0, 200));
  toast(`Texto enviado (${Math.min(200, text.length)} caracteres).`);
}

function stopScreen() {
  const s = state.local.screen;
  if (!s) return;
  if (state.liveVideoTrack) { try { state.liveVideoTrack.stop(); } catch {} state.liveVideoTrack = null; }
  if (state.pausedTrack) { try { state.pausedTrack.stop(); } catch {} state.pausedTrack = null; }
  state.screenPaused = false;
  if (telinha.mobileScreenStop) telinha.mobileScreenStop();
  revokeControl('Você parou de compartilhar; o controle acabou.', true);
  denyAllPending('Parou de compartilhar a tela.');
  state.local.screen = null;
  state.screenSel = null;
  s.getVideoTracks().forEach((t) => t.stop());
  clearScreenAudioInput();
  broadcastSharing('screen');
  for (const p of state.peers.values()) {
    p.unsub.screen = false;
    if (p.out.screen) {
      try { p.out.screen.close(); } catch {}
      delete p.out.screen;
    }
  }
  removeTile(tileKey('me', 'screen'));
  telinha.overlayHide();
  updateControls();
  updatePeopleUI();
}

async function changeLiveQuality(key) {
  const q = QUALITY[key];
  if (!q) return;
  state.quality = key;
  savePref('quality', key);
  const s = state.local.screen;
  if (!s) return;
  const vt = s.getVideoTracks()[0];
  try {
    await vt.applyConstraints({ width: { max: q.w }, height: { max: q.h }, frameRate: { ideal: q.fps, max: q.fps } });
  } catch (e) {
    console.warn('applyConstraints', e);
  }
  vt.contentHint = q.fps >= 60 ? 'motion' : 'detail';
  for (const p of state.peers.values()) {
    if (p.out.screen && p.out.screen.peerConnection) applySenderParams(p.out.screen.peerConnection, 'screen');
  }
  rebalanceEncoders();
  toast('Qualidade: ' + q.label);
}

/* ---------------------------------------------------------------- áudio da tela */

// Toda tela compartilhada leva UMA faixa de áudio (saída de um AudioContext). O que entra nela muda
// conforme o modo: nada (silêncio), AudioCap.exe (sem Discord / só um app / só a janela) ou o áudio
// completo do sistema. Assim dá pra trocar de modo/tela sem renegociar a conexão.
const WORKLET_SRC = `
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 48000;
    this.L = new Float32Array(this.size);
    this.R = new Float32Array(this.size);
    this.r = 0; this.w = 0; this.count = 0; this.primed = false;
    this.port.onmessage = (e) => this.push(e.data);
  }
  push(buf) {
    const s = new Int16Array(buf);
    const n = s.length >> 1;
    for (let i = 0; i < n; i++) {
      this.L[this.w] = s[2 * i] / 32768;
      this.R[this.w] = s[2 * i + 1] / 32768;
      this.w = (this.w + 1) % this.size;
    }
    this.count = Math.min(this.count + n, this.size);
    if (this.count >= this.size) this.r = this.w;
    if (this.count > 9600) {
      const drop = this.count - 2400;
      this.r = (this.r + drop) % this.size;
      this.count -= drop;
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const n = L.length;
    if (!this.primed) {
      if (this.count < 2400) return true;
      this.primed = true;
    }
    if (this.count < n) { this.primed = false; return true; }
    for (let i = 0; i < n; i++) {
      L[i] = this.L[this.r];
      R[i] = this.R[this.r];
      this.r = (this.r + 1) % this.size;
    }
    this.count -= n;
    return true;
  }
}
registerProcessor('pcm-player', PcmPlayer);
`;

async function ensureScreenAudio() {
  if (!state.sa) {
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    state.sa = { ctx, dest, analyser, vuBuf: new Uint8Array(128), vuTimer: null, node: null, loopSrc: null, loopTrack: null };
  }
  await state.sa.ctx.resume();
  return state.sa;
}

function setVuRunning(on) {
  const vu = $('#audioVu');
  const bar = vu && vu.querySelector('i');
  if (state.sa && state.sa.vuTimer) { clearInterval(state.sa.vuTimer); state.sa.vuTimer = null; }
  if (!vu || !bar) return;
  vu.classList.toggle('hidden', !on);
  if (!on) { bar.style.width = '0%'; return; }
  state.sa.vuTimer = setInterval(() => {
    const sa = state.sa;
    if (!sa || !sa.analyser || !state.local.screen || !(state.screenSel && state.screenSel.audioOn)) {
      setVuRunning(false);
      return;
    }
    sa.analyser.getByteTimeDomainData(sa.vuBuf);
    let sum = 0;
    for (let i = 0; i < sa.vuBuf.length; i++) {
      const v = (sa.vuBuf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / sa.vuBuf.length);
    const pct = Math.min(100, Math.round(rms * 320));
    bar.style.width = pct + '%';
  }, 90);
}

function clearScreenAudioInput() {
  telinha.stopAudio();
  setVuRunning(false);
  const sa = state.sa;
  if (!sa) return;
  if (sa.node) { try { sa.node.disconnect(); } catch {} sa.node = null; }
  if (sa.loopSrc) { try { sa.loopSrc.disconnect(); } catch {} sa.loopSrc = null; }
  if (sa.loopTrack) { sa.loopTrack.stop(); sa.loopTrack = null; }
}

// Liga a fonte de áudio escolhida. Retorna true se tem áudio de verdade indo junto.
async function applyScreenAudio(sel, loopTrack) {
  const sa = await ensureScreenAudio();
  clearScreenAudioInput();
  const mode = sel.audioMode;
  if (mode === 'none') {
    if (loopTrack) loopTrack.stop();
    return false;
  }
  if (mode === 'full' && !IS_LINUX) {
    if (!loopTrack) {
      toast('O sistema não entregou o áudio do sistema. Compartilhando só a imagem.', 'error');
      return false;
    }
    sa.loopTrack = loopTrack;
    sa.loopSrc = sa.ctx.createMediaStreamSource(new MediaStream([loopTrack]));
    sa.loopSrc.connect(sa.dest);
    sa.loopSrc.connect(sa.analyser);
    setVuRunning(true);
    return true;
  }
  if (loopTrack) loopTrack.stop();

  const node = new AudioWorkletNode(sa.ctx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  node.connect(sa.dest);
  node.connect(sa.analyser);
  sa.node = node;
  telinha.onAudioData((data) => {
    if (sa.node !== node) return;
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
    node.port.postMessage(buf, [buf]);
  });

  const opts = mode === 'nodiscord' || mode === 'full' ? { mode }
    : mode === 'exclude' ? { mode: 'exclude', pid: Number(sel.excludePid) }
    : sel.appTarget === 'window' ? { mode: 'window', sourceId: sel.sourceId }
    : { mode: 'app', pid: Number(sel.appTarget) };
  const res = await telinha.startAudio(opts);
  if (!res.ok) {
    clearScreenAudioInput();
    toast('O áudio não funcionou (' + res.error + '). Compartilhando só a imagem.', 'error');
    return false;
  }
  if (mode === 'nodiscord') {
    toast(res.target === 'discord'
      ? 'Som do PC ligado. O Discord ficou de fora.'
      : 'Som do PC ligado. O Discord não está aberto; se abrir, ele sai do áudio automaticamente.');
  } else if (mode === 'full') {
    toast('Som do PC completo ligado.');
  } else if (mode === 'exclude') {
    toast('Som do PC ligado, excluindo o app escolhido.');
  } else {
    toast(opts.mode === 'window' ? 'Som só desta janela ligado.' : 'Som só deste app ligado.');
  }
  setVuRunning(true);
  return true;
}

telinha.onAudioStatus((st) => {
  if (!state.local.screen) return;
  if (st.type === 'error') toast(st.message, 'error');
  else if (st.type === 'exit') {
    toast('O áudio da tela parou. Use "Trocar" pra escolher outro áudio.', 'error');
    if (state.screenSel && state.screenSel.audioOn) {
      state.screenSel.audioOn = false;
      broadcastSharing('screen');
    }
  } else if (st.type === 'target' && st.target === 'discord') toast('Discord detectado: ele ficou fora do áudio.');
});

/* ---------------------------------------------------------------- ponteiro / desenho na tela */

function contentRect(video, rect = null) {
  const W = rect ? rect.width : video.clientWidth;
  const H = rect ? rect.height : video.clientHeight;
  const vw = video.videoWidth || 16;
  const vh = video.videoHeight || 9;
  const s = Math.min(W / vw, H / vh);
  const w = vw * s;
  const h = vh * s;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

function annotAllowedFor(ownerId) {
  if (ownerId === state.myId) return !!state.local.screen && state.annotAllow;
  const owner = state.peers.get(ownerId);
  return !!(owner && owner.sharing.screen && owner.sharing.screen.annot);
}

// Chegou um ponteiro/risco de alguém.
function onAnnot(p, d) {
  if (typeof d.to !== 'string' || !d.a || typeof d.a !== 'object') return;
  if (!['ptr', 'stroke', 'shape', 'mark', 'erase', 'clear'].includes(d.a.type)) return;
  if (!annotAllowedFor(d.to)) return;
  const evt = { ...d.a, from: p.id, name: p.name, color: isHex(d.a.color) ? d.a.color : colorFor(p.name) };
  drawAnnot(d.to, evt);
}

function drawAnnot(ownerId, evt) {
  const key = tileKey(ownerId === state.myId ? 'me' : ownerId, 'screen');
  const t = tiles.get(key);
  if (t && t.layer) t.layer.handle(evt);
  if (ownerId === state.myId) telinha.overlayEvent(evt);
}

// Mostra a mensagem de chat num balão ao lado do ponteiro/mouse de quem está apontando ou controlando.
function showChatOnPointers(fromId, name, color, text) {
  for (const t of tiles.values()) {
    if (t.kind !== 'screen' || !t.layer) continue;
    const evt = { type: 'chat', from: fromId, name, color, text };
    if ((t.peerId === 'me' && state.ctrl.granted === fromId)
      || (fromId === state.myId && state.ctrl.controlling === t.peerId)) {
      evt.x = 0.5;
      evt.y = 0.14;
      evt.ctrl = true;
    }
    t.layer.handle(evt);
  }
  if (sharingWholeScreen() && fromId !== state.myId) {
    const evt = { type: 'chat', from: fromId, name, color, text };
    if (state.ctrl.granted === fromId) {
      evt.x = 0.5;
      evt.y = 0.14;
      evt.ctrl = true;
    }
    telinha.overlayEvent(evt);
  }
}

// Eu apontando/desenhando na tela de outra pessoa.
function sendAnnot(ownerId, a) {
  if (!annotAllowedFor(ownerId)) return;
  a = { ...a, color: a.type === 'ptr' ? myPtrColor() : myDrawColor() };
  if (a.type === 'stroke' || a.type === 'shape') a.w = state.drawSize;
  broadcast({ t: 'annot', to: ownerId, a });
  drawAnnot(ownerId, { ...a, from: state.myId, name: 'Você' });
}

function setupAnnotInput(t) {
  const catcher = t.el.querySelector('.annot-catch');
  let lastPtr = 0;
  let stroke = null;   // { sid, pending, down: {x,y}, moved, timer }
  const norm = (e) => {
    const rect = t.video.getBoundingClientRect();
    const cr = contentRect(t.video, rect);
    const x = (e.clientX - rect.left - cr.x) / cr.w;
    const y = (e.clientY - rect.top - cr.y) / cr.h;
    return x < 0 || x > 1 || y < 0 || y > 1 ? null : [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000];
  };
  let erasing = false;
  const tryEraseAt = (n) => {
    if (!n || !t.layer) return;
    const hitId = t.layer.hitTest(n[0], n[1]);
    if (hitId) sendAnnot(t.peerId, { type: 'erase', id: hitId });
  };
  const flush = (end) => {
    if (!stroke) return;
    if (stroke.pending.length || end) sendAnnot(t.peerId, { type: 'stroke', sid: stroke.sid, pts: stroke.pending, end: !!end, pin: stroke.pin });
    stroke.pending = [];
  };
  catcher.addEventListener('pointermove', (e) => {
    const n = norm(e);
    const now = performance.now();
    if (erasing && n) {
      tryEraseAt(n);
    } else if (stroke && n) {
      if (stroke.shape) {
        stroke.last = n;
        if (Math.abs(n[0] - stroke.down[0]) + Math.abs(n[1] - stroke.down[1]) > 0.01) stroke.moved = true;
        if (now - stroke.lastSent > 40) {
          stroke.lastSent = now;
          drawAnnot(t.peerId, { type: 'shape', kind: stroke.shape, sid: stroke.sid, x1: stroke.down[0], y1: stroke.down[1], x2: n[0], y2: n[1], w: state.drawSize, color: myDrawColor(), pin: stroke.pin, preview: true, from: state.myId, name: 'Você' });
        }
      } else {
        stroke.pending.push(n);
        if (Math.abs(n[0] - stroke.down[0]) + Math.abs(n[1] - stroke.down[1]) > 0.01) stroke.moved = true;
      }
    }
    if (now - lastPtr > 40) {
      lastPtr = now;
      sendAnnot(t.peerId, n ? { type: 'ptr', x: n[0], y: n[1] } : { type: 'ptr', x: null });
    }
  });
  catcher.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const n = norm(e);
    if (!n) return;
    catcher.setPointerCapture(e.pointerId);
    if (state.drawTool === 'eraser') {
      erasing = true;
      tryEraseAt(n);
      return;
    }
    const shape = e.shiftKey ? 'arrow' : e.altKey ? 'circle'
      : ['arrow', 'circle', 'rect'].includes(state.drawTool) ? state.drawTool : null;
    stroke = { sid: Math.random().toString(36).slice(2, 10), pending: [n], down: n, last: n, moved: false, shape, pin: state.drawPin, lastSent: 0 };
    if (!shape) stroke.timer = setInterval(() => { if (stroke && stroke.moved) flush(false); }, 60);
  });
  const up = (e) => {
    if (erasing) {
      erasing = false;
      try { catcher.releasePointerCapture(e.pointerId); } catch {}
      return;
    }
    if (!stroke) return;
    clearInterval(stroke.timer);
    if (stroke.shape) {
      if (stroke.moved) {
        sendAnnot(t.peerId, { type: 'shape', kind: stroke.shape, sid: stroke.sid, x1: stroke.down[0], y1: stroke.down[1], x2: stroke.last[0], y2: stroke.last[1], pin: stroke.pin, preview: false });
        state.drawHistory.push({ ownerId: t.peerId, id: stroke.sid });
        if (state.drawHistory.length > 50) state.drawHistory.shift();
      } else {
        sendAnnot(t.peerId, { type: 'mark', x: stroke.down[0], y: stroke.down[1] });
      }
    } else if (stroke.moved) {
      flush(true);
      state.drawHistory.push({ ownerId: t.peerId, id: stroke.sid });
      if (state.drawHistory.length > 50) state.drawHistory.shift();
    } else {
      sendAnnot(t.peerId, { type: 'mark', x: stroke.down[0], y: stroke.down[1] });
    }
    stroke = null;
    try { catcher.releasePointerCapture(e.pointerId); } catch {}
  };
  catcher.addEventListener('pointerup', up);
  catcher.addEventListener('pointercancel', up);
  catcher.addEventListener('pointerleave', () => { if (!stroke) sendAnnot(t.peerId, { type: 'ptr', x: null }); });
  catcher.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    setDrawMode(t, false);
  });
}

function setDrawMode(t, on) {
  if (on && state.ctrl.controlling === t.peerId) return; // controlando: o mouse vai pro PC do outro
  const was = t.el.classList.contains('drawing');
  t.el.classList.toggle('drawing', !!on);
  const b = t.el.querySelector('.b-annot');
  if (b) b.classList.toggle('on', !!on);
  if (on) renderDrawTools(t);
  if (on && !was) toast('Arraste pra riscar · Shift = seta · Alt = círculo · T = chat no mouse · Botão direito sai.');
}

function undoDraw(ownerId) {
  for (let i = state.drawHistory.length - 1; i >= 0; i--) {
    if (state.drawHistory[i].ownerId === ownerId) {
      const item = state.drawHistory.splice(i, 1)[0];
      sendAnnot(ownerId, { type: 'erase', id: item.id });
      return;
    }
  }
}

const DRAW_ICONS = {
  pin: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>',
  timer: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61 1.42-1.42a9.9 9.9 0 0 0-1.41-1.41l-1.42 1.42A8.96 8.96 0 0 0 12 4a9 9 0 1 0 7.03 3.39zM12 20a7 7 0 1 1 0-14 7 7 0 0 1 0 14z"/></svg>',
  pen: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19 17 8v7h2V5H9v2h7L5 18l1 1z"/></svg>',
  circle: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="none" stroke="currentColor" stroke-width="2.2" d="M12 4a8 8 0 1 0 0 16 8 8 0 1 0 0-16z"/></svg>',
  rect: '<svg viewBox="0 0 24 24" width="14" height="14"><rect x="4" y="5" width="16" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>',
  eraser: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="m16.24 3.56 4.95 4.94c.78.79.78 2.05 0 2.84L12 20.53a4.008 4.008 0 0 1-5.66 0L2.81 17c-.78-.79-.78-2.05 0-2.84l10.6-10.6c.79-.78 2.05-.78 2.83 0zM4.22 15.58l3.54 3.53c.78.79 2.04.79 2.83 0l3.53-3.53-4.95-4.95-4.95 4.95z"/></svg>',
  undo: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z"/></svg>',
  clear: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
};

// Paletinha em 2 linhas compactas: ferramentas/ações em cima, cores/espessura embaixo.
function renderDrawTools(t) {
  const box = t.el.querySelector('.draw-tools');
  if (!box) return;
  box.innerHTML = '';
  t.el.classList.toggle('erasing', state.drawTool === 'eraser');

  const mkTool = (svg, title, active, onClick) => {
    const b = document.createElement('button');
    b.className = 'size tool-btn' + (active ? ' on' : '');
    b.innerHTML = svg;
    b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  };
  const mkSep = () => { const s = document.createElement('span'); s.className = 'tools-sep'; return s; };

  const row1 = document.createElement('div');
  row1.className = 'draw-row';
  row1.appendChild(mkTool(state.drawPin ? DRAW_ICONS.pin : DRAW_ICONS.timer,
    state.drawPin ? 'Modo Desenho Real (fixo) — clique pra voltar ao temporário' : 'Modo Temporário (some sozinho) — clique pra fixar desenhos',
    state.drawPin, () => {
      state.drawPin = !state.drawPin;
      toast(state.drawPin ? 'Modo Desenho Real: os traços ficam fixos até apagar.' : 'Modo Temporário: os traços somem sozinhos.');
      refreshDrawTools();
    }));
  row1.appendChild(mkSep());
  const tools = [
    [DRAW_ICONS.pen, 'Livre', 'pen'],
    [DRAW_ICONS.arrow, 'Seta (ou Shift)', 'arrow'],
    [DRAW_ICONS.circle, 'Círculo (ou Alt)', 'circle'],
    [DRAW_ICONS.rect, 'Retângulo', 'rect'],
    [DRAW_ICONS.eraser, 'Borracha (clique/arraste no traço)', 'eraser'],
  ];
  for (const [svg, title, id] of tools) {
    row1.appendChild(mkTool(svg, title, state.drawTool === id, () => {
      state.drawTool = id;
      refreshDrawTools();
    }));
  }
  row1.appendChild(mkSep());
  row1.appendChild(mkTool(DRAW_ICONS.undo, 'Desfazer último traço (Ctrl+Z)', false, () => undoDraw(t.peerId)));
  row1.appendChild(mkTool(DRAW_ICONS.clear, 'Limpar todos os desenhos', false, () => {
    state.drawHistory = state.drawHistory.filter((x) => x.ownerId !== t.peerId);
    sendAnnot(t.peerId, { type: 'clear' });
  }));

  const row2 = document.createElement('div');
  row2.className = 'draw-row';
  const current = myDrawColor().toLowerCase();
  for (const c of PALETTE) {
    const b = document.createElement('button');
    b.className = 'swatch' + (c.toLowerCase() === current ? ' on' : '');
    b.style.background = c;
    b.title = c;
    b.addEventListener('click', (e) => { e.stopPropagation(); setDrawColor(c); });
    row2.appendChild(b);
  }
  const custom = document.createElement('input');
  custom.type = 'color';
  custom.className = 'swatch-custom';
  custom.title = 'Outra cor';
  custom.value = current;
  custom.addEventListener('input', () => setDrawColor(custom.value, false));
  custom.addEventListener('change', () => setDrawColor(custom.value));
  row2.appendChild(custom);
  row2.appendChild(mkSep());

  [1, 2, 3].forEach((w) => {
    const b = document.createElement('button');
    b.className = 'size' + (state.drawSize === w ? ' on' : '');
    b.title = ['Fino', 'Médio', 'Grosso'][w - 1];
    b.innerHTML = `<i style="width:${w * 4 + 2}px;height:${w * 4 + 2}px"></i>`;
    b.addEventListener('click', (e) => { e.stopPropagation(); setDrawSize(w); });
    row2.appendChild(b);
  });

  box.append(row1, row2);
}

function refreshDrawTools() {
  for (const t of tiles.values()) if (t.el.classList.contains('drawing')) renderDrawTools(t);
}

function setDrawColor(c, rerender = true) {
  if (!isHex(c)) return;
  state.drawColor = c;
  savePref('drawColor', c);
  if (rerender) refreshDrawTools();
}

function setPtrColor(c) {
  if (!isHex(c)) return;
  state.ptrColor = c;
  savePref('ptrColor', c);
}

function setDrawSize(w) {
  state.drawSize = w;
  savePref('drawSize', String(w));
  refreshDrawTools();
}

function toggleAnnotAllow() {
  state.annotAllow = !state.annotAllow;
  savePref('annotAllow', state.annotAllow ? '1' : '0');
  broadcastSharing('screen');
  updateOverlay();
  updateControls();
  const t = tiles.get(tileKey('me', 'screen'));
  if (t && t.layer && !state.annotAllow) t.layer.clear();
  toast(state.annotAllow ? 'Os amigos podem apontar e desenhar na sua tela.' : 'Ninguém mais pode apontar na sua tela.');
}

function sharingWholeScreen() {
  return !!(!IS_LINUX && state.local.screen && state.screenSel && String(state.screenSel.sourceId).startsWith('screen:'));
}

// A camada por cima da tela aparece se tiver anotação liberada ou algo de controle acontecendo.
async function updateOverlay() {
  const need = sharingWholeScreen() && (state.annotAllow || state.ctrl.granted || state.ctrl.pending.length);
  if (need) {
    await telinha.overlayShow(state.screenSel.sourceId);
    updateCtrlBanner();
  } else {
    telinha.overlayHide();
  }
}

/* ---------------------------------------------------------------- controle remoto */

// ---- dono da tela ----

function onCtrlRequest(p) {
  if (!sharingWholeScreen() || !state.ctrlAllow) {
    send(p, { t: 'ctrl-deny', reason: !state.ctrlAllow ? `${state.name} não está aceitando pedidos de controle.` : (IS_LINUX ? `${state.name} está no Linux, que ainda não aceita controle remoto.` : 'O controle só funciona quando a pessoa compartilha a tela inteira.') });
    return;
  }
  if (state.ctrl.granted === p.id) { send(p, { t: 'ctrl-grant' }); return; }
  if (state.ctrl.pending.includes(p.id)) return;
  state.ctrl.pending.push(p.id);
  if (state.ctrl.pending.length === 1) showCtrlPrompt();
}

function showCtrlPrompt() {
  const modal = $('#ctrlPrompt');
  while (state.ctrl.pending.length && !state.peers.has(state.ctrl.pending[0])) state.ctrl.pending.shift();
  const id = state.ctrl.pending[0];
  if (!id) {
    modal.classList.add('hidden');
    telinha.controlPending(false);
    updateOverlay();
    return;
  }
  const p = state.peers.get(id);
  $('#ctrlPromptText').textContent = `${p.name} quer controlar o mouse e o teclado da sua tela.`;
  $('#ctrlPromptWarn').textContent = state.ctrl.granted && state.peers.get(state.ctrl.granted)
    ? `Se aceitar, ${state.peers.get(state.ctrl.granted).name} para de controlar.`
    : '';
  modal.classList.remove('hidden');
  telinha.controlPending(true);
  beep('join');
  updateOverlay();
}

async function answerCtrl(accept) {
  const id = state.ctrl.pending.shift();
  const p = id && state.peers.get(id);
  if (p) {
    if (accept && sharingWholeScreen()) {
      if (state.ctrl.granted && state.ctrl.granted !== id) revokeControl(null, true);
      const res = await telinha.controlStart(state.screenSel.sourceId);
      if (res.ok) {
        state.ctrl.granted = id;
        send(p, { t: 'ctrl-grant' });
        addSystem(`${p.name} está controlando sua tela. Ctrl+Alt+X para parar a qualquer momento.`);
      } else {
        send(p, { t: 'ctrl-deny', reason: 'Não deu pra liberar o controle: ' + res.error });
        toast(res.error, 'error');
      }
    } else {
      send(p, { t: 'ctrl-deny', reason: `${state.name} recusou o pedido de controle.` });
    }
  }
  showCtrlPrompt();
  updateCtrlBanner();
  updateControls();
}

// Corta o controle. notify = avisar quem controlava.
function revokeControl(message, notify = true) {
  const id = state.ctrl.granted;
  if (!id) return;
  state.ctrl.granted = null;
  telinha.controlStop();
  drawAnnot(state.myId, { type: 'ctrl-ptr', from: id, x: null });
  const p = state.peers.get(id);
  if (p && notify) send(p, { t: 'ctrl-revoke' });
  if (message !== null) addSystem(message || `Você encerrou o controle de ${p ? p.name : 'outra pessoa'}.`);
  updateCtrlBanner();
  updateOverlay();
  updateControls();
}

function denyAllPending(reason) {
  const list = state.ctrl.pending;
  state.ctrl.pending = [];
  for (const id of list) {
    const p = state.peers.get(id);
    if (p) send(p, { t: 'ctrl-deny', reason });
  }
  if (list.length) showCtrlPrompt();
}

function onCtrlInput(p, d) {
  if (state.ctrl.granted !== p.id) return;
  switch (d.k) {
    case 'm': {
      const x = Number(d.x);
      const y = Number(d.y);
      telinha.controlInput({ k: 'm', x, y });
      drawAnnot(state.myId, { type: 'ctrl-ptr', from: p.id, name: p.name, color: colorFor(p.name), x, y });
      break;
    }
    case 'd':
    case 'u':
      if ([0, 1, 2].includes(d.b)) telinha.controlInput({ k: d.k, b: d.b });
      break;
    case 'w':
      telinha.controlInput({ k: 'w', d: Math.sign(Number(d.d) || 0) * 120 });
      break;
    case 'kd':
    case 'ku': {
      const sc = SCANCODES[d.c];
      if (sc) telinha.controlInput({ k: d.k, sc: sc[0], ext: sc[1] });
      break;
    }
    case 'reset':
      telinha.controlInput({ k: 'reset' });
      break;
  }
}

// Aviso na barra do app e por cima da tela (camada fora da transmissão).
function updateCtrlBanner() {
  const bar = $('#ctrlBar');
  let text = '';
  let tone = '';
  const pendingP = state.ctrl.pending.length && state.peers.get(state.ctrl.pending[0]);
  const grantedP = state.ctrl.granted && state.peers.get(state.ctrl.granted);
  if (pendingP) {
    text = `🖱 ${pendingP.name} quer controlar sua tela · Ctrl+Alt+Y aceita · Ctrl+Alt+N recusa`;
    tone = 'warn';
  } else if (grantedP) {
    text = `🖱 ${grantedP.name} está controlando sua tela · Ctrl+Alt+X para parar`;
    tone = 'live';
  }
  telinha.overlayEvent({ type: 'banner', text, tone });
  bar.classList.toggle('hidden', !grantedP);
  if (grantedP) $('#ctrlBarText').textContent = `${grantedP.name} está controlando sua tela.`;
}

function toggleCtrlAllow(v) {
  state.ctrlAllow = v;
  savePref('ctrlAllow', v ? '1' : '0');
  if (!v) {
    revokeControl('Você desligou os pedidos de controle; o controle acabou.', true);
    denyAllPending(`${state.name} desligou os pedidos de controle.`);
  }
  if (state.local.screen) broadcastSharing('screen');
}

telinha.onControlShortcut((action) => {
  if (action === 'revoke') revokeControl(null, true);
  else if (action === 'accept' && state.ctrl.pending.length) answerCtrl(true);
  else if (action === 'deny' && state.ctrl.pending.length) answerCtrl(false);
});
telinha.onControlEnded(() => revokeControl('O controle parou (o programa de controle fechou).', true));

// ---- quem assiste / controla ----

function requestControl(t) {
  const p = state.peers.get(t.peerId);
  if (!p) return;
  if (state.ctrl.controlling === p.id) { stopControlling(); return; }
  if (state.ctrl.asking) return;
  const last = state.ctrl.cooldown.get(p.id) || 0;
  if (Date.now() - last < 15000) {
    toast('Espere uns segundos antes de pedir de novo.', 'error');
    return;
  }
  state.ctrl.asking = p.id;
  send(p, { t: 'ctrl-req' });
  toast(`Pedido enviado. Esperando ${p.name} aceitar…`);
  updateCtrlButtons();
  setTimeout(() => {
    if (state.ctrl.asking === p.id) {
      state.ctrl.asking = null;
      updateCtrlButtons();
      toast(`${p.name} não respondeu ao pedido de controle.`, 'error');
    }
  }, 60000);
}

function startControlling(p) {
  state.ctrl.asking = null;
  state.ctrl.controlling = p.id;
  const t = tiles.get(tileKey(p.id, 'screen'));
  if (t) {
    setDrawMode(t, false);
    t.el.classList.add('controlling');
    state.focusKey = t.key;
    updateStageUI();
    t.el.querySelector('.ctrl-catch').focus();
  }
  addSystem(`Você está controlando a tela de ${p.name}. Clique no vídeo e use mouse e teclado; Ctrl+Alt+X ou o botão 🖱 param.`);
  updateCtrlButtons();
}

function stopControlling() {
  const id = state.ctrl.controlling;
  if (!id) return;
  const p = state.peers.get(id);
  if (p) {
    send(p, { t: 'ci', k: 'reset' });
    send(p, { t: 'ctrl-release' });
  }
  endControlling('Você parou de controlar.');
}

function endControlling(message) {
  const id = state.ctrl.controlling;
  if (!id) return;
  state.ctrl.controlling = null;
  const t = tiles.get(tileKey(id, 'screen'));
  if (t) {
    t.el.classList.remove('controlling');
    if (t.layer) t.layer.handle({ type: 'ctrl-ptr', from: state.myId, x: null });
  }
  if (message) toast(message);
  updateCtrlButtons();
}

function updateCtrlButtons() {
  for (const t of tiles.values()) {
    const b = t.el.querySelector('.b-ctrl');
    if (!b) continue;
    const p = state.peers.get(t.peerId);
    const allowed = !!(p && p.sharing.screen && p.sharing.screen.ctrl);
    b.classList.toggle('hidden', !allowed && state.ctrl.controlling !== t.peerId);
    b.classList.toggle('on', state.ctrl.controlling === t.peerId);
    b.classList.toggle('waiting', state.ctrl.asking === t.peerId);
    const kbd = t.el.querySelector('.b-kbd');
    if (kbd) kbd.classList.toggle('hidden', state.ctrl.controlling !== t.peerId);
    const paste = t.el.querySelector('.b-paste');
    if (paste) paste.classList.toggle('hidden', state.ctrl.controlling !== t.peerId);
    const qchat = t.el.querySelector('.b-qchat');
    if (qchat) qchat.classList.toggle('hidden', state.ctrl.controlling !== t.peerId);
    b.title = state.ctrl.controlling === t.peerId ? 'Parar de controlar'
      : state.ctrl.asking === t.peerId ? 'Esperando a pessoa aceitar…'
      : 'Pedir pra controlar essa tela (mouse e teclado)';
  }
}

function tapKey(p, code, shift = false) {
  if (shift) send(p, { t: 'ci', k: 'kd', c: 'ShiftLeft' });
  send(p, { t: 'ci', k: 'kd', c: code });
  send(p, { t: 'ci', k: 'ku', c: code });
  if (shift) send(p, { t: 'ci', k: 'ku', c: 'ShiftLeft' });
}

function typeText(p, text) {
  for (const ch of text.slice(0, 200)) {
    const keys = charToKeys(ch);
    if (keys) for (const [code, shift] of keys) tapKey(p, code, shift);
  }
}

// Captura mouse e teclado sobre o vídeo e manda pra quem está compartilhando.
function setupCtrlInput(t) {
  const catcher = t.el.querySelector('.ctrl-catch');
  const held = new Set();
  const buttons = new Set();
  let lastMove = 0;
  const target = () => (state.ctrl.controlling === t.peerId ? state.peers.get(t.peerId) : null);
  const norm = (e) => {
    const rect = t.video.getBoundingClientRect();
    const cr = contentRect(t.video, rect);
    const x = (e.clientX - rect.left - cr.x) / cr.w;
    const y = (e.clientY - rect.top - cr.y) / cr.h;
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  };
  const releaseAll = () => {
    const p = target();
    if (p && (held.size || buttons.size)) send(p, { t: 'ci', k: 'reset' });
    held.clear();
    buttons.clear();
  };
  const round = (v) => Math.round(v * 100000) / 100000;
  const sendMove = (p, e, force) => {
    const now = performance.now();
    if (!force && now - lastMove < 16) return;
    lastMove = now;
    const [x, y] = norm(e);
    send(p, { t: 'ci', k: 'm', x: round(x), y: round(y) });
    if (t.layer) t.layer.handle({ type: 'ctrl-ptr', from: state.myId, name: 'Você', color: myPtrColor(), x, y });
  };
  const click = (p, b) => {
    send(p, { t: 'ci', k: 'd', b });
    send(p, { t: 'ci', k: 'u', b });
  };

  // ---- toque (celular): tocar = clique, segurar = botão direito, arrastar = arrastar,
  //      dois dedos = rolar ----
  const touches = new Map();
  let touch = null;        // { id, sx, sy, dragging, long, timer }
  let scrollY = null;
  const avgY = () => [...touches.values()].reduce((a, v) => a + v.y, 0) / touches.size;
  const endTouch = (p) => {
    if (!touch) return;
    clearTimeout(touch.timer);
    if (touch.dragging) { send(p, { t: 'ci', k: 'u', b: 0 }); buttons.delete(0); }
    touch = null;
  };
  const touchDown = (e, p) => {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    catcher.setPointerCapture(e.pointerId);
    if (touches.size >= 2) {
      endTouch(p);
      scrollY = avgY();
      return;
    }
    sendMove(p, e, true);
    touch = { id: e.pointerId, sx: e.clientX, sy: e.clientY, dragging: false, long: false };
    touch.timer = setTimeout(() => {
      if (touch && !touch.dragging) {
        touch.long = true;
        click(p, 2);
        if (navigator.vibrate) navigator.vibrate(25);
      }
    }, 550);
  };
  const touchMove = (e, p) => {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size >= 2) {
      const y = avgY();
      if (scrollY !== null && Math.abs(y - scrollY) > 28) {
        send(p, { t: 'ci', k: 'w', d: y > scrollY ? 120 : -120 });
        scrollY = y;
      }
      return;
    }
    if (!touch || touch.id !== e.pointerId || touch.long) return;
    if (!touch.dragging && Math.hypot(e.clientX - touch.sx, e.clientY - touch.sy) > 12) {
      touch.dragging = true;
      clearTimeout(touch.timer);
      send(p, { t: 'ci', k: 'd', b: 0 });
      buttons.add(0);
    }
    if (touch.dragging) sendMove(p, e);
  };
  const touchUp = (e, p) => {
    touches.delete(e.pointerId);
    if (touches.size < 2) scrollY = null;
    if (!touch || touch.id !== e.pointerId) return;
    clearTimeout(touch.timer);
    if (touch.dragging) {
      sendMove(p, e, true);
      send(p, { t: 'ci', k: 'u', b: 0 });
      buttons.delete(0);
    } else if (!touch.long) {
      click(p, 0);
    }
    touch = null;
  };

  catcher.addEventListener('pointermove', (e) => {
    const p = target();
    if (!p) return;
    if (e.pointerType === 'touch') touchMove(e, p);
    else sendMove(p, e);
  });
  catcher.addEventListener('pointerdown', (e) => {
    const p = target();
    if (!p || e.button > 2) return;
    e.preventDefault();
    if (e.pointerType === 'touch') { touchDown(e, p); return; }
    catcher.focus();
    catcher.setPointerCapture(e.pointerId);
    sendMove(p, e, true);
    send(p, { t: 'ci', k: 'd', b: e.button });
    buttons.add(e.button);
  });
  catcher.addEventListener('pointerup', (e) => {
    const p = target();
    if (!p || e.button > 2) return;
    if (e.pointerType === 'touch') { touchUp(e, p); return; }
    send(p, { t: 'ci', k: 'u', b: e.button });
    buttons.delete(e.button);
  });
  catcher.addEventListener('pointercancel', (e) => {
    const p = target();
    touches.delete(e.pointerId);
    if (p) endTouch(p);
  });

  // ---- teclado do celular: digita no PC ----
  const kbd = t.el.querySelector('.ctrl-kbd');
  if (kbd) {
    const SENTINEL = ' '; // um espaço fixo no campo pra perceber o "apagar" do teclado virtual
    const resetKbd = () => { kbd.value = SENTINEL; };
    resetKbd();
    kbd.addEventListener('keydown', (e) => {
      const p = target();
      if (!p) return;
      // Teclado físico (ou o do PC no emulador): manda a tecla direto.
      if (e.keyCode !== 229 && SCANCODES[e.code]) {
        e.preventDefault();
        held.add(e.code);
        send(p, { t: 'ci', k: 'kd', c: e.code });
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); tapKey(p, 'Enter'); }
    });
    kbd.addEventListener('keyup', (e) => {
      const p = target();
      if (!p || e.keyCode === 229 || !SCANCODES[e.code] || !held.has(e.code)) return;
      e.preventDefault();
      held.delete(e.code);
      send(p, { t: 'ci', k: 'ku', c: e.code });
    });
    kbd.addEventListener('input', () => {
      const p = target();
      const v = kbd.value;
      if (p) {
        if (v.length < SENTINEL.length) tapKey(p, 'Backspace');
        else typeText(p, v.slice(SENTINEL.length));
      }
      resetKbd();
    });
    kbd.addEventListener('blur', resetKbd);
    const kbdBtn = t.el.querySelector('.b-kbd');
    if (kbdBtn) kbdBtn.addEventListener('click', () => { kbd.focus(); kbd.setSelectionRange(1, 1); });
  }
  catcher.addEventListener('wheel', (e) => {
    const p = target();
    if (!p) return;
    e.preventDefault();
    if (e.deltaY) send(p, { t: 'ci', k: 'w', d: e.deltaY < 0 ? 120 : -120 });
  }, { passive: false });
  catcher.addEventListener('contextmenu', (e) => e.preventDefault());
  catcher.addEventListener('keydown', (e) => {
    const p = target();
    if (!p) return;
    if (e.ctrlKey && e.altKey && e.code === 'KeyX') {
      e.preventDefault();
      releaseAll();
      stopControlling();
      return;
    }
    if (e.ctrlKey && e.altKey && e.code === 'KeyT') {
      e.preventDefault();
      releaseAll();
      openQuickChat();
      return;
    }
    e.preventDefault();
    if (!SCANCODES[e.code]) return;
    held.add(e.code);
    send(p, { t: 'ci', k: 'kd', c: e.code });
  });
  catcher.addEventListener('keyup', (e) => {
    const p = target();
    if (!p) return;
    e.preventDefault();
    if (!SCANCODES[e.code]) return;
    held.delete(e.code);
    send(p, { t: 'ci', k: 'ku', c: e.code });
  });
  // Saiu da janela/vídeo com tecla ou botão apertado: solta tudo do outro lado.
  catcher.addEventListener('blur', releaseAll);
}

/* ---------------------------------------------------------------- câmera */

async function startCamera(deviceId) {
  if (!canShareMe()) {
    toast('O host não permite que você compartilhe nesta sala.', 'error');
    return;
  }
  if (state.local.camera) stopCamera();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
      audio: false,
    });
  } catch (e) {
    if (deviceId && e.name === 'OverconstrainedError') return startCamera('');
    const msg = e.name === 'NotFoundError' ? 'Nenhuma câmera encontrada.'
      : e.name === 'NotReadableError' ? 'A câmera está sendo usada por outro programa.'
      : 'Não consegui abrir a câmera: ' + e.message;
    toast(msg, 'error');
    return;
  }
  if (!canShareMe() || !state.peer) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = 'motion';
  vt.addEventListener('ended', () => { if (state.local.camera === stream) stopCamera(); });
  state.cameraId = vt.getSettings().deviceId || deviceId || '';
  savePref('cameraId', state.cameraId);

  state.local.camera = stream;
  addTile({ key: tileKey('me', 'camera'), kind: 'camera', local: true, stream, peerId: null });
  broadcastSharing('camera');
  for (const p of state.peers.values()) callPeer(p, 'camera');
  await refreshCameraList();
  updateControls();
  updatePeopleUI();
}

function stopCamera() {
  const s = state.local.camera;
  if (!s) return;
  state.local.camera = null;
  s.getTracks().forEach((t) => t.stop());
  broadcastSharing('camera');
  for (const p of state.peers.values()) {
    p.unsub.camera = false;
    if (p.out.camera) {
      try { p.out.camera.close(); } catch {}
      delete p.out.camera;
    }
  }
  removeTile(tileKey('me', 'camera'));
  updateControls();
  updatePeopleUI();
}

async function refreshCameraList() {
  const sel = $('#camSelect');
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  sel.innerHTML = '';
  devices.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Câmera ${i + 1}`;
    sel.appendChild(o);
  });
  sel.value = state.cameraId;
  sel.dataset.count = devices.length;
}

/* ---------------------------------------------------------------- tiles */

function tileKey(peerId, kind) {
  return `${peerId}:${kind}`;
}

const ICON_FOCUS = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M3 5v4h2V5h4V3H5a2 2 0 0 0-2 2zm2 10H3v4a2 2 0 0 0 2 2h4v-2H5v-4zm14 4h-4v2h4a2 2 0 0 0 2-2v-4h-2v4zm0-16h-4v2h4v4h2V5a2 2 0 0 0-2-2z"/></svg>';
const ICON_FULL = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>';
const ICON_VOL = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/></svg>';
const ICON_PIP = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19 11h-8v6h8v-6zm4 8V5a2 2 0 0 0-2-2H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2zm-2 0H3V5h18v14z"/></svg>';
const ICON_EYE = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zM12 17a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/></svg>';
const ICON_PEN = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';
const ICON_MOUSE = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M13 1.07V9h7c0-4.08-3.05-7.44-7-7.93zM4 15c0 4.42 3.58 8 8 8s8-3.58 8-8v-4H4v4zm7-13.93C7.05 1.56 4 4.92 4 9h7V1.07z"/></svg>';
const ICON_KBD = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M20 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z"/></svg>';
const ICON_HIDE = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
const ICON_SHOT = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 3 7.17 5H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.17L15 3H9zm3 15a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-2a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/></svg>';
const ICON_PASTE = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19 2h-4.18C14.4.84 13.3 0 12 0S9.6.84 9.18 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-7 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm7 18H5V4h2v3h10V4h2v16z"/></svg>';
const ICON_QCHAT = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 14H5.2L4 17.2V4h16v12z"/></svg>';

function addTile({ key, kind, local, stream, peerId }) {
  let t = tiles.get(key);
  if (!t) {
    const el = document.createElement('div');
    el.className = `tile ${kind}${local ? ' local' : ''}`;
    const pipOk = !local && document.pictureInPictureEnabled;
    const isScreen = kind === 'screen';
    el.innerHTML = `
      <video autoplay playsinline></video>
      ${isScreen ? '<canvas class="annot"></canvas>' : ''}
      ${isScreen && !local ? '<div class="annot-catch"></div><div class="ctrl-catch" tabindex="0"></div><div class="draw-tools"></div>' : ''}
      ${isScreen && !local && IS_MOBILE ? '<input class="ctrl-kbd" type="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" aria-label="Teclado do controle">' : ''}
      <div class="tile-label"><span class="live"></span><span class="lbl"></span><span class="stats"></span><button class="zoom-reset hidden" title="Voltar zoom pra 100%"></button></div>
      <div class="tile-bar">
        <span class="vol hidden" title="Volume">${ICON_VOL}<input type="range" min="0" max="1" step="0.01"></span>
        <span></span>
        <span class="tile-actions">
          ${isScreen && !local && IS_MOBILE ? `<button class="icon-btn b-kbd hidden" title="Abrir o teclado pra digitar no PC">${ICON_KBD}</button>` : ''}
          ${isScreen && !local ? `<button class="icon-btn b-paste hidden" title="Colar texto da área de transferência no PC controlado">${ICON_PASTE}</button>` : ''}
          ${isScreen && !local ? `<button class="icon-btn b-qchat hidden" title="Mensagem rápida no mouse (Ctrl+Alt+T)">${ICON_QCHAT}</button>` : ''}
          ${isScreen && !local ? `<button class="icon-btn b-ctrl hidden" title="Pedir pra controlar essa tela">${ICON_MOUSE}</button>` : ''}
          ${isScreen && !local ? `<button class="icon-btn b-annot hidden" title="Apontar/desenhar na tela">${ICON_PEN}</button>` : ''}
          ${local && isScreen ? `<button class="icon-btn b-preview" title="Ocultar/mostrar minha prévia">${ICON_EYE}</button>` : ''}
          <button class="icon-btn b-shot" title="Tirar print deste vídeo (copia pro clipboard)">${ICON_SHOT}</button>
          ${pipOk ? `<button class="icon-btn b-pip" title="Janela flutuante (por cima de tudo)">${ICON_PIP}</button>` : ''}
          <button class="icon-btn b-focus" title="Destacar">${ICON_FOCUS}</button>
          <button class="icon-btn b-full" title="Tela cheia">${ICON_FULL}</button>
          ${!local ? `<button class="icon-btn b-hide" title="Tirar da minha tela (para de receber)">${ICON_HIDE}</button>` : ''}
        </span>
      </div>`;
    const video = el.querySelector('video');
    video.muted = !!local;
    const range = el.querySelector('.vol input');
    range.value = volumes.has(peerId) ? volumes.get(peerId) : 1;
    video.volume = Number(range.value);
    range.addEventListener('input', () => {
      video.volume = Number(range.value);
      if (peerId) volumes.set(peerId, video.volume);
    });
    t = { key, el, video, kind, local, peerId, stream, lastFrames: 0, layer: null };
    el.querySelector('.b-focus').addEventListener('click', () => toggleFocus(key));
    el.querySelector('.b-full').addEventListener('click', () => toggleFullscreen(el));
    const pip = el.querySelector('.b-pip');
    if (pip) pip.addEventListener('click', () => togglePip(video));
    const prev = el.querySelector('.b-preview');
    if (prev) prev.addEventListener('click', () => setHidePreview(!state.hidePreview));
    const hide = el.querySelector('.b-hide');
    if (hide) hide.addEventListener('click', () => hideRemote(peerId, kind));
    const annotBtn = el.querySelector('.b-annot');
    if (annotBtn) annotBtn.addEventListener('click', () => setDrawMode(t, !el.classList.contains('drawing')));
    const ctrlBtn = el.querySelector('.b-ctrl');
    if (ctrlBtn) ctrlBtn.addEventListener('click', () => requestControl(t));
    const pasteBtn = el.querySelector('.b-paste');
    if (pasteBtn) pasteBtn.addEventListener('click', () => pasteToRemote(t));
    const qchatBtn = el.querySelector('.b-qchat');
    if (qchatBtn) qchatBtn.addEventListener('click', () => openQuickChat());
    const shotBtn = el.querySelector('.b-shot');
    if (shotBtn) shotBtn.addEventListener('click', () => takeTileScreenshot(t));
    if (el.querySelector('.ctrl-catch')) setupCtrlInput(t);
    video.addEventListener('dblclick', () => toggleFullscreen(el));
    if (IS_MOBILE) {
      // Sem "passar o mouse" no celular: tocar no vídeo mostra os botões por uns segundos.
      video.addEventListener('click', () => {
        el.classList.add('bar-on');
        clearTimeout(el.barTimer);
        el.barTimer = setTimeout(() => el.classList.remove('bar-on'), 4000);
      });
    }
    const canvas = el.querySelector('canvas.annot');
    if (canvas) t.layer = new AnnotLayer(canvas, () => contentRect(video));
    if (el.querySelector('.annot-catch')) setupAnnotInput(t);
    if (isScreen) setupTileZoom(t);
    tiles.set(key, t);
    $('#grid').appendChild(el);
  }
  t.stream = stream;
  applyPreview(t);

  const updateVol = () => {
    const p = peerId && state.peers.get(peerId);
    const hasAudio = !local && (kind === 'screen' ? !!(p && p.sharing.screen && p.sharing.screen.audio) : stream.getAudioTracks().length > 0);
    t.el.querySelector('.vol').classList.toggle('hidden', !hasAudio);
  };
  t.updateVol = updateVol;
  updateVol();
  if (!local && kind === 'screen') updateRemoteTileExtras(t, state.peers.get(peerId));

  refreshTileLabel(t);
  updateStageUI();
}

function setupTileZoom(t) {
  const z = { s: 1, x: 0, y: 0 };
  t.zoom = z;
  const canvas = t.el.querySelector('canvas.annot');
  const badge = t.el.querySelector('.zoom-reset');
  const apply = () => {
    const W = t.el.clientWidth || 1;
    const H = t.el.clientHeight || 1;
    const maxX = Math.max(0, (W * (z.s - 1)) / 2);
    const maxY = Math.max(0, (H * (z.s - 1)) / 2);
    z.x = Math.max(-maxX, Math.min(maxX, z.x));
    z.y = Math.max(-maxY, Math.min(maxY, z.y));
    const tf = z.s > 1.01 ? `translate(${z.x.toFixed(1)}px, ${z.y.toFixed(1)}px) scale(${z.s.toFixed(3)})` : '';
    t.video.style.transform = tf;
    if (canvas) canvas.style.transform = tf;
    t.el.classList.toggle('zoomed', z.s > 1.01);
    if (badge) {
      badge.classList.toggle('hidden', z.s <= 1.01);
      badge.textContent = `${z.s.toFixed(1)}× ↺`;
    }
  };
  const reset = () => { z.s = 1; z.x = 0; z.y = 0; apply(); };
  t.resetZoom = reset;
  if (badge) badge.addEventListener('click', (e) => { e.stopPropagation(); reset(); });

  t.el.addEventListener('wheel', (e) => {
    if (t.el.classList.contains('controlling') && !e.ctrlKey) return;
    if (!e.ctrlKey && z.s <= 1.01 && t.el.classList.contains('drawing')) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const prevS = z.s;
    z.s = Math.max(1, Math.min(4, prevS * factor));
    if (z.s <= 1.02) { reset(); return; }
    const rect = t.el.getBoundingClientRect();
    const cx = e.clientX - rect.left - rect.width / 2;
    const cy = e.clientY - rect.top - rect.height / 2;
    const ratio = z.s / prevS;
    z.x = cx - (cx - z.x) * ratio;
    z.y = cy - (cy - z.y) * ratio;
    apply();
  }, { passive: false });

  let pan = null;
  const pinchPts = new Map();
  let pinch = null;
  t.el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.tile-bar, .draw-tools, .zoom-reset')) return;
    if (e.pointerType === 'touch' && !t.el.classList.contains('drawing') && !t.el.classList.contains('controlling')) {
      pinchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinchPts.size === 2) {
        pan = null;
        const [a, b] = [...pinchPts.values()];
        pinch = {
          dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
          s0: z.s,
          x0: z.x,
          y0: z.y,
          mx: (a.x + b.x) / 2,
          my: (a.y + b.y) / 2,
        };
        return;
      }
    }
    if (z.s <= 1.01) return;
    const isMiddle = e.button === 1;
    const canDrag = isMiddle || (e.button === 0 && !t.el.classList.contains('drawing') && !t.el.classList.contains('controlling'));
    if (!canDrag) return;
    e.preventDefault();
    pan = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: z.x, oy: z.y };
    t.el.setPointerCapture(e.pointerId);
  });
  t.el.addEventListener('pointermove', (e) => {
    if (pinchPts.has(e.pointerId)) {
      pinchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch && pinchPts.size === 2) {
        const [a, b] = [...pinchPts.values()];
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        z.s = Math.max(1, Math.min(4, pinch.s0 * (dist / pinch.dist)));
        if (z.s <= 1.02) { reset(); return; }
        z.x = pinch.x0 + (mx - pinch.mx);
        z.y = pinch.y0 + (my - pinch.my);
        apply();
        return;
      }
    }
    if (!pan || e.pointerId !== pan.id) return;
    z.x = pan.ox + (e.clientX - pan.sx);
    z.y = pan.oy + (e.clientY - pan.sy);
    apply();
  });
  const endPan = (e) => {
    pinchPts.delete(e.pointerId);
    if (pinchPts.size < 2) pinch = null;
    if (!pan || e.pointerId !== pan.id) return;
    pan = null;
    try { t.el.releasePointerCapture(e.pointerId); } catch {}
  };
  t.el.addEventListener('pointerup', endPan);
  t.el.addEventListener('pointercancel', endPan);
}

// Mostra/esconde o volume e o lápis conforme o que a pessoa está mandando.
function updateRemoteTileExtras(t, p) {
  if (!p) return;
  if (t.updateVol) t.updateVol();
  const allowed = !!(p.sharing.screen && p.sharing.screen.annot);
  const b = t.el.querySelector('.b-annot');
  if (b) b.classList.toggle('hidden', !allowed);
  if (!allowed) {
    setDrawMode(t, false);
    if (t.layer) t.layer.clear();
  }
  updateCtrlButtons();
}

// Prévia da minha própria tela: dá pra esconder pra economizar PC.
function applyPreview(t) {
  const hide = t.local && t.kind === 'screen' && state.hidePreview;
  let overlay = t.el.querySelector('.preview-off');
  if (hide) {
    t.video.srcObject = null;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'preview-off';
      overlay.innerHTML = '<b>Você está compartilhando</b><span>Prévia oculta pra economizar o PC</span>';
      t.el.insertBefore(overlay, t.el.querySelector('.tile-label'));
    }
  } else {
    if (overlay) overlay.remove();
    if (t.video.srcObject !== t.stream) t.video.srcObject = t.stream;
    t.video.play().catch(() => {});
  }
}

function setHidePreview(hide) {
  state.hidePreview = hide;
  savePref('hidePreview', hide ? '1' : '0');
  const t = tiles.get(tileKey('me', 'screen'));
  if (t) applyPreview(t);
}

async function togglePip(video) {
  try {
    if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch (e) {
    toast('Não consegui abrir a janela flutuante: ' + e.message, 'error');
  }
}

function refreshTileLabel(t) {
  const who = t.local ? 'Você' : (state.peers.get(t.peerId) || {}).name || '…';
  t.el.querySelector('.lbl').textContent = `${who} · ${t.kind === 'screen' ? 'Tela' : 'Câmera'}`;
}

function refreshTileLabels(peerId) {
  for (const t of tiles.values()) if (t.peerId === peerId) refreshTileLabel(t);
}

// Resolução e FPS reais de cada vídeo recebido.
setInterval(() => {
  for (const t of tiles.values()) {
    if (t.local || !t.video.srcObject) continue;
    const q = t.video.getVideoPlaybackQuality();
    const fps = q.totalVideoFrames - t.lastFrames;
    t.lastFrames = q.totalVideoFrames;
    t.el.querySelector('.stats').textContent = t.video.videoHeight ? `${t.video.videoHeight}p · ${fps} fps` : '';
  }
}, 1000);

function removeTile(key) {
  const t = tiles.get(key);
  if (!t) return;
  if (t.kind === 'screen' && t.peerId && state.ctrl.controlling === t.peerId) stopControlling();
  if (document.fullscreenElement === t.el) document.exitFullscreen().catch(() => {});
  if (document.pictureInPictureElement === t.video) document.exitPictureInPicture().catch(() => {});
  t.video.srcObject = null;
  t.el.remove();
  tiles.delete(key);
  if (state.focusKey === key) state.focusKey = null;
  updateStageUI();
}

function toggleFocus(key) {
  state.focusKey = state.focusKey === key ? null : key;
  updateStageUI();
}

function toggleFullscreen(el) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else el.requestFullscreen().catch(() => {});
}

function updateStageUI() {
  const focusArea = $('#focusArea');
  const grid = $('#grid');
  const focused = state.focusKey ? tiles.get(state.focusKey) : null;
  if (!focused) state.focusKey = null;
  for (const t of tiles.values()) {
    const target = t === focused ? focusArea : grid;
    if (t.el.parentElement !== target) {
      target.appendChild(t.el);
      if (t.video.srcObject) t.video.play().catch(() => {});
    }
    t.el.querySelector('.b-focus').title = t === focused ? 'Voltar pra grade' : 'Destacar';
  }
  $('#stage').classList.toggle('focus-mode', !!focused);
  focusArea.classList.toggle('hidden', !focused);
  const anyHidden = !$('#hiddenBar').classList.contains('hidden');
  $('#emptyState').classList.toggle('hidden', tiles.size > 0);
  $('#emptyState').classList.toggle('with-hidden', anyHidden);
  layoutGrid();
}

// Escolhe o número de colunas que deixa os vídeos (16:9) o maior possível.
function layoutGrid() {
  const grid = $('#grid');
  const items = [...grid.children];
  if ($('#stage').classList.contains('focus-mode') || !items.length) {
    grid.style.gridTemplateColumns = '';
    return;
  }
  const gap = 10;
  const W = grid.clientWidth;
  const H = grid.clientHeight;
  const n = items.length;
  let best = { w: 0, cols: 1 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = Math.min((W - gap * (cols - 1)) / cols, ((H - gap * (rows - 1)) / rows) * 16 / 9);
    if (w > best.w) best = { w, cols };
  }
  grid.style.gridTemplateColumns = `repeat(${best.cols}, ${Math.max(160, Math.floor(best.w))}px)`;
}

new ResizeObserver(() => layoutGrid()).observe(document.getElementById('stage'));

/* ---------------------------------------------------------------- reações */

function sendReaction(emoji) {
  const now = Date.now();
  if (now - state.lastReact < 350) return;
  state.lastReact = now;
  broadcast({ t: 'react', emoji });
  showReaction(emoji, 'Você');
}

function showReaction(emoji, who) {
  const layer = $('#reactions');
  if (sharingWholeScreen() && state.overlayReactions) {
    telinha.overlayEvent({ type: 'react', emoji, name: who });
  }
  if (layer.childElementCount > 25) return;
  const el = document.createElement('div');
  el.className = 'reaction';
  el.style.left = 6 + Math.random() * 30 + '%';
  const e = document.createElement('span');
  e.className = 'emo';
  e.textContent = emoji;
  const w = document.createElement('span');
  w.className = 'who';
  w.textContent = who;
  el.append(e, w);
  layer.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
}

/* ---------------------------------------------------------------- UI da sala */

function enterRoom(message) {
  state.inRoom = true;
  $('#home').classList.add('hidden');
  $('#room').classList.remove('hidden');
  $('#codeText').textContent = state.code;
  $('#emptyCode').textContent = state.code;
  $('#roleBadge').classList.toggle('hidden', !state.amHost);
  $('#lockBadge').classList.toggle('hidden', !state.room.settings.locked);
  document.title = `Telinha Café · ${state.code}`;
  $('#chatLog').innerHTML = '';
  addSystem(message);
  setHomeStatus('');
  renderHiddenBar();
  updateControls();
  updatePeopleUI();
  updateStageUI();
}

function leaveRoom(reason) {
  if (state.leaving) return;
  state.leaving = true;
  state.inRoom = false;
  stopControlling();
  state.ctrl.asking = null;
  releaseDoor(); // outra pessoa assume a porta
  broadcast({ t: 'bye' });
  stopScreen();
  stopCamera();
  closeQuickChat();
  toggleCinema(false);
  clearUnread();
  closePicker();
  closeSettings();
  closeMenus();
  setTimeout(() => {
    endSession();
    for (const key of [...tiles.keys()]) removeTile(key);
    state.focusKey = null;
    state.hidden.clear();
    renderHiddenBar();
    $('#room').classList.add('hidden');
    $('#home').classList.remove('hidden');
    document.title = 'Telinha Café';
    renderRecentRooms();
    setHomeStatus(reason || '', !!reason);
  }, 250);
}

function updateControls() {
  const sharing = !!state.local.screen;
  const cam = !!state.local.camera;
  const allowed = canShareMe();
  const why = allowed ? '' : 'O host não permite que você compartilhe';

  const sb = $('#screenBtn');
  sb.classList.toggle('on', sharing);
  sb.querySelector('span').textContent = sharing ? 'Parar tela' : 'Compartilhar tela';
  sb.disabled = !sharing && !allowed;
  sb.title = why;
  $('#switchBtn').classList.toggle('hidden', !sharing || IS_MOBILE);
  const pb = $('#pauseScreenBtn');
  if (pb) {
    pb.classList.toggle('hidden', !sharing || IS_MOBILE);
    pb.classList.toggle('on', state.screenPaused);
    pb.querySelector('span').textContent = state.screenPaused ? 'Retomar' : 'Pausar';
  }
  const ab = $('#annotBtn');
  ab.classList.toggle('hidden', !sharing || IS_MOBILE);
  ab.classList.toggle('on', state.annotAllow);
  ab.title = state.annotAllow
    ? 'Os amigos podem apontar/desenhar na sua tela (clique pra desativar)'
    : 'Ninguém pode apontar na sua tela (clique pra permitir)';
  const ql = $('#qualityLive');
  ql.classList.toggle('hidden', !sharing || IS_MOBILE);
  ql.value = state.quality;

  const cb = $('#camBtn');
  cb.classList.toggle('on', cam);
  cb.querySelector('span').textContent = cam ? 'Desligar câmera' : 'Câmera';
  cb.disabled = !cam && !allowed;
  cb.title = why;
  $('#camSelect').classList.toggle('hidden', !cam || Number($('#camSelect').dataset.count || 0) < 2);
  if (telinha.setTrayState) {
    telinha.setTrayState({ sharing, paused: state.screenPaused, controlling: !!state.ctrl.granted });
  }
}

function pingClass(rtt) {
  if (rtt == null) return '';
  return rtt < 80 ? 'good' : rtt < 180 ? 'mid' : 'bad';
}

function updatePingUI(p) {
  const el = document.querySelector(`#peopleList li[data-id="${CSS.escape(p.id)}"] .ping`);
  if (el) {
    el.textContent = p.rtt == null ? '' : `${p.rtt} ms`;
    el.className = 'ping ' + pingClass(p.rtt);
  }
}

function updatePeopleUI() {
  const list = $('#peopleList');
  if (!list) return;
  list.innerHTML = '';
  const people = [{
    id: state.myId, name: state.name, avatar: state.avatar, me: true, host: state.amHost,
    screen: !!state.local.screen, camera: !!state.local.camera, blocked: !canShareMe() && !state.amHost,
  }];
  for (const p of state.peers.values()) {
    if (!p.helloed) continue;
    people.push({
      id: p.id, p, name: p.name, avatar: p.avatar, me: false, host: p.isHost, rtt: p.rtt,
      screen: !!p.sharing.screen, camera: !!p.sharing.camera, relay: p.relay,
      blocked: !canSharePeer(p), version: p.version,
    });
  }
  for (const person of people) {
    const li = document.createElement('li');
    li.dataset.id = person.id;
    const nm = document.createElement('span');
    nm.className = 'person-name';
    nm.textContent = person.name + (person.me ? ' (você)' : '');
    const tags = document.createElement('span');
    tags.className = 'person-tags';
    const addTag = (text, cls = '', title = '') => {
      const t = document.createElement('span');
      t.className = 'tag ' + cls;
      t.textContent = text;
      if (title) t.title = title;
      tags.appendChild(t);
    };
    if (person.host) addTag('host');
    if (person.screen) addTag('tela', 'on');
    if (person.camera) addTag('câmera', 'on');
    if (person.blocked && state.room && !state.room.settings.onlyHost) addTag('bloqueado', 'blocked');
    if (person.relay) addTag('via servidor', '', 'A conexão com essa pessoa passa por um servidor de retransmissão (a rede não permitiu conexão direta). Funciona, mas pode ter mais atraso.');
    if (person.version && cmpVersion(person.version, state.appVersion) !== 0) addTag('v' + person.version, 'blocked', 'Versão diferente da sua');
    const ping = document.createElement('span');
    ping.className = 'ping ' + pingClass(person.rtt);
    ping.textContent = person.rtt == null || person.me ? '' : `${person.rtt} ms`;
    li.append(avatarNode(person.name, person.avatar), nm, tags, ping);
    if (state.amHost && !person.me && person.p) {
      li.classList.add('clickable');
      li.title = 'Clique pra moderar';
      li.addEventListener('click', (e) => {
        e.stopPropagation();
        openPersonMenu(person.p, li);
      });
    }
    list.appendChild(li);
  }
  $('#peopleCount').textContent = `(${people.length}/${MAX_PEOPLE})`;
  const hostHere = state.amHost || [...state.peers.values()].some((p) => p.isHost);
  $('#hostAway').classList.toggle('hidden', hostHere);
}

/* ---------------------------------------------------------------- chat */

function openExternalUrl(url) {
  if (!/^https?:\/\//i.test(url)) return;
  if (telinha.openExternal) telinha.openExternal(url);
  else window.open(url, '_blank', 'noopener');
}

function renderRichText(container, text) {
  for (const part of splitChatLinks(text)) {
    if (part.type === 'link') {
      const a = document.createElement('a');
      a.className = 'chat-link';
      a.href = '#';
      a.textContent = part.value;
      a.title = part.value;
      a.addEventListener('click', (e) => { e.preventDefault(); openExternalUrl(part.value); });
      container.appendChild(a);
    } else {
      container.appendChild(document.createTextNode(part.value));
    }
  }
}

function isGroupedMsg(senderKey) {
  const log = $('#chatLog');
  const prev = log && log.lastElementChild;
  if (!prev || prev.classList.contains('system')) return false;
  const prevTs = Number(prev.dataset.ts || 0);
  return prev.dataset.from === senderKey && Date.now() - prevTs < 120000;
}

function buildChatShell(from, mine) {
  const senderKey = mine ? 'me' : (from && from.id) || 'other';
  const name = mine ? state.name : from.name;
  const avatar = mine ? state.avatar : from.avatar;
  const grouped = isGroupedMsg(senderKey);
  const el = document.createElement('div');
  el.className = 'msg' + (grouped ? ' grouped' : '');
  el.dataset.from = senderKey;
  el.dataset.ts = String(Date.now());
  const body = document.createElement('div');
  body.className = 'msg-body';
  if (!grouped) {
    const who = document.createElement('span');
    who.className = 'who';
    who.style.color = colorFor(name);
    who.textContent = mine ? `${name} (você)` : name;
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = timeNow();
    body.append(who, when);
    el.append(avatarNode(name, avatar, 'sm'), body);
  } else {
    el.append(body);
  }
  return { el, body };
}

function bumpUnread() {
  if (!$('#side').classList.contains('collapsed')) return;
  state.unreadCount = Math.min(99, (state.unreadCount || 0) + 1);
  const dot = $('#unread');
  if (dot) {
    dot.textContent = state.unreadCount > 9 ? '9+' : String(state.unreadCount);
    dot.classList.remove('hidden');
  }
}

function clearUnread() {
  state.unreadCount = 0;
  const dot = $('#unread');
  if (dot) {
    dot.textContent = '';
    dot.classList.add('hidden');
  }
}

function addChat(from, text, mine) {
  const { el, body } = buildChatShell(from, mine);
  const txt = document.createElement('div');
  txt.className = 'text';
  renderRichText(txt, text);
  body.appendChild(txt);
  appendToChat(el);
  if (!mine) bumpUnread();
}

function addChatImage(from, dataUrl, mine) {
  const { el, body } = buildChatShell(from, mine);
  const img = new Image();
  img.className = 'chat-img';
  img.src = dataUrl;
  img.alt = 'Imagem enviada no chat';
  img.title = 'Clique pra ampliar';
  img.addEventListener('click', () => img.classList.toggle('expanded'));
  body.appendChild(img);
  appendToChat(el);
  if (!mine) bumpUnread();
}

function sendChatMessage(rawText) {
  const text = String(rawText || '').trim().slice(0, 500);
  if (!text || !state.inRoom) return;
  broadcast({ t: 'chat', text });
  addChat(null, text, true);
  showChatOnPointers(state.myId, 'Você', myPtrColor(), text);
}

function compressChatImage(file) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const max = 900;
      const s = Math.min(1, max / Math.max(img.width || 1, img.height || 1));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * s));
      c.height = Math.max(1, Math.round(img.height * s));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      let out = c.toDataURL('image/jpeg', 0.78);
      if (out.length > 200000) out = c.toDataURL('image/jpeg', 0.55);
      resolve(out.length < 220000 ? out : null);
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

function openQuickChat() {
  if (!state.inRoom) return;
  const bar = $('#quickChat');
  const inp = $('#quickChatInput');
  bar.classList.remove('hidden');
  inp.value = '';
  inp.focus();
}

function closeQuickChat() {
  const bar = $('#quickChat');
  if (bar) bar.classList.add('hidden');
}

function addSystem(text) {
  const el = document.createElement('div');
  el.className = 'msg system';
  el.textContent = text;
  appendToChat(el);
}

function appendToChat(el) {
  const log = $('#chatLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.appendChild(el);
  if (atBottom) log.scrollTop = log.scrollHeight;
}

/* ---------------------------------------------------------------- configurações */

function switchRow(label, hint, checked, onChange) {
  const row = document.createElement('label');
  row.className = 'switch-row';
  const text = document.createElement('span');
  text.textContent = label;
  if (hint) {
    const s = document.createElement('small');
    s.textContent = hint;
    text.appendChild(s);
  }
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(text, input);
  return row;
}

function settingsSection(title) {
  const div = document.createElement('div');
  const h = document.createElement('h4');
  h.textContent = title;
  div.appendChild(h);
  return div;
}

function renderSettings() {
  const body = $('#settingsBody');
  body.innerHTML = '';

  // Perfil
  const prof = settingsSection('Seu perfil');
  const row = document.createElement('div');
  row.className = 'profile-row';
  const pick = document.createElement('button');
  pick.className = 'avatar-pick';
  pick.title = 'Trocar foto';
  pick.appendChild(avatarNode(state.name, state.avatar, 'xl'));
  pick.addEventListener('click', async () => {
    const a = await pickAvatar();
    if (a) { setAvatar(a); renderSettings(); }
  });
  const field = document.createElement('label');
  field.className = 'field grow';
  field.innerHTML = '<span>Nome</span>';
  const nameIn = document.createElement('input');
  nameIn.maxLength = 24;
  nameIn.value = state.name;
  field.appendChild(nameIn);
  const save = document.createElement('button');
  save.className = 'btn';
  save.textContent = 'Salvar';
  save.addEventListener('click', () => {
    state.name = cleanName(nameIn.value);
    savePref('name', state.name);
    $('#nameInput').value = state.name;
    broadcast({ t: 'profile', name: state.name, avatar: state.avatar });
    updatePeopleUI();
    toast('Perfil atualizado');
  });
  row.append(pick, field, save);
  prof.appendChild(row);
  if (state.avatar) {
    const rm = document.createElement('button');
    rm.className = 'link';
    rm.textContent = 'remover foto';
    rm.style.marginTop = '8px';
    rm.addEventListener('click', () => { setAvatar(''); renderSettings(); });
    prof.appendChild(rm);
  }
  body.appendChild(prof);

  // Preferências
  const prefs = settingsSection('Preferências');
  prefs.appendChild(switchRow('Sons de notificação', 'Quando alguém entra, sai ou manda mensagem.', state.sounds, (v) => {
    state.sounds = v;
    savePref('sounds', v ? '1' : '0');
    if (v) beep('chat');
  }));
  prefs.appendChild(switchRow('Tema AMOLED (preto puro)', 'Fundo preto puro, ótimo pra assistir no escuro ou economizar bateria no celular.', state.theme === 'amoled', (v) => {
    applyTheme(v ? 'amoled' : 'cafe');
  }));
  if (!IS_MOBILE) {
    prefs.appendChild(switchRow('Ocultar minha prévia', 'Não mostra sua própria tela pra você. Economiza PC.', state.hidePreview, setHidePreview));
    prefs.appendChild(switchRow('Deixar os amigos apontarem na minha tela', 'Ponteiro, marcações e riscos em cima da tela que você compartilha.', state.annotAllow, (v) => {
      if (v !== state.annotAllow) toggleAnnotAllow();
    }));
  }
  if (!IS_MOBILE && !IS_LINUX) {
    prefs.appendChild(switchRow('Permitir pedidos de controle da minha tela', 'Os amigos podem pedir pra usar seu mouse e teclado. Você sempre precisa aceitar, e Ctrl+Alt+X corta na hora.', state.ctrlAllow, toggleCtrlAllow));
    prefs.appendChild(switchRow('Mostrar reações por cima da tela', 'Mostra os emojis que os amigos mandam na camada transparente sobre o seu monitor.', state.overlayReactions, (v) => {
      state.overlayReactions = v;
      savePref('overlayReactions', v ? '1' : '0');
    }));
  }
  if (state.menuEntry && state.menuEntry.available) {
    prefs.appendChild(switchRow('Mostrar no menu de aplicativos', 'Cria um atalho pro Telinha e faz os links telinha:// abrirem aqui.', state.menuEntry.installed, async (v) => {
      state.menuEntry = await telinha.menuEntry(v);
      if (state.menuEntry.error) toast('Não deu pra mudar o atalho: ' + state.menuEntry.error, 'error');
      else toast(state.menuEntry.installed ? 'Telinha adicionado ao menu de aplicativos.' : 'Telinha removido do menu de aplicativos.');
      renderSettings();
    }));
  }
  body.appendChild(prefs);

  // Cores do ponteiro e do desenho
  const colors = settingsSection('Ponteiro e desenho');
  const colorRow = (label, current, onPick) => {
    const wrap = document.createElement('div');
    wrap.className = 'color-row';
    const l = document.createElement('span');
    l.textContent = label;
    const sw = document.createElement('div');
    sw.className = 'swatches';
    const render = (cur) => {
      sw.innerHTML = '';
      for (const c of PALETTE) {
        const b = document.createElement('button');
        b.className = 'swatch' + (c.toLowerCase() === cur.toLowerCase() ? ' on' : '');
        b.style.background = c;
        b.title = c;
        b.addEventListener('click', () => { onPick(c); render(c); });
        sw.appendChild(b);
      }
      const custom = document.createElement('input');
      custom.type = 'color';
      custom.className = 'swatch-custom';
      custom.title = 'Outra cor';
      custom.value = cur;
      custom.addEventListener('change', () => { onPick(custom.value); render(custom.value); });
      sw.appendChild(custom);
    };
    render(current);
    wrap.append(l, sw);
    return wrap;
  };
  colors.appendChild(colorRow('Cor do seu ponteiro', myPtrColor(), setPtrColor));
  colors.appendChild(colorRow('Cor do seu desenho', myDrawColor(), (c) => setDrawColor(c)));
  const sizeRow = document.createElement('div');
  sizeRow.className = 'color-row';
  const sl = document.createElement('span');
  sl.textContent = 'Espessura do desenho';
  const sizes = document.createElement('div');
  sizes.className = 'swatches';
  const renderSizes = () => {
    sizes.innerHTML = '';
    ['Fino', 'Médio', 'Grosso'].forEach((name, i) => {
      const b = document.createElement('button');
      b.className = 'btn small' + (state.drawSize === i + 1 ? ' primary' : '');
      b.textContent = name;
      b.addEventListener('click', () => { setDrawSize(i + 1); renderSizes(); });
      sizes.appendChild(b);
    });
  };
  renderSizes();
  sizeRow.append(sl, sizes);
  colors.appendChild(sizeRow);
  body.appendChild(colors);

  // Regras da sala
  const rules = settingsSection(state.amHost ? 'Sala (você é o host)' : 'Regras da sala');
  const s = state.room.settings;
  if (state.amHost) {
    rules.appendChild(switchRow('Trancar sala', 'Ninguém novo entra (só você, se sair e voltar).', s.locked, (v) => updateRoom((r) => { r.settings.locked = v; })));
    rules.appendChild(switchRow('Só o host compartilha', 'Os outros só assistem.', s.onlyHost, (v) => updateRoom((r) => { r.settings.onlyHost = v; })));
    const tip = document.createElement('small');
    tip.className = 'muted';
    tip.textContent = 'Pra proibir ou remover alguém, clique no nome da pessoa na lista "Na sala".';
    rules.appendChild(tip);
    if (state.room.banned.length) {
      const h = document.createElement('h4');
      h.textContent = 'Removidos';
      rules.appendChild(h);
      const list = document.createElement('div');
      list.className = 'banned-list';
      for (const b of state.room.banned) {
        const r = document.createElement('div');
        r.className = 'row';
        const n = document.createElement('span');
        n.textContent = b.name;
        const btn = document.createElement('button');
        btn.className = 'btn';
        btn.textContent = 'Deixar voltar';
        btn.addEventListener('click', () => unban(b.clientId));
        r.append(n, btn);
        list.appendChild(r);
      }
      rules.appendChild(list);
    }
  } else {
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.margin = '0';
    p.textContent = [
      s.locked ? 'A sala está trancada.' : 'A sala está aberta.',
      s.onlyHost ? 'Só o host pode compartilhar.' : canShareMe() ? 'Você pode compartilhar.' : 'O host proibiu você de compartilhar.',
      'Só o host muda essas regras.',
    ].join(' ');
    rules.appendChild(p);
  }
  body.appendChild(rules);

  // Avançado (discreto: colapsado por padrão para não poluir pro usuário comum)
  const adv = document.createElement('details');
  adv.className = 'adv-box';
  const sum = document.createElement('summary');
  sum.textContent = 'Avançado (rede, diagnóstico e telemetria)';
  adv.appendChild(sum);

  const advInner = document.createElement('div');
  advInner.className = 'adv-inner';

  // Conexão (TURN)
  const net = settingsSection('Servidor TURN');
  const help = document.createElement('small');
  help.className = 'muted';
  help.textContent = state.amHost
    ? 'Se algum amigo não conseguir conectar (rede muito fechada), coloque aqui um servidor TURN (ex.: conta grátis na Cloudflare ou Metered). Como você é o host, ele é repassado pra todo mundo da sala.'
    : 'Se você não conseguir conectar com alguém (rede muito fechada), coloque aqui um servidor TURN (ex.: conta grátis na Cloudflare ou Metered).';
  net.appendChild(help);
  const mk = (ph, val, type = 'text') => {
    const i = document.createElement('input');
    i.placeholder = ph;
    i.value = val || '';
    i.type = type;
    i.autocomplete = 'off';
    i.spellcheck = false;
    return i;
  };
  const tu = mk('turn:servidor:3478', state.turn && state.turn.urls);
  const tn = mk('usuário', state.turn && state.turn.username);
  const tp = mk('senha', state.turn && state.turn.credential, 'password');
  const grid = document.createElement('div');
  grid.className = 'turn-grid';
  const tsave = document.createElement('button');
  tsave.className = 'btn';
  tsave.textContent = 'Salvar';
  tsave.addEventListener('click', () => {
    const raw = { urls: tu.value, username: tn.value, credential: tp.value };
    const t = raw.urls.trim() ? cleanTurn(raw) : null;
    if (raw.urls.trim() && !t) {
      toast('Endereço inválido. Use o formato turn:servidor:porta', 'error');
      return;
    }
    state.turn = t;
    saveJsonPref('turn', t);
    if (state.amHost) updateRoom((r) => { r.turn = t; });
    else applyRoomEffects();
    toast(t ? 'Servidor TURN salvo. Vale pras próximas conexões.' : 'Servidor TURN removido.');
  });
  grid.append(tu, tn, tp, tsave);
  net.appendChild(grid);
  if (state.room.turn && !state.amHost) {
    const info = document.createElement('small');
    info.className = 'muted';
    info.textContent = 'O host configurou um servidor TURN pra esta sala; ele já está sendo usado.';
    net.appendChild(info);
  }
  advInner.appendChild(net);

  // Servidor de sinalização (PeerJS)
  const sig = settingsSection('Servidor de sinalização (backup)');
  const sigHelp = document.createElement('small');
  sigHelp.className = 'muted';
  sigHelp.textContent = 'Deixe vazio pra usar o padrão (0.peerjs.com). Se mudar, todo mundo da sala precisa usar o mesmo endereço.';
  sig.appendChild(sigHelp);
  const sigRow = document.createElement('div');
  sigRow.className = 'sig-row';
  const sigIn = mk('https://meu-peerjs.exemplo.com', formatSignalServer(state.signalServer));
  const sigSave = document.createElement('button');
  sigSave.className = 'btn';
  sigSave.textContent = 'Salvar';
  sigSave.addEventListener('click', () => {
    const raw = sigIn.value.trim();
    const parsed = raw ? cleanSignalServer(raw) : null;
    if (raw && !parsed) {
      toast('Endereço inválido. Ex.: https://meu-peerjs.exemplo.com', 'error');
      return;
    }
    state.signalServer = parsed;
    saveJsonPref('signalServer', parsed);
    toast(parsed ? `Servidor de sinalização salvo (${parsed.host}). Vale na próxima sala.` : 'Voltando pro servidor padrão (0.peerjs.com).');
  });
  sigRow.append(sigIn, sigSave);
  sig.appendChild(sigRow);
  advInner.appendChild(sig);

  // Diagnóstico de rede integrado
  const diag = settingsSection('Diagnóstico de rede');
  const diagBtn = document.createElement('button');
  diagBtn.className = 'btn small';
  diagBtn.textContent = 'Testar minha rede';
  const diagOut = document.createElement('div');
  diagOut.className = 'diag-out hidden';
  diagBtn.addEventListener('click', async () => {
    diagBtn.disabled = true;
    diagOut.className = 'diag-out';
    diagOut.textContent = 'Iniciando teste…';
    try {
      const res = await runNetworkDiagnostic({
        iceServers: iceServers(),
        signalServer: state.signalServer,
        onStep: (m) => { diagOut.textContent = m; },
      });
      diagOut.className = 'diag-out ' + res.tone;
      const sigTxt = res.signal.ok ? `OK (${res.signal.ms} ms)` : `falhou (${res.signal.error || 'erro'})`;
      const turnTxt = res.turn ? (res.turn.ok ? 'OK (relay ativo)' : 'não respondeu') : 'não configurado';
      diagOut.textContent = `Sinalização (${res.signal.host}): ${sigTxt}\nNAT: ${res.nat}\nTURN: ${turnTxt}\n\n${res.summary}`;
    } catch (e) {
      diagOut.className = 'diag-out bad';
      diagOut.textContent = 'Erro no diagnóstico: ' + (e && e.message || e);
    } finally {
      diagBtn.disabled = false;
    }
  });
  diag.append(diagBtn, diagOut);
  advInner.appendChild(diag);

  // Telemetria WebRTC ao vivo
  const tel = settingsSection('Telemetria ao vivo (WebRTC)');
  const telLive = document.createElement('div');
  telLive.id = 'telemetryLive';
  telLive.className = 'tel-list';
  renderTelemetryTable(telLive);
  tel.appendChild(telLive);
  advInner.appendChild(tel);

  adv.appendChild(advInner);
  body.appendChild(adv);

  // Sobre
  const about = settingsSection('Sobre');
  const v = document.createElement('small');
  v.className = 'muted';
  v.textContent = `Telinha Café ${state.appVersion}${state.portable ? ' (portátil)' : ''}. Todo mundo da sala precisa usar a mesma versão.`;
  about.appendChild(v);
  if (telinha.checkUpdate) {
    const uRow = document.createElement('div');
    uRow.style.marginTop = '8px';
    const uBtn = document.createElement('button');
    uBtn.className = 'btn small';
    uBtn.textContent = 'Verificar atualizações';
    uBtn.addEventListener('click', async () => {
      uBtn.disabled = true;
      uBtn.textContent = 'Verificando…';
      await checkForUpdates(true);
      uBtn.disabled = false;
      uBtn.textContent = 'Verificar atualizações';
    });
    uRow.appendChild(uBtn);
    about.appendChild(uRow);
  }
  const donate = $('#donateBtn').cloneNode(true);
  donate.removeAttribute('id');
  donate.style.marginTop = '10px';
  donate.addEventListener('click', openDonate);
  about.appendChild(donate);
  body.appendChild(about);
}

// Abre o LivePix do Fate Café no navegador padrão (o app nunca navega pra fora).
function openDonate() {
  if (telinha.openExternal) telinha.openExternal(DONATE_URL);
  else window.open(DONATE_URL, '_blank');
}

function openSettings() {
  renderSettings();
  $('#settings').classList.remove('hidden');
}
function closeSettings() {
  $('#settings').classList.add('hidden');
}

/* ---------------------------------------------------------------- seletor de tela */

const picker = { sources: [], tab: 'screen', selected: null, probe: null, mode: 'start', apps: [] };

async function openPicker(mode = 'start') {
  if (!canShareMe()) {
    toast('O host não permite que você compartilhe nesta sala.', 'error');
    return;
  }
  picker.mode = mode;
  picker.selected = null;
  picker.tab = 'screen';
  $('#pickerTitle').textContent = mode === 'switch' ? 'Trocar o que você compartilha' : 'Compartilhar';
  $('#pickerShare').textContent = mode === 'switch' ? 'Trocar' : 'Compartilhar';
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'screen'));
  $('#pickerShare').disabled = true;
  $('#sourceGrid').innerHTML = '<p class="muted">Carregando…</p>';
  $('#picker').classList.remove('hidden');

  if (!picker.probe) picker.probe = telinha.probeAudio();
  const [probe, sources] = await Promise.all([picker.probe, telinha.getSources()]);
  picker.probeOk = probe.ok;

  for (const id of ['#optNoDiscord', '#optExclude', '#optApp']) {
    const opt = $(id);
    if (!opt) continue;
    opt.querySelector('input').disabled = !probe.ok;
    opt.classList.toggle('disabled', !probe.ok);
  }
  if (IS_LINUX) {
    const full = document.querySelector('input[name=audioMode][value=full]');
    full.disabled = !probe.ok;
    full.closest('.radio').classList.toggle('disabled', !probe.ok);
  }
  $('#noDiscordHint').textContent = probe.ok
    ? 'Todo mundo ouve o PC, menos a call. Sem eco.'
    : IS_LINUX ? probe.error
    : 'Indisponível neste Windows (precisa de Windows 11 ou Windows 10 atualizado).';

  const prev = mode === 'switch' && state.screenSel ? state.screenSel : null;
  let audioMode = prev ? prev.audioMode : loadPref('audioMode', probe.ok ? 'nodiscord' : 'none');
  if ((audioMode === 'nodiscord' || audioMode === 'exclude' || audioMode === 'app') && !probe.ok) audioMode = 'none';
  if (audioMode === 'full' && IS_LINUX && !probe.ok) audioMode = 'none';
  document.querySelector(`input[name=audioMode][value=${audioMode}]`).checked = true;

  $('#qualitySelect').value = state.quality;
  updateQualityHint();

  picker.sources = sources;
  renderSources();
  loadAudioApps(prev && prev.appTarget);
}

async function loadAudioApps(keep) {
  const sel = $('#appSelect');
  const current = keep || sel.value;
  sel.innerHTML = '<option value="">Carregando…</option>';
  picker.apps = picker.probeOk ? await telinha.listAudioApps() : [];
  renderAppOptions(current);
}

function renderAppOptions(current) {
  const sel = $('#appSelect');
  const isWindow = !IS_LINUX && picker.selected && picker.selected.startsWith('window:');
  sel.innerHTML = '';
  if (isWindow) {
    const o = document.createElement('option');
    o.value = 'window';
    o.textContent = 'Esta janela (o programa que você escolheu)';
    sel.appendChild(o);
  }
  const counts = {};
  for (const a of picker.apps) counts[a.name] = (counts[a.name] || 0) + 1;
  for (const a of picker.apps) {
    const o = document.createElement('option');
    o.value = String(a.pid);
    o.textContent = `${a.active ? '● ' : ''}${a.name}${counts[a.name] > 1 && a.exe ? ` (${a.exe})` : ''}`;
    sel.appendChild(o);
  }
  if (!sel.options.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'Nenhum app tocando som agora';
    sel.appendChild(o);
  }
  if (current && [...sel.options].some((o) => o.value === String(current))) sel.value = String(current);
  $('#appHint').textContent = '● = tocando som agora. Se o app não aparece, dê play nele e clique em ↻.';

  const exSel = $('#excludeSelect');
  if (exSel) {
    const prevEx = exSel.value;
    exSel.innerHTML = '';
    for (const a of picker.apps) {
      const o = document.createElement('option');
      o.value = String(a.pid);
      o.textContent = `${a.active ? '● ' : ''}${a.name}${counts[a.name] > 1 && a.exe ? ` (${a.exe})` : ''}`;
      exSel.appendChild(o);
    }
    if (!exSel.options.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = 'Nenhum app tocando som agora';
      exSel.appendChild(o);
    }
    if (prevEx && [...exSel.options].some((o) => o.value === prevEx)) exSel.value = prevEx;
  }
}

function renderSources() {
  const grid = $('#sourceGrid');
  grid.innerHTML = '';
  $('#picker .tabs').classList.toggle('hidden', SYSTEM_PICKER);
  grid.classList.toggle('system', SYSTEM_PICKER);
  if (SYSTEM_PICKER) {
    grid.innerHTML = '<p class="muted">Ao continuar, o sistema pergunta qual tela ou janela você quer mostrar.</p>';
    picker.selected = SYSTEM_SOURCE_ID;
    $('#pickerShare').disabled = false;
    return;
  }
  const list = picker.sources.filter((s) => (picker.tab === 'screen') === s.isScreen);
  if (!list.length) {
    grid.innerHTML = '<p class="muted">Nada encontrado.</p>';
    return;
  }
  list.forEach((s, i) => {
    const b = document.createElement('button');
    b.className = 'source';
    if (picker.selected === s.id) b.classList.add('selected');
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (s.thumb) thumb.style.backgroundImage = `url("${s.thumb}")`;
    const nm = document.createElement('div');
    nm.className = 'src-name';
    if (s.icon) {
      const img = document.createElement('img');
      img.src = s.icon;
      nm.appendChild(img);
    }
    const label = document.createElement('span');
    label.textContent = s.isScreen ? (list.length > 1 ? `Tela ${i + 1}` : 'Tela inteira') : s.name;
    label.title = s.name;
    nm.appendChild(label);
    b.append(thumb, nm);
    b.addEventListener('click', () => {
      picker.selected = s.id;
      grid.querySelectorAll('.source').forEach((x) => x.classList.remove('selected'));
      b.classList.add('selected');
      $('#pickerShare').disabled = false;
      renderAppOptions($('#appSelect').value || (s.id.startsWith('window:') ? 'window' : ''));
    });
    b.addEventListener('dblclick', () => {
      picker.selected = s.id;
      confirmPicker();
    });
    grid.appendChild(b);
  });
  if (picker.tab === 'screen' && list.length === 1 && !picker.selected) grid.firstChild.click();
}

function updateQualityHint() {
  const q = QUALITY[$('#qualitySelect').value];
  const viewers = [...state.peers.values()].filter((p) => p.helloed && !p.unsub.screen).length;
  const per = q.kbps / 1000;
  $('#qualityHint').textContent = viewers > 0
    ? `Usa ~${per} Mbps de upload por pessoa assistindo (${viewers} agora ≈ ${(per * viewers).toFixed(1)} Mbps).`
    : `Usa ~${per} Mbps de upload por pessoa assistindo.`;
  if (telinha.gpuEncode && viewers > gpuSlots(q) + 1 && q.fps >= 60) {
    $('#qualityHint').textContent += ' Com tanta gente assistindo, 1080p · 30 fps pesa bem menos no seu PC.';
  }
}

function closePicker() {
  $('#picker').classList.add('hidden');
}

function confirmPicker() {
  if (!picker.selected) return;
  const audioMode = document.querySelector('input[name=audioMode]:checked').value;
  const appTarget = $('#appSelect').value;
  const excludePid = $('#excludeSelect') ? $('#excludeSelect').value : '';
  if (audioMode === 'app' && !appTarget) {
    toast('Escolha de qual app vai o som (ou outra opção de áudio).', 'error');
    return;
  }
  if (audioMode === 'exclude' && !excludePid) {
    toast('Escolha qual app excluir do áudio (ou outra opção).', 'error');
    return;
  }
  const quality = $('#qualitySelect').value;
  savePref('audioMode', audioMode);
  savePref('quality', quality);
  closePicker();
  const sel = { sourceId: picker.selected, audioMode, appTarget, excludePid, quality };
  if (picker.mode === 'switch' && state.local.screen) {
    withBusy($('#switchBtn'), 'Trocando…', () => switchScreen(sel));
  } else {
    withBusy($('#screenBtn'), 'Iniciando…', () => startScreen(sel));
  }
}

/* ---------------------------------------------------------------- eventos */

async function init() {
  applyTheme(state.theme);
  if (!PeerCtor) {
    setHomeStatus('Falha ao carregar o PeerJS.', true);
    return;
  }
  try {
    const info = await telinha.appInfo();
    state.appVersion = info.version;
    state.portable = info.portable;
    if (IS_LINUX) state.menuEntry = await telinha.menuEntry();
  } catch {}
  $('#versionText').textContent = 'v' + state.appVersion;

  for (const sel of ['#qualitySelect', '#qualityLive']) {
    const el = $(sel);
    for (const [key, q] of Object.entries(QUALITY)) {
      const o = document.createElement('option');
      o.value = key;
      o.textContent = q.label;
      el.appendChild(o);
    }
  }
  if (!QUALITY[state.quality]) state.quality = '1080p60';
  state.avatar = cleanAvatar(state.avatar);

  const nameInput = $('#nameInput');
  nameInput.value = loadPref('name', '');
  nameInput.addEventListener('input', () => { if (!state.avatar) renderHomeAvatar(); });
  const codeInput = $('#codeInput');
  codeInput.value = loadPref('lastCode', '');
  codeInput.addEventListener('input', () => {
    const allowed = new Set(CODE_ALPHABET);
    codeInput.value = [...codeInput.value.toUpperCase()].filter((c) => allowed.has(c)).join('').slice(0, 6);
  });
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') (codeInput.value ? joinRoom() : createRoom()); });
  $('#createBtn').addEventListener('click', createRoom);
  $('#joinBtn').addEventListener('click', joinRoom);
  $('#avatarBtn').addEventListener('click', async () => {
    const a = await pickAvatar();
    if (a) setAvatar(a);
  });
  $('#avatarRemove').addEventListener('click', () => setAvatar(''));
  $('#donateBtn').addEventListener('click', openDonate);
  renderHomeAvatar();
  renderRecentRooms();
  (nameInput.value ? codeInput : nameInput).focus();

  $('#codeBtn').addEventListener('click', async (e) => {
    if (e.shiftKey) {
      await telinha.copy('telinha://' + state.code);
      toast('Link de convite copiado: telinha://' + state.code);
    } else {
      await telinha.copy(state.code);
      toast('Código copiado! (Shift+clique copia link)');
    }
  });
  codeInput.addEventListener('focus', async () => {
    if (codeInput.value.trim() || !telinha.readClipboard) return;
    const clip = String(await telinha.readClipboard()).trim();
    const m = /^(?:telinha:\/\/)?([A-HJ-NP-Z2-9]{6})\/?$/i.exec(clip);
    if (m) {
      codeInput.value = m[1].toUpperCase();
      toast('Código colado da área de transferência: ' + codeInput.value);
    }
  });
  if (telinha.onDeepLink) {
    telinha.onDeepLink((code) => {
      if (!code || state.inRoom) return;
      codeInput.value = code;
      if (nameInput.value.trim()) joinRoom();
      else toast(`Sala ${code} pronta! Digite seu nome e clique em Entrar.`);
    });
  }
  $('#screenBtn').addEventListener('click', () => {
    if (state.local.screen) stopScreen();
    else if (IS_MOBILE && telinha.mobileScreenStart) withBusy($('#screenBtn'), 'Abrindo…', startMobileScreen);
    else openPicker('start');
  });
  $('#switchBtn').addEventListener('click', () => openPicker('switch'));
  $('#pauseScreenBtn').addEventListener('click', togglePauseScreen);
  $('#annotBtn').addEventListener('click', toggleAnnotAllow);
  $('#qualityLive').addEventListener('change', (e) => changeLiveQuality(e.target.value));
  $('#camBtn').addEventListener('click', () => (state.local.camera ? stopCamera() : withBusy($('#camBtn'), 'Abrindo…', () => startCamera(state.cameraId))));
  $('#camSelect').addEventListener('change', (e) => withBusy($('#camBtn'), 'Abrindo…', () => startCamera(e.target.value)));
  $('#chatBtn').addEventListener('click', () => {
    const side = $('#side');
    side.classList.toggle('collapsed');
    $('#chatBtn').classList.toggle('on', !side.classList.contains('collapsed'));
    if (!side.classList.contains('collapsed')) {
      clearUnread();
      $('#chatInput').focus();
    }
    layoutGrid();
  });
  $('#chatBtn').classList.add('on');
  if (IS_MOBILE) {
    if (!telinha.mobileScreenStart) $('#screenBtn').classList.add('hidden');
    if (window.innerWidth < 900) {
      $('#side').classList.add('collapsed');
      $('#chatBtn').classList.remove('on');
    }
  }
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#settingsClose').addEventListener('click', closeSettings);
  $('#settings').addEventListener('mousedown', (e) => { if (e.target.id === 'settings') closeSettings(); });
  $('#leaveBtn').addEventListener('click', () => leaveRoom());
  $('#ctrlAccept').addEventListener('click', () => answerCtrl(true));
  $('#ctrlDeny').addEventListener('click', () => answerCtrl(false));
  $('#ctrlBarStop').addEventListener('click', () => revokeControl(null, true));

  const bar = $('#reactBar');
  for (const emoji of REACTIONS) {
    const b = document.createElement('button');
    b.textContent = emoji;
    b.addEventListener('click', () => sendReaction(emoji));
    bar.appendChild(b);
  }
  $('#reactBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#personMenu').classList.add('hidden');
    bar.classList.toggle('hidden');
  });
  bar.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', closeMenus);

  $('#chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chatInput');
    sendChatMessage(input.value);
    input.value = '';
  });
  $('#chatInput').addEventListener('paste', async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items || !state.inRoom) return;
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) return;
        const dataUrl = await compressChatImage(file);
        if (!dataUrl) { toast('Imagem muito grande pro chat.', 'error'); return; }
        broadcast({ t: 'chat-img', img: dataUrl });
        addChatImage(null, dataUrl, true);
        return;
      }
    }
  });
  $('#quickChat').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#quickChatInput');
    sendChatMessage(inp.value);
    inp.value = '';
    closeQuickChat();
  });
  $('#quickChatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeQuickChat();
    }
  });

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    picker.tab = b.dataset.tab;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    renderSources();
  }));
  $('#qualitySelect').addEventListener('change', updateQualityHint);
  $('#appSelect').addEventListener('change', () => { document.querySelector('input[name=audioMode][value=app]').checked = true; });
  $('#excludeSelect').addEventListener('change', () => { document.querySelector('input[name=audioMode][value=exclude]').checked = true; });
  if (telinha.onTrayAction) {
    telinha.onTrayAction((action) => {
      if (action === 'toggle-pause') togglePauseScreen();
      else if (action === 'stop-screen') stopScreen();
    });
  }
  $('#appRefresh').addEventListener('click', (e) => {
    e.preventDefault();
    loadAudioApps();
  });
  $('#pickerCancel').addEventListener('click', closePicker);
  $('#pickerShare').addEventListener('click', confirmPicker);
  $('#picker').addEventListener('mousedown', (e) => { if (e.target.id === 'picker') closePicker(); });
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement && document.activeElement.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (e.key === 'Escape') {
      if (!$('#quickChat').classList.contains('hidden')) { closeQuickChat(); return; }
      if ($('#room').classList.contains('cinema')) { toggleCinema(false); return; }
      closePicker();
      closeSettings();
      closeMenus();
      for (const t of tiles.values()) setDrawMode(t, false);
      return;
    }
    if (inField || !state.inRoom || state.ctrl.controlling) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      const drawingTile = [...tiles.values()].find((t) => t.el.classList.contains('drawing'));
      if (drawingTile) {
        e.preventDefault();
        undoDraw(drawingTile.peerId);
        return;
      }
    }
    if ((e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      openQuickChat();
    } else if (e.key === 'Enter' && [...tiles.values()].some((t) => t.el.classList.contains('drawing'))) {
      e.preventDefault();
      openQuickChat();
    } else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      toggleCinema();
    }
  });
  $('#cinemaBtn').addEventListener('click', () => toggleCinema());
  $('#cinemaExit').addEventListener('click', () => toggleCinema(false));
  setupSideResize();

  window.addEventListener('online', () => {
    if (state.peer && !state.leaving && state.peer.disconnected) {
      state.reconnectAttempt = 0;
      schedulePeerReconnect(state.peer);
    }
  });
  window.addEventListener('beforeunload', () => {
    if (state.peer) {
      releaseDoor();
      broadcast({ t: 'bye' });
    }
    telinha.stopAudio();
    telinha.overlayHide();
  });

  // Já testa a captura de áudio em segundo plano, pro seletor abrir rápido.
  picker.probe = telinha.probeAudio();
  if (telinha.onUpdateProgress) {
    telinha.onUpdateProgress((p) => {
      const bar = document.querySelector('#updateBanner .update-bar i');
      const lbl = document.querySelector('#updateBanner .update-msg');
      if (bar && typeof p.pct === 'number') bar.style.width = p.pct + '%';
      if (lbl) lbl.textContent = p.phase === 'installing' ? 'Instalando e reiniciando…' : `Baixando atualização… ${p.pct || 0}%`;
    });
  }
  setTimeout(() => checkForUpdates(false), 1500);
}

function toggleCinema(force) {
  const room = $('#room');
  if (!room) return;
  const on = typeof force === 'boolean' ? force : !room.classList.contains('cinema');
  room.classList.toggle('cinema', on);
  const btn = $('#cinemaBtn');
  if (btn) btn.classList.toggle('on', on);
  const exit = $('#cinemaExit');
  if (exit) exit.classList.toggle('hidden', !on);
  layoutGrid();
}

function setupSideResize() {
  const handle = $('#sideResize');
  const side = $('#side');
  if (!handle || !side) return;
  const saved = Number(loadPref('sideWidth', '0'));
  if (saved >= 240 && saved <= 520) side.style.width = saved + 'px';
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    if (side.classList.contains('collapsed')) return;
    e.preventDefault();
    drag = { id: e.pointerId, sx: e.clientX, sw: side.getBoundingClientRect().width };
    handle.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const w = Math.max(240, Math.min(520, Math.round(drag.sw + (drag.sx - e.clientX))));
    side.style.width = w + 'px';
    layoutGrid();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const w = Math.round(side.getBoundingClientRect().width);
    if (w >= 240 && w <= 520) savePref('sideWidth', String(w));
    handle.classList.remove('dragging');
    drag = null;
    try { handle.releasePointerCapture(e.pointerId); } catch {}
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

init();
