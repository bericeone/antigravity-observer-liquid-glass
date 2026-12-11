'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const PLUGIN_ID = 'gemini-neko-cockpit';
const BINDING_NAME = '__geminiNekoHudCall';
const FRAME_KEYS = ['idle', 'eat', 'grin', 'xd', 'wait'];
const BUILTIN_SKINS = ['purple', 'heterochromia'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SOUND_FILES = [
  'boing_press',
  'boing_release',
  'nya_press',
  'nya_release',
  'duck_press',
  'duck_release',
  'combo_chime',
  'review_alert'
];

const AUDIO_MIME_MAP = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
};

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif'
};

const DEFAULT_ANCHOR = {
  v: 2,
  hAnchor: 'right',
  hDist: 0,
  vAnchor: 'bottom',
  vDist: 0
};

const DEFAULT_PREFS = {
  prefsVersion: 2,
  enabled: true,
  showStatsBar: true,
  size: 112,
  bubbleScale: 1,
  opacity: 1,
  soundEnabled: true,
  soundSet: 'boing',
  volume: 0.78,
  customAudioPath: '',
  completionEasterEgg: true,
  completionSound: false,
  turnCostBubble: true,
  reviewAlertEnabled: true,
  reviewAlertSound: true,
  skin: 'purple',
  anchor: { ...DEFAULT_ANCHOR },
  patCount: 0,
  customDialogues: [],
  customFrames: {
    idle: '',
    eat: '',
    grin: '',
    xd: '',
    wait: ''
  }
};

function getPluginDir() {
  const cfgDir = process.env.ANTIGRAVITY_CONFIG_DIR
    ? path.resolve(process.env.ANTIGRAVITY_CONFIG_DIR)
    : path.join(os.homedir(), '.gemini', 'config');
  return path.join(cfgDir, 'plugins', PLUGIN_ID);
}

function getDevToolsPortFilePath() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'Antigravity', 'DevToolsActivePort');
}

function readDevToolsPort() {
  try {
    const fp = getDevToolsPortFilePath();
    if (!fs.existsSync(fp)) return null;
    const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const port = parseInt(lines[0], 10);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { port, wsPath: lines[1] || '', file: fp };
  } catch {
    return null;
  }
}

function httpJsonRequest({ host = '127.0.0.1', port, reqPath, headers = {}, timeoutMs = 2000 }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      { host, port, path: reqPath, method: 'GET', headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              finish({ ok: true, data: JSON.parse(text) });
            } catch {
              finish({ ok: false, error: 'Invalid JSON' });
            }
          } else {
            finish({ ok: false, status: res.statusCode, error: text.slice(0, 160) });
          }
        });
      }
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ ok: false, error: 'timeout' });
    });
    req.on('error', (err) => finish({ ok: false, error: err && err.message || 'request error' }));
    req.end();
  });
}

function isMainAntigravityPage(target) {
  if (!target || target.type !== 'page') return false;
  const u = String(target.url || '');
  if (!u || !target.webSocketDebuggerUrl) return false;
  if (/^(devtools|chrome-extension|plugin|data|about|blob):/i.test(u)) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(u);
}

async function listAntigravityCdpPages() {
  const info = readDevToolsPort();
  if (!info) return { ok: false, port: null, pages: [], reason: 'no_port_file' };
  const res = await httpJsonRequest({ port: info.port, reqPath: '/json/list', timeoutMs: 1200 });
  if (!res.ok || !Array.isArray(res.data)) {
    return { ok: false, port: info.port, pages: [], reason: res.error || 'unreachable' };
  }
  const pages = res.data.filter(isMainAntigravityPage);
  return { ok: true, port: info.port, pages };
}

