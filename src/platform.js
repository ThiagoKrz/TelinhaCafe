'use strict';

// Decisões que dependem do sistema operacional. Só funções puras, testáveis sem o Electron.

// No Wayland só o próprio sistema (portal do PipeWire) pode listar telas e janelas. Mesma condição
// que o Chromium usa pra escolher o capturador do PipeWire.
function usesSystemPicker(platform, env) {
  return platform === 'linux' && /^wayland/i.test(env.XDG_SESSION_TYPE || '') && !!env.WAYLAND_DISPLAY;
}

// Fonte genérica, que dispensa desktopCapturer.getSources(): ele abriria o portal uma vez a mais.
// O número muda a cada pedido. Com um ID repetido, o Chromium reaproveita a captura aberta e o
// "Trocar" continua na tela antiga.
let pickerSeq = 1000; // no Wayland o número não identifica uma tela; -1 e -2 são reservados
function nextSystemPickerSource() {
  return { id: `screen:${pickerSeq++}:0`, name: 'Tela' };
}

// Junta recursos do Chromium aos que já vieram na linha de comando, sem repetir.
function mergeFeatures(current, extra) {
  return [...new Set([...String(current || '').split(','), ...extra].map((f) => f.trim()).filter(Boolean))].join(',');
}

// Arquivo do Release que serve pra esta instalação (null = só dá pra abrir a página).
function pickUpdateAsset(assets, { platform, portable }) {
  const wanted = platform === 'linux' ? /\.AppImage$/i
    : portable ? /portatil\.exe$/i
    : /Setup.*\.exe$/i;
  return (assets || []).find((a) => wanted.test(a.name || '')) || null;
}

module.exports = { usesSystemPicker, nextSystemPickerSource, mergeFeatures, pickUpdateAsset };
