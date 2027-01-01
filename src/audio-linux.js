'use strict';

// Captura do áudio da tela no Linux pelo PipeWire (equivale ao AudioCap.exe). O pw-record grava sem
// destino definido, e o pw-link liga nele a saída de cada app escolhido. A saída de som original não
// muda, e as ligações somem quando o gravador fecha.

const { spawn, execFile } = require('child_process');

// Programas de call que ficam de fora no modo "sem o Discord" (o oficial e os clientes alternativos).
const CALL_APPS = /^(discord|discord[-_ ]?(ptb|canary|development|screenaudio)|vesktop|equibop|webcord|armcord|legcord|goofcord|dorion|abaddon|webrtc voiceengine)(\.bin|-bin)?$/i;

// O AppImage põe as próprias bibliotecas no LD_LIBRARY_PATH. Os programas do PipeWire são do sistema
// e precisam das bibliotecas dele.
function systemEnv(env = process.env) {
  const out = { ...env };
  if (env.APPDIR && env.LD_LIBRARY_PATH) {
    const rest = env.LD_LIBRARY_PATH.split(':').filter((d) => d && !d.startsWith(env.APPDIR));
    if (rest.length) out.LD_LIBRARY_PATH = rest.join(':');
    else delete out.LD_LIBRARY_PATH;
  }
  return out;
}
const ENV = systemEnv();

const propsOf = (o) => (o && o.info && o.info.props) || {};
const baseName = (s) => String(s || '').split('/').pop();

// Objetos do pw-dump -> apps tocando som: [{ id, pid, name, exe, active, isCall, ports }]
function listStreams(objects) {
  const byId = new Map(objects.map((o) => [o.id, o]));
  const ports = new Map();
  for (const o of objects) {
    if (!/:Port$/.test(o.type || '') || !o.info || o.info.direction !== 'output') continue;
    const p = propsOf(o);
    if (p['port.monitor'] || !p['audio.channel']) continue;
    if (!ports.has(p['node.id'])) ports.set(p['node.id'], []);
    ports.get(p['node.id']).push({ id: o.id, channel: p['audio.channel'] });
  }
  const out = [];
  for (const o of objects) {
    const p = propsOf(o);
    if (p['media.class'] !== 'Stream/Output/Audio') continue;
    // Filtros e loopbacks (ex.: EasyEffects) repetem o som de outros apps e duplicariam o áudio, inclusive o da call.
    if (p['node.link-group'] || /^ee_/.test(p['node.name'] || '')) continue;
    const c = propsOf(byId.get(p['client.id']));
    const get = (k) => (p[k] != null ? p[k] : c[k]);
    const exe = baseName(get('application.process.binary'));
    const name = String(get('application.name') || p['node.name'] || exe || 'App');
    out.push({
      id: o.id,
      pid: Number(get('application.process.id')) || -o.id, // sem PID conhecido, usa o próprio nó
      name,
      exe,
      active: o.info.state === 'running',
      isCall: [exe, name, p['node.name'], get('application.id')].some((x) => CALL_APPS.test(String(x || '').replace(/^com\.discordapp\./i, '').replace(/^dev\.vencord\./i, ''))),
      ports: ports.get(o.id) || [],
    });
  }
  return out;
}

const sameApp = (a, b) => a.pid === b.pid || (!!a.exe && a.exe === b.exe && a.name === b.name);

// Quais entram na captura. target = app escolhido { pid, name, exe }; ownPids = processos do próprio
// Telinha, sempre de fora pra não gerar eco.
function pickStreams(streams, { mode, target, ownPids }) {
  return streams.filter((s) => {
    if (ownPids.has(s.pid)) return false;
    if (mode === 'app') return !!target && sameApp(s, target);
    if (mode === 'exclude') return !target || !sameApp(s, target);
    if (mode === 'nodiscord') return !s.isCall;
    return true; // full
  });
}

// Canal de origem -> lados do gravador estéreo.
function sidesFor(channel) {
  if (channel === 'LFE') return [];
  if (/^(FL|FLC|SL|RL|RLC|AUX0)$/.test(channel)) return ['FL'];
  if (/^(FR|FRC|SR|RR|RRC|AUX1)$/.test(channel)) return ['FR'];
  if (/^(MONO|FC|RC|UNK)$/.test(channel)) return ['FL', 'FR'];
  return [];
}

// Ligações que faltam: ["saída:entrada", ...]
function missingLinks(objects, picked, recorderId) {
  const inputs = {};
  const have = new Set();
  for (const o of objects) {
    const p = propsOf(o);
    if (/:Port$/.test(o.type || '') && o.info && o.info.direction === 'input' && p['node.id'] === recorderId) inputs[p['audio.channel']] = o.id;
    if (/:Link$/.test(o.type || '') && o.info) have.add(`${o.info['output-port-id']}:${o.info['input-port-id']}`);
  }
  const want = [];
  for (const s of picked) {
    for (const port of s.ports) {
      for (const side of sidesFor(port.channel)) if (inputs[side] != null) want.push(`${port.id}:${inputs[side]}`);
    }
  }
  return want.filter((l) => !have.has(l));
}

