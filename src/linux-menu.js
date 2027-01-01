'use strict';

// Atalho do Telinha no menu de aplicativos do Linux. Dá ícone ao AppImage e associa os links
// telinha:// a ele. Só é criado a pedido da pessoa.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ID = 'telinha-cafe'; // igual ao desktopName do package.json (é o que liga a janela ao ícone)
const MARK = 'X-Telinha-AppImage=true'; // identifica o atalho criado pelo app; outros não são alterados

function dataHome(env = process.env) {
  return env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(os.homedir(), '.local', 'share');
}

const paths = (base) => ({
  desktop: path.join(base, 'applications', `${ID}.desktop`),
  icon: path.join(base, 'icons', 'hicolor', '256x256', 'apps', `${ID}.png`),
});

// Regras de escape da especificação: primeiro as do Exec (entre aspas), depois as de texto comum.
const escapeText = (s) => s.replace(/\\/g, '\\\\');
const quoteExec = (file) => escapeText(`"${file.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`);

function desktopEntry(appImage) {
  if (/[\r\n]/.test(appImage)) throw new Error('caminho inválido');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Telinha Café',
    'Comment=Compartilhamento de tela e câmera entre amigos',
    `Exec=${quoteExec(appImage)} %U`,
    `TryExec=${escapeText(appImage)}`,
    `Icon=${ID}`,
    'Terminal=false',
    'Categories=Network;',
    'MimeType=x-scheme-handler/telinha;',
    `StartupWMClass=${ID}`,
    MARK,
    '',
  ].join('\n');
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
const isOurs = (text) => !!text && text.split('\n').includes(MARK);

const isInstalled = (base = dataHome()) => isOurs(read(paths(base).desktop));

function install(appImage, iconFile, base = dataHome()) {
  const p = paths(base);
  const current = read(p.desktop);
  if (current !== null && !isOurs(current)) throw new Error(`já existe outro atalho em ${p.desktop}`);
  fs.mkdirSync(path.dirname(p.icon), { recursive: true });
  fs.mkdirSync(path.dirname(p.desktop), { recursive: true });
  fs.writeFileSync(p.icon, fs.readFileSync(iconFile)); // copyFile não lê de dentro do asar
  fs.writeFileSync(p.desktop, desktopEntry(appImage));
}

function remove(base = dataHome()) {
  if (!isInstalled(base)) return;
  const p = paths(base);
  fs.rmSync(p.desktop, { force: true });
  fs.rmSync(p.icon, { force: true });
}

// O nome do AppImage muda a cada versão: atualiza o atalho se ele aponta pra outro arquivo.
function refresh(appImage, iconFile, base = dataHome()) {
  const current = read(paths(base).desktop);
  if (isOurs(current) && current !== desktopEntry(appImage)) install(appImage, iconFile, base);
}

module.exports = { desktopEntry, isInstalled, install, remove, refresh, paths };