// ---- Prefs & Assets Management (identical schema to legacy main_bridge.js) ----
function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeAnchor(raw, prefsVersion) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ANCHOR };
  const hAnchor = raw.hAnchor === 'left' ? 'left' : 'right';
  const vAnchor = raw.vAnchor === 'top' ? 'top' : 'bottom';
  let hDist = Number.isFinite(Number(raw.hDist)) ? Math.max(0, Math.min(4000, Math.round(Number(raw.hDist)))) : DEFAULT_ANCHOR.hDist;
  let vDist = Number.isFinite(Number(raw.vDist)) ? Math.max(0, Math.min(4000, Math.round(Number(raw.vDist)))) : DEFAULT_ANCHOR.vDist;
  if ((!prefsVersion || Number(prefsVersion) < 2) && hAnchor === 'right' && vAnchor === 'bottom' && hDist <= 24 && vDist <= 32) {
    hDist = 0;
    vDist = 0;
  }
  return { v: 2, hAnchor, hDist, vAnchor, vDist };
}

function normalizeCustomDialogues(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const txt = String(item ?? '').trim().slice(0, 120);
    if (!txt || seen.has(txt)) continue;
    seen.add(txt);
    out.push(txt);
    if (out.length >= 60) break;
  }
  return out;
}

function normalizeCustomFrames(raw) {
  const out = { idle: '', eat: '', grin: '', xd: '', wait: '' };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of FRAME_KEYS) {
    out[k] = typeof raw[k] === 'string' ? raw[k].trim() : '';
  }
  return out;
}

function normalizePrefs(raw) {
  const rawVer = raw && typeof raw === 'object' ? raw.prefsVersion : 2;
  const merged = { ...DEFAULT_PREFS, ...(raw && typeof raw === 'object' ? raw : {}) };
  merged.prefsVersion = 2;
  merged.enabled = merged.enabled !== false;
  merged.showStatsBar = merged.showStatsBar !== false;
  const sz = Number(merged.size);
  merged.size = Number.isFinite(sz) ? Math.max(64, Math.min(200, Math.round(sz))) : DEFAULT_PREFS.size;
  const bs = Number(merged.bubbleScale);
  merged.bubbleScale = Number.isFinite(bs) ? Math.max(0.65, Math.min(1.6, Math.round(bs * 100) / 100)) : 1;
  const op = Number(merged.opacity);
  merged.opacity = Number.isFinite(op) ? Math.max(0.35, Math.min(1, Math.round(op * 100) / 100)) : 1;
  merged.soundEnabled = merged.soundEnabled !== false;
  merged.soundSet = ['boing', 'nya', 'duck', 'custom'].includes(merged.soundSet) ? merged.soundSet : 'boing';
  const vol = Number(merged.volume);
  merged.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, Math.round(vol * 100) / 100)) : DEFAULT_PREFS.volume;
  merged.customAudioPath = typeof merged.customAudioPath === 'string' ? merged.customAudioPath.trim() : '';
  merged.completionEasterEgg = merged.completionEasterEgg !== false;
  merged.completionSound = Boolean(merged.completionSound);
  merged.turnCostBubble = merged.turnCostBubble !== false;
  merged.reviewAlertEnabled = merged.reviewAlertEnabled !== false;
  merged.reviewAlertSound = merged.reviewAlertSound !== false;
  merged.skin = BUILTIN_SKINS.includes(merged.skin) ? merged.skin : 'purple';
  merged.anchor = normalizeAnchor(merged.anchor, rawVer);
  merged.patCount = Math.max(0, parseInt(merged.patCount, 10) || 0);
  merged.customDialogues = normalizeCustomDialogues(merged.customDialogues);
  merged.customFrames = normalizeCustomFrames(merged.customFrames);
  return merged;
}

function readImageDataUrl(filePath, maxBytes = 6 * 1024 * 1024) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
    const ext = path.extname(filePath).toLowerCase();
    const mime = IMAGE_MIME_MAP[ext];
    if (!mime) return '';
    const b64 = fs.readFileSync(filePath).toString('base64');
    return `data:${mime};base64,${b64}`;
  } catch {
    return '';
  }
}

function readBase64Asset(filePath, maxBytes = 8 * 1024 * 1024) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return '';
    return fs.readFileSync(filePath).toString('base64');
  } catch {
    return '';
  }
}

