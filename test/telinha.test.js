'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const prefs = require('../src/renderer/lib/prefs.js');
const keymap = require('../src/renderer/lib/keymap.js');
const net = require('../src/renderer/lib/net.js');
const stats = require('../src/renderer/lib/stats.js');
const chatUtils = require('../src/renderer/lib/chat-utils.js');
const platform = require('../src/platform.js');
const { fixKeyFrame } = require('../src/renderer/lib/h264-fix.js');

const linuxAudio = require('../src/audio-linux.js');

test('audio-linux: escolhe os apps certos e liga só o que falta', () => {
  const T = 'PipeWire:Interface:';
  const node = (id, props, state = 'running') => ({ id, type: T + 'Node', info: { state, props: { 'media.class': 'Stream/Output/Audio', ...props } } });
  const port = (id, n, ch, direction = 'output') => ({ id, type: T + 'Port', info: { direction, props: { 'node.id': n, 'audio.channel': ch } } });
  const app = (name, pid, exe = name) => ({ 'application.name': name, 'application.process.binary': exe, 'application.process.id': pid });
  const objs = [
    node(10, app('vesktop', 100)), port(11, 10, 'FL'), port(12, 10, 'FR'),
    node(20, app('Spotify', 200)), port(21, 20, 'FL'), port(22, 20, 'FR'),
    { id: 29, type: T + 'Client', info: { props: app('Firefox', 300) } },
    node(30, { 'node.name': 'Firefox', 'client.id': 29 }, 'idle'), port(31, 30, 'MONO'),
    node(40, app('Chromium', 400, 'electron')), port(41, 40, 'FL'),
    node(50, app('WEBRTC VoiceEngine', 500, 'electron')),
    node(60, { 'node.name': 'ee_output', 'node.link-group': 'x' }),
    node(70, { 'media.class': 'Stream/Input/Audio', 'node.name': 'rec' }), port(71, 70, 'FL', 'input'), port(72, 70, 'FR', 'input'),
    { id: 90, type: T + 'Link', info: { 'output-port-id': 21, 'input-port-id': 71 } },
  ];
  const s = linuxAudio.listStreams(objs);
  assert.deepEqual(s.map((x) => [x.name, x.pid, x.isCall, x.active]), [['vesktop', 100, true, true], ['Spotify', 200, false, true], ['Firefox', 300, false, false], ['Chromium', 400, false, true], ['WEBRTC VoiceEngine', 500, true, true]]);
  const pick = (mode, target) => linuxAudio.pickStreams(s, { mode, target, ownPids: new Set([400]) }).map((x) => x.id);
  assert.deepEqual(pick('nodiscord'), [20, 30]);
  assert.deepEqual(pick('full'), [10, 20, 30, 50]);
  assert.deepEqual(pick('app', { pid: 999, name: 'Spotify', exe: 'Spotify' }), [20]); // reaberto com outro PID
  assert.deepEqual(pick('app', null), []);
  assert.deepEqual(pick('exclude', { pid: 200 }), [10, 30, 50]);
  const links = linuxAudio.missingLinks(objs, linuxAudio.pickStreams(s, { mode: 'nodiscord', ownPids: new Set([400]) }), 70);
  assert.deepEqual(links, ['22:72', '31:71', '31:72']);

  let last;
  const feed = linuxAudio.createDumpParser((o) => { last = o; });
  const text = JSON.stringify([{ id: 1, info: { a: 1 } }, { id: 2, info: {} }], null, 2) + '\n';
  feed(text.slice(0, 20));
  assert.equal(last, undefined);
  feed(text.slice(20) + JSON.stringify([{ id: 2, info: null }], null, 2) + '\n');
  assert.deepEqual(last.map((o) => o.id), [1]);
});

const os = require('node:os');
const linuxMenu = require('../src/linux-menu.js');

