(function (root) {
  'use strict';

  // Cada pessoa assistindo recebe uma codificação própria, e a placa de vídeo atende poucas ao mesmo
  // tempo. Limite no Linux: o equivalente a duas em 1080p60. O processador cuida do resto.
  const GPU_PIXELS_PER_SEC = 2 * 1920 * 1080 * 60;

  function gpuSlots(q) {
    return Math.max(1, Math.floor(GPU_PIXELS_PER_SEC / (q.w * q.h * q.fps)));
  }

  // Tira o H.264 "packetization-mode=1" da oferta: a placa de vídeo só codifica nesse modo, e no
  // modo 0 o Chromium usa o processador. Sem um H.264 modo 0, devolve a oferta como veio.
  function preferCpuH264(sdp) {
    const lines = sdp.split('\r\n');
    const h264 = new Set();
    const mode0 = new Set();
    const apt = new Map();
    for (const l of lines) {
      let m = /^a=rtpmap:(\d+) H264\//i.exec(l);
      if (m) h264.add(m[1]);
      m = /^a=fmtp:(\d+) (.*)$/.exec(l);
      if (!m) continue;
      if (/packetization-mode=0/.test(m[2])) mode0.add(m[1]);
      const a = /(?:^|;)apt=(\d+)/.exec(m[2]);
      if (a) apt.set(m[1], a[1]);
    }
    const drop = new Set([...h264].filter((pt) => !mode0.has(pt)));
    if (!drop.size || drop.size === h264.size) return sdp;
    for (const [rtx, pt] of apt) if (drop.has(pt)) drop.add(rtx);
    return lines
      .filter((l) => { const m = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(l); return !(m && drop.has(m[1])); })
      .map((l) => (l.startsWith('m=video ') ? l.split(' ').filter((x, i) => i < 3 || !drop.has(x)).join(' ') : l))
      .join('\r\n');
  }

  const api = { gpuSlots, preferCpuH264 };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TelinhaLib = Object.assign(root.TelinhaLib || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : window);