function createPrefsStore(pluginDir) {
  const prefsPath = path.join(pluginDir, 'hud_prefs.json');
  const customAssetsDir = path.join(pluginDir, 'assets', 'custom');

  function loadPrefs() {
    return normalizePrefs(readJsonSafe(prefsPath));
  }

  function savePrefs(patch) {
    const cur = loadPrefs();
    const next = normalizePrefs({
      ...cur,
      ...(patch && typeof patch === 'object' ? patch : {}),
      anchor: patch && patch.anchor ? patch.anchor : cur.anchor,
      customFrames: patch && patch.customFrames ? { ...cur.customFrames, ...patch.customFrames } : cur.customFrames
    });
    fs.mkdirSync(pluginDir, { recursive: true });
    const tmp = `${prefsPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, prefsPath);
    return next;
  }

  function loadBootAssets(prefs) {
    const builtinSkins = {};
    for (const skin of BUILTIN_SKINS) {
      builtinSkins[skin] = {};
      const dir = skin === 'purple'
        ? path.join(pluginDir, 'assets', 'frames')
        : path.join(pluginDir, 'assets', 'skins', skin);
      for (const k of FRAME_KEYS) {
        for (const ext of ['.webp', '.png']) {
          const fp = path.join(dir, `${k}${ext}`);
          const url = readImageDataUrl(fp);
          if (url) {
            builtinSkins[skin][k] = url;
            break;
          }
        }
      }
    }
    const activeSkin = BUILTIN_SKINS.includes(prefs.skin) ? prefs.skin : 'purple';
    const defaultFrames = { ...(builtinSkins.purple || {}), ...(builtinSkins[activeSkin] || {}) };
    const frames = { ...defaultFrames };
    const cf = prefs.customFrames || {};
    for (const k of FRAME_KEYS) {
      if (cf[k]) {
        const url = readImageDataUrl(cf[k]);
        if (url) frames[k] = url;
      }
    }

    const sounds = {};
    const soundsDir = path.join(pluginDir, 'assets', 'sounds');
    for (const key of SOUND_FILES) {
      for (const ext of ['.wav', '.mp3', '.ogg']) {
        const fp = path.join(soundsDir, `${key}${ext}`);
        const b64 = readBase64Asset(fp);
        if (b64) {
          sounds[key] = b64;
          break;
        }
      }
    }

    let customAudio = null;
    if (prefs.customAudioPath && fs.existsSync(prefs.customAudioPath)) {
      const ext = path.extname(prefs.customAudioPath).toLowerCase();
      const mime = AUDIO_MIME_MAP[ext];
      const b64 = mime ? readBase64Asset(prefs.customAudioPath) : '';
      if (mime && b64) {
        customAudio = { path: prefs.customAudioPath, name: path.basename(prefs.customAudioPath), mime, b64 };
      }
    }
    return { frames, defaultFrames, builtinSkins, sounds, customAudio };
  }

  function saveCustomFrameDataUrl(frameKey, fileName, dataUrl) {
    const key = FRAME_KEYS.includes(frameKey) ? frameKey : 'idle';
    const m = /^data:(image\/(?:png|webp|jpeg|jpg|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!m) return { ok: false, error: '不支持的图片格式' };
    const mime = m[1].toLowerCase();
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (buf.length <= 0 || buf.length > 6 * 1024 * 1024) {
      return { ok: false, error: '图片为空或超过 6MB 限制' };
    }
    const ext = mime === 'image/webp' ? '.webp'
      : mime === 'image/gif' ? '.gif'
      : (mime === 'image/jpeg' || mime === 'image/jpg') ? '.jpg'
      : '.png';
    fs.mkdirSync(customAssetsDir, { recursive: true });
    for (const existingExt of Object.keys(IMAGE_MIME_MAP)) {
      const oldFile = path.join(customAssetsDir, `${key}${existingExt}`);
      if (fs.existsSync(oldFile)) {
        try { fs.rmSync(oldFile, { force: true }); } catch {}
      }
    }
    const destPath = path.join(customAssetsDir, `${key}${ext}`);
    fs.writeFileSync(destPath, buf);
    const current = loadPrefs();
    const prefs = savePrefs({ customFrames: { ...(current.customFrames || {}), [key]: destPath } });
    return { ok: true, frameKey: key, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, prefs };
  }

  function saveCustomAudioDataUrl(fileName, dataUrl) {
    const m = /^data:(audio\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!m) return { ok: false, error: '不支持的音频格式' };
    const mime = m[1].toLowerCase();
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (buf.length <= 0 || buf.length > 8 * 1024 * 1024) {
      return { ok: false, error: '音频为空或超过 8MB 限制' };
    }
    const origExt = path.extname(String(fileName || '')).toLowerCase();
    const ext = AUDIO_MIME_MAP[origExt] ? origExt
      : mime.includes('mpeg') ? '.mp3'
      : mime.includes('ogg') ? '.ogg'
      : mime.includes('webm') ? '.webm'
      : '.wav';
    fs.mkdirSync(customAssetsDir, { recursive: true });
    const destPath = path.join(customAssetsDir, `custom_sound${ext}`);
    fs.writeFileSync(destPath, buf);
    const prefs = savePrefs({ customAudioPath: destPath, soundSet: 'custom', soundEnabled: true });
    return {
      ok: true,
      prefs,
      customAudio: {
        path: destPath,
        name: path.basename(String(fileName || '') || destPath),
        mime,
        b64: buf.toString('base64')
      }
    };
  }

  function resetFrames(frameKey) {
    const current = loadPrefs();
    const nextCustomFrames = { ...(current.customFrames || {}) };
    const targets = (frameKey && FRAME_KEYS.includes(frameKey)) ? [frameKey] : FRAME_KEYS;
    for (const k of targets) {
      if (nextCustomFrames[k] && nextCustomFrames[k].startsWith(customAssetsDir)) {
        try { fs.rmSync(nextCustomFrames[k], { force: true }); } catch {}
      }
      nextCustomFrames[k] = '';
    }
    const prefs = savePrefs({ customFrames: nextCustomFrames });
    const assets = loadBootAssets(prefs);
    return { ok: true, prefs, frames: assets.frames, defaultFrames: assets.defaultFrames, builtinSkins: assets.builtinSkins };
  }

  return { loadPrefs, savePrefs, loadBootAssets, saveCustomFrameDataUrl, saveCustomAudioDataUrl, resetFrames };
}

// ---- Windows Shortcut Maintainer (--remote-debugging-port=0, Obsidian Prism compatible) ----
function ensureAntigravityShortcuts() {
  if (process.platform !== 'win32') {
    return { supported: false, patched: [], alreadySet: [], skipped: [] };
  }
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$wsh = New-Object -ComObject WScript.Shell
$dirs = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')
) | Where-Object { $_ -and (Test-Path $_) }
$patched = @()
$alreadySet = @()
$skipped = @()
foreach ($dir in $dirs) {
  Get-ChildItem -Path $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $sc = $wsh.CreateShortcut($_.FullName)
      if ($sc.TargetPath -and ($sc.TargetPath -match '(?i)Antigravity\\.exe$')) {
        $args = [string]$sc.Arguments
        if ($args -match '--remote-debugging-port=') {
          $alreadySet += $_.FullName
        } else {
          $sc.Arguments = ($args.Trim() + ' --remote-debugging-port=0').Trim()
          $sc.Save()
          $patched += $_.FullName
        }
      }
    } catch {
      $skipped += $_.FullName
    }
  }
}
[PSCustomObject]@{ supported=$true; patched=$patched; alreadySet=$alreadySet; skipped=$skipped } | ConvertTo-Json -Compress
`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 12000,
      windowsHide: true
    }).trim();
    const parsed = JSON.parse(out || '{}');
    const asArr = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
    return {
      supported: true,
      patched: asArr(parsed.patched),
      alreadySet: asArr(parsed.alreadySet),
      skipped: asArr(parsed.skipped)
    };
  } catch (err) {
    return { supported: true, patched: [], alreadySet: [], skipped: [], error: err && err.message };
  }
}