test('linux-menu: cria, atualiza e remove só o próprio atalho', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'telinha-menu-'));
  const icon = path.join(__dirname, '..', 'src', 'renderer', 'icon.png');
  const file = linuxMenu.paths(base).desktop;
  try {
    linuxMenu.refresh('/a/v1.AppImage', icon, base);
    assert.equal(fs.existsSync(file), false); // não cria sem a pessoa pedir
    linuxMenu.install('/a/v1.AppImage', icon, base);
    assert.equal(linuxMenu.isInstalled(base), true);
    linuxMenu.refresh('/a/v2.AppImage', icon, base);
    assert.match(fs.readFileSync(file, 'utf8'), /^Exec="\/a\/v2\.AppImage" %U$/m);
    linuxMenu.remove(base);
    assert.equal(fs.existsSync(file), false);
    fs.writeFileSync(file, '[Desktop Entry]\nName=Meu\n');
    assert.throws(() => linuxMenu.install('/a/v2.AppImage', icon, base));
    linuxMenu.remove(base);
    assert.equal(fs.existsSync(file), true);
  } finally {
    fs.rmSync(base, { recursive: true });
  }
  assert.match(linuxMenu.desktopEntry('/a b/100%$x.AppImage'), /^Exec="\/a b\/100%%\\\\\$x\.AppImage" %U$/m);
  assert.deepEqual(linuxAudio.systemEnv({ APPDIR: '/tmp/.mount', LD_LIBRARY_PATH: '/tmp/.mount/usr/lib' }), { APPDIR: '/tmp/.mount' });
  assert.equal(require('../package.json').desktopName, 'telinha-cafe.desktop');
});

const { gpuSlots, preferCpuH264 } = require('../src/renderer/lib/encoders.js');

test('encoders: limite da placa de vídeo e oferta só pro processador', () => {
  assert.equal(gpuSlots({ w: 1920, h: 1080, fps: 60 }), 2);
  assert.equal(gpuSlots({ w: 1920, h: 1080, fps: 30 }), 4);
  assert.equal(gpuSlots({ w: 2560, h: 1440, fps: 60 }), 1);
  const sdp = ['m=video 9 UDP/TLS/RTP/SAVPF 96 102 103 104 105', 'a=rtpmap:96 VP8/90000',
    'a=rtpmap:102 H264/90000', 'a=fmtp:102 packetization-mode=1;profile-level-id=42001f', 'a=rtpmap:103 rtx/90000', 'a=fmtp:103 apt=102',
    'a=rtpmap:104 H264/90000', 'a=fmtp:104 packetization-mode=0;profile-level-id=42001f', 'a=rtpmap:105 rtx/90000', 'a=fmtp:105 apt=104', ''].join('\r\n');
  const out = preferCpuH264(sdp);
  assert.match(out, /^m=video 9 UDP\/TLS\/RTP\/SAVPF 96 104 105\r\n/);
  assert.doesNotMatch(out, /:10[23] /);
  const only1 = sdp.replace('packetization-mode=0', 'packetization-mode=1');
  assert.equal(preferCpuH264(only1), only1);
});

test('h264-fix: SPS/PPS voltam pra frente do quadro-chave', () => {
  const sps = [0, 0, 0, 1, 0x67, 1, 2], pps = [0, 0, 0, 1, 0x68, 3], idr = [0, 0, 0, 1, 0x65, 9, 8, 7], idr2 = [0, 0, 1, 0x65, 6];
  const good = new Uint8Array([...sps, ...pps, ...idr]);
  assert.equal(fixKeyFrame(good), good);
  assert.deepEqual([...fixKeyFrame(new Uint8Array([...idr, ...sps, ...pps]))], [...good]);
  assert.deepEqual([...fixKeyFrame(new Uint8Array([...idr, ...idr2, ...sps, ...pps]))], [...sps, ...pps, ...idr, ...idr2]);
  assert.equal(fixKeyFrame(new Uint8Array([21, 245, 192, ...sps, ...pps])), null);
  assert.equal(fixKeyFrame(new Uint8Array(idr)), null);
  assert.equal(fixKeyFrame(new Uint8Array()), null);
});