// "pw-dump --monitor" manda uma lista JSON por mudança; cada uma termina com "]" sozinho na linha.
function createDumpParser(onObjects) {
  const objects = new Map();
  let buf = '';
  return (text) => {
    buf += text;
    let changed = false;
    let end;
    while ((end = buf.indexOf('\n]\n')) >= 0) {
      const chunk = buf.slice(0, end + 2);
      buf = buf.slice(end + 3);
      let list;
      try { list = JSON.parse(chunk); } catch { continue; }
      for (const o of list) {
        if (o.info === null) objects.delete(o.id);
        else objects.set(o.id, { ...objects.get(o.id), ...o });
      }
      changed = true;
    }
    if (changed) onObjects([...objects.values()]);
  };
}

function dumpOnce() {
  return new Promise((resolve, reject) => {
    execFile('pw-dump', ['--no-colors'], { env: ENV, timeout: 5000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}

async function probe() {
  const has = (cmd) => new Promise((r) => execFile(cmd, ['--version'], { env: ENV, timeout: 3000 }, (e) => r(!e)));
  const found = await Promise.all(['pw-dump', 'pw-record', 'pw-link'].map(has));
  if (found.includes(false)) return { ok: false, error: 'Faltam os programas do PipeWire (pw-dump, pw-record e pw-link).' };
  try {
    await dumpOnce();
    return { ok: true, target: 'pipewire' };
  } catch {
    return { ok: false, error: 'O PipeWire não respondeu.' };
  }
}

async function listApps(ownPids) {
  const apps = [];
  for (const s of listStreams(await dumpOnce())) {
    if (ownPids.has(s.pid)) continue;
    const seen = apps.find((a) => sameApp(a, s));
    if (seen) seen.active = seen.active || s.active;
    else apps.push({ pid: s.pid, name: s.name, exe: s.exe, active: s.active, icon: null });
  }
  return apps.sort((x, y) => (y.active - x.active) || x.name.localeCompare(y.name));
}

let seq = 0;

// Começa a captura. onData recebe PCM s16le 48 kHz estéreo; getOwnPids é consultado a cada mudança
// (o processo de som do Electron pode nascer depois). Resolve com { ok, target | error, stop }.
async function start({ mode, pid }, { onData, onStatus, getOwnPids }) {
  let target = null;
  if (mode === 'app' || mode === 'exclude') {
    target = listStreams(await dumpOnce()).find((s) => s.pid === pid) || null;
    if (!target) return { ok: false, error: 'esse app não está mais tocando som' };
  }
  const nodeName = `telinha-cafe-${process.pid}-${++seq}`;
  const rec = spawn('pw-record', ['--target', '0', '--rate', '48000', '--channels', '2', '--format', 's16', '--raw', '--latency', '20ms',
    '--properties', JSON.stringify({ 'node.name': nodeName, 'node.description': 'Telinha Café', 'application.name': 'Telinha Café', 'state.restore-props': false }),
    '-'], { env: ENV, stdio: ['ignore', 'pipe', 'ignore'] });
  const mon = spawn('pw-dump', ['--monitor', '--no-colors'], { env: ENV, stdio: ['ignore', 'pipe', 'ignore'] });

  return new Promise((resolve) => {
    let ready = false;
    let stopped = false;
    let callSeen = false;
    const linking = new Set();

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      for (const p of [rec, mon]) { try { p.kill(); } catch {} }
    };
    const fail = (error) => {
      if (stopped) return;
      stop();
      if (ready) onStatus({ type: 'exit', code: 1 });
      else resolve({ ok: false, error });
    };
    const timer = setTimeout(() => fail('o PipeWire não respondeu'), 8000);

    const update = (objects) => {
      if (stopped) return;
      const recorder = objects.find((o) => propsOf(o)['node.name'] === nodeName && /:Node$/.test(o.type || ''));
      if (!recorder) return;
      const inputs = objects.filter((o) => /:Port$/.test(o.type || '') && o.info && o.info.direction === 'input' && propsOf(o)['node.id'] === recorder.id);
      if (inputs.length < 2) return;
      const streams = listStreams(objects);
      const picked = pickStreams(streams, { mode, target, ownPids: getOwnPids() });
      for (const link of missingLinks(objects, picked, recorder.id)) {
        if (linking.has(link)) continue;
        linking.add(link);
        execFile('pw-link', link.split(':'), { env: ENV, timeout: 3000 }, () => setTimeout(() => linking.delete(link), 500));
      }
      const hasCall = mode === 'nodiscord' && streams.some((s) => s.isCall);
      if (!ready) {
        ready = true;
        clearTimeout(timer);
        resolve({ ok: true, target: hasCall ? 'discord' : 'all', stop });
      } else if (hasCall && !callSeen) onStatus({ type: 'target', target: 'discord' });
      callSeen = callSeen || hasCall;
    };

    let rest = Buffer.alloc(0);
    rec.stdout.on('data', (chunk) => {
      if (stopped) return;
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const usable = buf.length - (buf.length % 4); // quadros inteiros (16 bits x 2 canais)
      if (usable > 0) onData(Buffer.from(buf.subarray(0, usable)));
      rest = Buffer.from(buf.subarray(usable));
    });
    const parse = createDumpParser(update);
    mon.stdout.setEncoding('utf8');
    mon.stdout.on('data', parse);
    for (const p of [rec, mon]) {
      p.on('error', (e) => fail(e.message));
      p.on('exit', () => fail('o capturador de áudio fechou'));
    }
  });
}

module.exports = { systemEnv, listStreams, pickStreams, missingLinks, createDumpParser, probe, listApps, start };