// ---- Minimal Zero-Dependency CDP Page Session (Node 22+ WebSocket) ----
class CdpPageSession {
  constructor(target, onRpcCall, onClose) {
    this.target = target;
    this.onRpcCall = onRpcCall;
    this.onClose = onClose;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    this.injected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket !== 'function') {
        reject(new Error('Global WebSocket unavailable (Node 22+ required)'));
        return;
      }
      const ws = new WebSocket(this.target.webSocketDebuggerUrl);
      this.ws = ws;
      let opened = false;
      const openTimer = setTimeout(() => {
        if (!opened) {
          try { ws.close(); } catch {}
          reject(new Error('CDP WebSocket open timeout'));
        }
      }, 4000);

      ws.addEventListener('open', () => {
        opened = true;
        clearTimeout(openTimer);
        resolve();
      });

      ws.addEventListener('message', (ev) => {
        let msg = null;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result || {});
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params && msg.params.name === BINDING_NAME) {
          void this.handleBindingCall(msg.params.payload);
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(openTimer);
        this.cleanup();
        if (!opened) reject(new Error('CDP WebSocket closed before open'));
      });

      ws.addEventListener('error', () => {
        if (!opened) {
          clearTimeout(openTimer);
          this.cleanup();
          reject(new Error('CDP WebSocket error'));
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) {
        reject(new Error('CDP session closed'));
        return;
      }
      const id = ++this.seq;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async handleBindingCall(rawPayload) {
    let req = null;
    try {
      req = JSON.parse(String(rawPayload || '{}'));
    } catch {
      return;
    }
    const callId = Number(req.id);
    const channel = String(req.channel || '');
    const args = Array.isArray(req.args) ? req.args : [];
    if (!Number.isFinite(callId) || !channel) return;

    let ok = true;
    let payload = null;
    try {
      payload = await this.onRpcCall(channel, args);
    } catch (err) {
      ok = false;
      payload = (err && err.message) || String(err);
    }

    if (this.closed) return;
    const expr = `if (typeof globalThis.__GEMINI_NEKO_CDP_RESOLVE__ === 'function') globalThis.__GEMINI_NEKO_CDP_RESOLVE__(${callId}, ${ok ? 'true' : 'false'}, ${JSON.stringify(payload)});`;
    try {
      await this.send('Runtime.evaluate', { expression: expr, silent: true }, 4000);
    } catch {}
  }

  async injectHud(hudSource) {
    await this.send('Runtime.enable');
    await this.send('Page.enable');
    await this.send('Runtime.addBinding', { name: BINDING_NAME });
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: hudSource });
    await this.send('Runtime.evaluate', { expression: hudSource, awaitPromise: false });
    this.injected = true;
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP session closed'));
    }
    this.pending.clear();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    if (typeof this.onClose === 'function') {
      this.onClose(this.target.id);
    }
  }
}