test('platform: seletor do sistema só no Wayland, recursos e arquivo de atualização', () => {
  const way = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' };
  assert.equal(platform.usesSystemPicker('linux', way), true);
  assert.equal(platform.usesSystemPicker('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), false);
  assert.equal(platform.usesSystemPicker('win32', way), false);

  assert.notEqual(platform.nextSystemPickerSource().id, platform.nextSystemPickerSource().id);

  assert.equal(platform.mergeFeatures('', ['A', 'B']), 'A,B');
  assert.equal(platform.mergeFeatures('X,A', ['A', 'B']), 'X,A,B');

  const win = [{ name: 'TelinhaCafe-1.4.0-portatil.exe' }, { name: 'TelinhaCafe-1.4.0.apk' }, { name: 'TelinhaCafe-Setup-1.4.0.exe' }];
  assert.equal(platform.pickUpdateAsset(win, { platform: 'win32', portable: false }).name, 'TelinhaCafe-Setup-1.4.0.exe');
  assert.equal(platform.pickUpdateAsset(win, { platform: 'win32', portable: true }).name, 'TelinhaCafe-1.4.0-portatil.exe');
  assert.equal(platform.pickUpdateAsset(win, { platform: 'linux', portable: false }), null);
});

test('prefs: memória segura, JSON corrompido e sanitização', () => {
  prefs.savePref('testKey', 'valor123');
  assert.equal(prefs.loadPref('testKey', 'def'), 'valor123');
  prefs.removePref('testKey');
  assert.equal(prefs.loadPref('testKey', 'def'), 'def');

  prefs.savePref('brokenJson', '{invalido');
  assert.deepEqual(prefs.loadJsonPref('brokenJson', { ok: true }), { ok: true });

  prefs.saveJsonPref('goodJson', { a: 1 });
  assert.deepEqual(prefs.loadJsonPref('goodJson', null), { a: 1 });

  const cid = prefs.getClientId();
  assert.match(cid, /^[a-f0-9]{32}$/);
  assert.equal(prefs.getClientId(), cid);

  assert.equal(prefs.cleanName('   Thiago   Krz  '), 'Thiago Krz');
  assert.equal(prefs.cleanName('   '), 'Amigo');
  assert.equal(prefs.cleanAvatar('javascript:alert(1)'), '');
  assert.equal(prefs.cmpVersion('1.3.2', '1.3.0') > 0, true);
  assert.equal(prefs.cmpVersion('1.3.0', '1.4.0') < 0, true);
  assert.equal(prefs.cmpVersion('1.3.2', '1.3.2'), 0);
});

test('keymap: SCANCODES sem tecla Windows e acentos ABNT2', () => {
  assert.equal(keymap.SCANCODES.MetaLeft, undefined);
  assert.equal(keymap.SCANCODES.MetaRight, undefined);
  assert.deepEqual(keymap.SCANCODES.KeyA, [0x1e, 0]);
  assert.deepEqual(keymap.SCANCODES.ArrowUp, [0x48, 1]);

  assert.deepEqual(keymap.charToKeys('a'), [['KeyA', false]]);
  assert.deepEqual(keymap.charToKeys('A'), [['KeyA', true]]);
  assert.deepEqual(keymap.charToKeys('ç'), [['Semicolon', false]]);
  assert.deepEqual(keymap.charToKeys('á'), [['BracketLeft', false], ['KeyA', false]]);
  assert.deepEqual(keymap.charToKeys('ã'), [['Quote', false], ['KeyA', false]]);
  assert.deepEqual(keymap.charToKeys('É'), [['BracketLeft', false], ['KeyE', true]]);
});

test('net: ordem ICE, TURN, servidor de sinalização e backoff', () => {
  assert.equal(net.flipFirst('me'), 'them');
  assert.equal(net.flipFirst('them'), 'me');
  assert.equal(net.iceFlag('me'), 'o');
  assert.equal(net.iceFlag('them'), 'a');
  assert.equal(net.answerWaits({ ice: 'o' }, null), true);
  assert.equal(net.answerWaits({ ice: 'a' }, null), false);

  assert.deepEqual(net.cleanTurn({ urls: 'turn:exemplo.com:3478', username: 'u', credential: 'p' }), {
    urls: 'turn:exemplo.com:3478',
    username: 'u',
    credential: 'p',
  });
  assert.equal(net.cleanTurn({ urls: 'http://invalido' }), null);

  const sig = net.cleanSignalServer('https://peer.meusite.com:8443/telinha');
  assert.deepEqual(sig, { host: 'peer.meusite.com', port: 8443, path: '/telinha', secure: true, key: 'peerjs' });
  assert.equal(net.formatSignalServer(sig), 'https://peer.meusite.com:8443/telinha');
  assert.equal(net.cleanSignalServer(''), null);

  const opts = net.buildPeerOptions(net.DEFAULT_ICE, sig);
  assert.equal(opts.host, 'peer.meusite.com');
  assert.equal(opts.port, 8443);
  assert.equal(opts.path, '/telinha');
  assert.equal(opts.secure, true);

  const d0 = net.backoffDelay(0, 1000, 10000);
  const d3 = net.backoffDelay(3, 1000, 10000);
  assert.ok(d0 >= 800 && d0 <= 1400);
  assert.ok(d3 > d0 && d3 <= 12000);
});

test('stats: collectPcStats e UploadHealthMonitor', async () => {
  const fakeReport = new Map([
    ['c1', { id: 'c1', type: 'codec', mimeType: 'video/H264' }],
    ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: 'relay' }],
    ['rc1', { id: 'rc1', type: 'remote-candidate', candidateType: 'srflx' }],
    ['cp1', { id: 'cp1', type: 'candidate-pair', nominated: true, state: 'succeeded', localCandidateId: 'lc1', remoteCandidateId: 'rc1', currentRoundTripTime: 0.042 }],
    ['out1', { id: 'out1', type: 'outbound-rtp', kind: 'video', isRemote: false, timestamp: 2000, bytesSent: 500000, framesPerSecond: 60, frameWidth: 1920, frameHeight: 1080, codecId: 'c1', qualityLimitationReason: 'bandwidth' }],
  ]);
  const pc = { getStats: async () => fakeReport };
  const res = await stats.collectPcStats(pc, { ts: 1000, bytes: 0 });
  assert.equal(res.direction, 'out');
  assert.equal(res.kbps, 4000);
  assert.equal(res.fps, 60);
  assert.equal(res.codec, 'H264');
  assert.equal(res.route, 'via servidor');
  assert.equal(res.rttMs, 42);
  assert.equal(res.limitedBy, 'bandwidth');

  const mon = new stats.UploadHealthMonitor({ thresholdCount: 3, cooldownMs: 60000 });
  assert.equal(mon.sample([res], 1000), null);
  assert.equal(mon.sample([res], 3000), null);
  const alert = mon.sample([res], 5000);
  assert.ok(alert && alert.reason === 'bandwidth');
  // Cooldown impede spam imediato
  assert.equal(mon.sample([res], 7000), null);
  assert.equal(mon.sample([res], 9000), null);
  assert.equal(mon.sample([res], 11000), null);
});

