(function (root) {
  'use strict';

  // Bug do Chromium com placas AMD no Linux (issue 574768145): nos quadros-chave codificados pela
  // placa de vídeo, o SPS e o PPS saem DEPOIS da imagem, e quem assiste não consegue abrir o vídeo.
  // Aqui eles voltam pro começo antes do envio. Roda num worker (RTCRtpScriptTransform).

  const SPS = 7, PPS = 8, IDR = 5;

  // Posições dos NALs no formato Annex B (00 00 01, com ou sem um 00 a mais antes).
  function splitNals(data) {
    const nals = [];
    for (let i = 0; i + 3 < data.length; i++) {
      if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
      const start = i > 0 && data[i - 1] === 0 ? i - 1 : i;
      if (nals.length) nals[nals.length - 1].end = start;
      nals.push({ type: data[i + 3] & 31, start, end: data.length });
      i += 3;
    }
    return nals;
  }

  // Devolve o quadro-chave com SPS/PPS na frente (o mesmo array se já estava certo), ou null se
  // não tem conserto. Nesse caso, descartar e pedir outro quadro-chave.
  function fixKeyFrame(data) {
    const nals = splitNals(data);
    const firstIdr = nals.findIndex((n) => n.type === IDR);
    if (firstIdr < 0 || nals[0].start !== 0) return null;
    const isHeader = (n) => n.type === SPS || n.type === PPS;
    const headers = nals.filter(isHeader);
    if (!headers.some((n) => n.type === SPS) || !headers.some((n) => n.type === PPS)) return null;
    if (!nals.slice(firstIdr).some(isHeader)) return data;
    const out = new Uint8Array(data.length);
    let pos = 0;
    for (const n of [...headers, ...nals.filter((x) => !isHeader(x))]) {
      out.set(data.subarray(n.start, n.end), pos);
      pos += n.end - n.start;
    }
    return out;
  }

  const api = { fixKeyFrame };
  if (typeof module === 'object' && module.exports) module.exports = api;

  if (typeof root.WorkerGlobalScope !== 'undefined') {
    root.onrtctransform = (event) => {
      const { readable, writable } = event.transformer;
      let waitingKey = false;
      let broken = 0; // quadros-chave sem conserto seguidos
      let lastAsk = 0;
      const askKey = () => {
        const now = Date.now();
        if (now - lastAsk < 300) return;
        lastAsk = now;
        event.transformer.generateKeyFrame().catch(() => {});
      };
      readable.pipeThrough(new TransformStream({
        transform(frame, controller) {
          const mime = frame.getMetadata().mimeType;
          if (mime && !/h264/i.test(mime)) return controller.enqueue(frame);
          if (frame.type === 'key') {
            const data = new Uint8Array(frame.data);
            const fixed = fixKeyFrame(data);
            waitingKey = !fixed;
            if (!fixed) {
              broken += 1;
              if (broken === 6) root.postMessage('gpu-broken');
              return askKey();
            }
            broken = 0;
            if (fixed !== data) frame.data = fixed.buffer;
          } else if (waitingKey) {
            return askKey(); // não dá pra decodificar sem o quadro-chave
          }
          controller.enqueue(frame);
        },
      })).pipeTo(writable).catch(() => {});
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