// ---- Main NekoCdpBridge Coordinator (runs automatically inside Sidecar) ----
class NekoCdpBridge {
  constructor(opts = {}) {
    this.pluginDir = opts.pluginDir || getPluginDir();
    this.getServerInfo = typeof opts.getServerInfo === 'function' ? opts.getServerInfo : () => null;
    this.hudPath = opts.hudPath || this.resolveHudPath();
    this.pollIntervalMs = Math.max(1200, Number(opts.pollIntervalMs) || 2500);
    this.store = createPrefsStore(this.pluginDir);
    this.sessions = new Map();
    this.attaching = new Set();
    this.pollTimer = null;
    this.lastCdpPort = null;
    this.lastError = '';
    this.cachedHudSource = '';
    this.cachedHudMtime = 0;
  }

  resolveHudPath() {
    const candidates = [
      path.join(this.pluginDir, 'hud', 'preload_hud.js'),
      path.resolve(__dirname, '..', '..', 'hud', 'preload_hud.js')
    ];
    for (const fp of candidates) {
      if (fs.existsSync(fp)) return fp;
    }
    return candidates[0];
  }

  readHudSource() {
    const fp = this.resolveHudPath();
    this.hudPath = fp;
    if (!fs.existsSync(fp)) return '';
    const st = fs.statSync(fp);
    if (this.cachedHudSource && st.mtimeMs === this.cachedHudMtime) {
      return this.cachedHudSource;
    }
    this.cachedHudSource = fs.readFileSync(fp, 'utf8');
    this.cachedHudMtime = st.mtimeMs;
    return this.cachedHudSource;
  }