test('annot: balão de chat no ponteiro, controle remoto e clamp na borda', () => {
  const annotPath = path.join(__dirname, '..', 'src', 'renderer', 'annot.js');
  let calls = [];
  const ctx = {
    window: { devicePixelRatio: 1 },
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 1,
  };
  vm.runInNewContext(fs.readFileSync(annotPath, 'utf8'), ctx);
  const g = {
    setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
    moveTo() {}, lineTo() {},
    roundRect(...a) { calls.push(['roundRect', ...a]); },
    fillText(...a) { calls.push(['fillText', ...a]); },
    measureText: (s) => ({ width: s.length * 7 }),
  };
  const canvas = { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, getContext: () => g };
  const layer = new ctx.window.AnnotLayer(canvas);

  layer.handle({ type: 'ptr', from: 'p1', name: 'Thiago', color: '#D4A373', x: 0.5, y: 0.5 });
  layer.handle({ type: 'chat', from: 'p1', name: 'Thiago', text: 'clica ali' });
  layer.draw();
  assert.ok(calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('clica ali')));

  calls = [];
  layer.handle({ type: 'ptr', from: 'p1', x: null });
  layer.handle({ type: 'chat', from: 'p1', name: 'Thiago', text: 'no botão verde' });
  layer.draw();
  assert.ok(calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('clica ali')));
  assert.ok(calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('no botão verde')));

  calls = [];
  layer.handle({ type: 'ctrl-ptr', from: 'p2', name: 'Ana', color: '#86C07A', x: 0.99, y: 0.01 });
  layer.handle({ type: 'chat', from: 'p2', name: 'Ana', text: 'abrindo configs' });
  layer.draw();
  const rect = calls.filter((c) => c[0] === 'roundRect').pop();
  assert.ok(rect[1] >= 0 && rect[1] + rect[3] <= 1280);
  assert.ok(rect[2] >= 0 && rect[2] + rect[4] <= 720);

  calls = [];
  layer.clear();
  layer.handle({ type: 'chat', from: 'p3', name: 'Bia', text: 'oi' });
  layer.draw();
  assert.equal(calls.some((c) => c[0] === 'fillText'), false);

  // Formas (seta e círculo), clear e reação no overlay
  calls = [];
  let ellipses = 0;
  let lines = 0;
  g.ellipse = () => { ellipses += 1; };
  g.lineTo = () => { lines += 1; };
  layer.handle({ type: 'shape', kind: 'arrow', from: 'p1', color: '#D4A373', w: 2, x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5, preview: false });
  layer.handle({ type: 'shape', kind: 'circle', from: 'p1', color: '#D4A373', w: 2, x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6, preview: false });
  layer.handle({ type: 'react', emoji: '🔥', name: 'Thiago' });
  layer.draw();
  assert.ok(lines >= 3, 'seta deve desenhar haste + pontas');
  assert.equal(ellipses, 1, 'círculo deve chamar ellipse');
  assert.ok(calls.some((c) => c[0] === 'fillText' && c[1] === '🔥'));

  layer.handle({ type: 'clear', from: 'p1' });
  ellipses = 0;
  lines = 0;
  layer.draw();
  assert.equal(ellipses, 0);
  assert.equal(lines, 0);

  // Modo Desenho Real (fixo): retângulo, hitTest e borracha (erase)
  layer.handle({ type: 'shape', kind: 'rect', sid: 'r1', from: 'p1', color: '#D4A373', w: 2, x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5, pin: true, preview: false });
  assert.equal(layer.hitTest(0.2, 0.35), 'r1');
  assert.equal(layer.hitTest(0.9, 0.9), null);
  layer.handle({ type: 'erase', id: 'r1' });
  assert.equal(layer.hitTest(0.2, 0.35), null);
});

test('chat-utils: links seguros e validação de imagem', () => {
  const parts = chatUtils.splitChatLinks('olha https://fatecafe.com.br aqui');
  assert.deepEqual(parts, [
    { type: 'text', value: 'olha ' },
    { type: 'link', value: 'https://fatecafe.com.br' },
    { type: 'text', value: ' aqui' },
  ]);
  assert.equal(chatUtils.isValidChatImage('data:image/jpeg;base64,AAAA'), true);
  assert.equal(chatUtils.isValidChatImage('javascript:alert(1)'), false);
});