  resolveSidecarEndpoint() {
    const direct = this.getServerInfo();
    if (direct && direct.port) return direct;
    const ptr = readJsonSafe(path.join(this.pluginDir, 'runtime_server.json'));
    if (ptr && ptr.port) return { host: ptr.host || '127.0.0.1', port: ptr.port, token: ptr.token || '' };
    return null;
  }

  async handleRpc(channel, args) {
    if (channel === 'neko-hud:get-boot') {
      const prefs = this.store.loadPrefs();
      const assets = this.store.loadBootAssets(prefs);
      return {
        ok: true,
        mode: 'cdp',
        prefs,
        frames: assets.frames,
        defaultFrames: assets.defaultFrames,
        builtinSkins: assets.builtinSkins,
        sounds: assets.sounds,
        customAudio: assets.customAudio,
        sidecarInfo: this.resolveSidecarEndpoint()
      };
    }
    if (channel === 'neko-hud:save-prefs') {
      return this.store.savePrefs(args[0]);
    }
    if (channel === 'neko-hud:save-custom-frame') {
      return this.store.saveCustomFrameDataUrl(args[0], args[1], args[2]);
    }
    if (channel === 'neko-hud:save-custom-audio') {
      return this.store.saveCustomAudioDataUrl(args[0], args[1]);
    }
    if (channel === 'neko-hud:reset-frames') {
      return this.store.resetFrames(args[0]);
    }

    const info = this.resolveSidecarEndpoint();
    const host = (info && info.host) || '127.0.0.1';
    const port = info && info.port;
    const token = (info && info.token) || '';
    const headers = token ? { 'X-Sidecar-Token': token } : {};

    if (channel === 'neko-hud:get-state') {
      const normalizedConvId = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : '';
      const forceRefresh = args[1];
      if (!port) return { ok: false, error: 'Sidecar HTTP unavailable' };
      const qs = new URLSearchParams();
      qs.set('convId', normalizedConvId);
      qs.set('strict', '1');
      if (forceRefresh) qs.set('refresh', '1');
      if (token) qs.set('token', token);
      const summaryPromise = httpJsonRequest({
        host,
        port,
        reqPath: `/api/hud-summary?${qs.toString()}`,
        headers,
        timeoutMs: 1800
      });
      let quotaPromise = null;
      if (forceRefresh === 'turn-end') {
        const qQs = new URLSearchParams();
        qQs.set('refresh', '1');
        if (token) qQs.set('token', token);
        quotaPromise = httpJsonRequest({
          host,
          port,
          reqPath: `/api/quota?${qQs.toString()}`,
          headers,
          timeoutMs: 2400
        });
      }
      const [res, qRes] = await Promise.all([summaryPromise, quotaPromise]);
      if (res.ok && res.data) {
        if (qRes && qRes.ok && qRes.data && qRes.data.quota) {
          res.data.quota = qRes.data.quota;
        }
        if (!normalizedConvId) res.data.conv = null;
        return res.data;
      }
      return { ok: false, error: res.error || 'hud-summary failed' };
    }

    if (channel === 'neko-hud:get-breakdown') {
      const normalizedConvId = typeof args[0] === 'string' ? args[0].trim().toLowerCase() : '';
      if (!UUID_RE.test(normalizedConvId) || !port) {
        return {
          id: normalizedConvId,
          currentTokens: 0,
          observedCeiling: 0,
          contextSource: 'none',
          compactCount: 0,
          rounds: 0,
          steps: 0,
          tokPerSec: 0,
          ttftMs: 0,
          cacheHitPct: null,
          totalInputTokens: 0,
          totalCacheReadTokens: 0,
          totalOutputTokens: 0,
          totalTokens: 0,
          serverTokenBreakdown: null,
          categories: [],
          activeSkills: [],
          heaviestSteps: [],
          topFiles: []
        };
      }
      const qs = new URLSearchParams({ id: normalizedConvId });
      if (token) qs.set('token', token);
      const res = await httpJsonRequest({
        host,
        port,
        reqPath: `/api/context-breakdown?${qs.toString()}`,
        headers,
        timeoutMs: 2800
      });
      return (res.ok && res.data) ? res.data : { id: normalizedConvId, categories: [], activeSkills: [], heaviestSteps: [], topFiles: [] };
    }

    if (channel === 'neko-hud:list-conversations') {
      if (!port) return [];
      const qs = token ? `?token=${encodeURIComponent(token)}` : '';
      const res = await httpJsonRequest({
        host,
        port,
        reqPath: `/api/status${qs}`,
        headers,
        timeoutMs: 1800
      });
      if (res.ok && res.data && Array.isArray(res.data.conversations)) {
        return res.data.conversations.slice(0, 12).map((c) => ({
          id: c.id,
          title: c.title || c.firstPrompt || c.id.slice(0, 8),
          rounds: c.rounds || c.promptCount || 0,
          steps: c.steps || 0,
          contextPct: c.contextRatio !== null ? Math.round(c.contextRatio * 1000) / 10 : null,
          totalTokens: c.totalTokens || 0,
          cacheHitPct: c.cacheHitPct
        }));
      }
      return [];
    }

    return { ok: false, error: `Unknown channel: ${channel}` };
  }

  async scanAndAttach() {
    const hudSource = this.readHudSource();
    if (!hudSource) {
      this.lastError = `HUD script missing: ${this.hudPath}`;
      return;
    }
    const probe = await listAntigravityCdpPages();
    if (!probe.ok) {
      this.lastCdpPort = probe.port;
      this.lastError = probe.reason || 'CDP unavailable';
      return;
    }
    this.lastCdpPort = probe.port;
    this.lastError = '';

    const activeIds = new Set(probe.pages.map((p) => p.id));
    for (const [id, sess] of this.sessions.entries()) {
      if (!activeIds.has(id) || sess.closed) {
        sess.cleanup();
        this.sessions.delete(id);
      }
    }

    for (const target of probe.pages) {
      if (this.sessions.has(target.id) || this.attaching.has(target.id)) continue;
      this.attaching.add(target.id);
      const sess = new CdpPageSession(
        target,
        (ch, a) => this.handleRpc(ch, a),
        (closedId) => { this.sessions.delete(closedId); }
      );
      try {
        await sess.connect();
        await sess.injectHud(hudSource);
        this.sessions.set(target.id, sess);
      } catch (err) {
        this.lastError = (err && err.message) || 'attach failed';
        sess.cleanup();
      } finally {
        this.attaching.delete(target.id);
      }
    }
  }

  getStatus() {
    return {
      mode: 'cdp-zero-asar',
      cdpPort: this.lastCdpPort,
      attachedCount: this.sessions.size,
      attachedPages: Array.from(this.sessions.values()).map((s) => ({
        id: s.target.id,
        title: s.target.title || '',
        url: s.target.url || '',
        injected: s.injected
      })),
      hudPath: this.hudPath,
      lastError: this.lastError
    };
  }

  start() {
    if (this.pollTimer) return;
    void this.scanAndAttach();
    this.pollTimer = setInterval(() => {
      void this.scanAndAttach();
    }, this.pollIntervalMs);
    if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const sess of this.sessions.values()) {
      sess.cleanup();
    }
    this.sessions.clear();
    this.attaching.clear();
  }
}

module.exports = {
  NekoCdpBridge,
  readDevToolsPort,
  listAntigravityCdpPages,
  ensureAntigravityShortcuts
};
