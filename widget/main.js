// 88api-usage/widget/main.js — 桌面挂件（Electron 主进程）
// 自己完成：轮询 88API 日志 → 落盘 → 聚合 → 推给渲染层；同时刷新 dashboard.html。
// 形态状态机：card（常驻卡片）↔ island（灵动岛胶囊，吸附顶部居中）↔ expanded（悬停展开）。
const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..');
const STORE = process.env.API88_USAGE_DIR ? path.resolve(process.env.API88_USAGE_DIR) : path.join(ROOT, 'data');
const LOG = path.join(STORE, 'logs.jsonl');
const STATE_FILE = path.join(HERE, 'window.json');
const SHOT = process.env.API88_WIDGET_SHOT || '';
const DEMO = !!process.env.API88_WIDGET_DEMO;
const TZ = 'Asia/Shanghai';

// 灵动岛尺寸（胶囊 / 悬停展开态）。卡片尺寸用 state.w × state.h（用户可拖角改）。
const ISLAND = { w: 300, h: 52 };
const EXPANDED = { w: 384, h: 340 };
// 侧边竖条：横向胶囊整体旋转 90° → 52 宽 × 300 高，贴住左右屏幕边缘
const SIDE = { w: 52, h: 300 };
const SIDE_EDGE = 40;      // 距屏幕边缘多少像素内松手 → 吸成竖条

const DBG = path.join(HERE, 'debug.log');
function log(...a) {
  try {
    fs.appendFileSync(DBG, `[${new Date().toISOString()}] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
  } catch { /* ignore */ }
}
process.on('uncaughtException', (e) => log('uncaught', (e && e.stack) || String(e)));
process.on('unhandledRejection', (e) => log('unhandled', (e && e.stack) || String(e)));
log('boot', { shot: !!SHOT, electron: process.versions.electron, node: process.versions.node });

let win = null;
let tray = null;
let settings = null;
let timer = null;
let busy = false;
let pendingTick = false;    // 拉取中收到的刷新请求（如切换站点），本轮结束后补跑
let lastGood = null;
let tickAt = 0;

// ---- 形态状态 ----
let mode = 'card';          // 'card' | 'island' | 'expanded'
let hover = false;
let cardLastY = null;       // 卡片上一次的 y，用于判断是否「从下方拖进吸附区」
let islandPos = null;       // 灵动岛位置（可拖到屏幕任意位置，持久化到 window.json）
let dragging = false;       // 正在拖动灵动岛（渲染层按下鼠标 → 抬起）
let animTimer = null;
let animating = false;

// ---- 站点状态（多站点：88api / apimart）----
let sites = [];             // 当前显示的站点（已按「不显示」过滤）
let allSites = [];          // 已配置凭据的站点（含被隐藏的，右键菜单用）
let siteData = {};          // id -> 站点数据（lastGood 格式）
let currentSite = 0;        // 当前选中站点索引
let currentSiteId = null;   // 当前选中站点 id（隐藏站点后仍能保持选择）

let state = { x: null, y: null, w: 384, h: 340, poll: 15, pinned: true };
try { Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch { /* 首次运行用默认值 */ }
if (state.h < 340) state.h = 340; // 旧配置高度不足，升级以容纳模型轮播
if (state.island && Number.isFinite(state.island.x) && Number.isFinite(state.island.y)) {
  islandPos = { x: state.island.x, y: state.island.y };
}

function writeState() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch { /* 存不下不影响使用 */ }
}

function persist() {
  try {
    // 动画期间（形态切换）窗口尺寸是中间值，写进去会污染下次启动
    if (animating) return;
    // 只有卡片模式才把位置/尺寸写回（灵动岛的位置单独存 state.island）
    if (mode === 'card' && win && !win.isDestroyed() && !win.isMinimized()) {
      const b = win.getBounds();
      state.x = b.x; state.y = b.y; state.w = b.width; state.h = b.height;
    }
    state.pinned = win ? win.isAlwaysOnTop() : state.pinned;
    writeState();
  } catch { /* 位置存不下不影响使用 */ }
}

// ---------- 数据 ----------
let mods = null;
async function loadMods() {
  if (!mods) {
    mods = {
      sync: await import(pathToFileURL(path.join(ROOT, 'sync.mjs')).href),
      report: await import(pathToFileURL(path.join(ROOT, 'report.mjs')).href),
    };
  }
  return mods;
}

// 示例数据（脱敏预览图用）：不拉真实接口，不泄露真实余额/账户/消费
function demoData() {
  const settings = {
    quotaPerUnit: 500000, displayInCurrency: false, symbol: '¥',
    price: 1, exchangeRate: 1, retentionDays: 7, version: 'demo', systemName: '88API',
  };
  const account = { quota: 64250000, usedQuota: 13130000, username: 'demo' };
  const total = { requests: 198, prompt: 12345678, completion: 234567, cache: 0, quota: 13130000 };
  const today = { requests: 12, prompt: 480000, completion: 32400, cache: 0, quota: 430000 };
  const models = [
    { model: 'gpt-4o-mini', requests: 128, quota: 5600000 },
    { model: 'claude-3.5-sonnet', requests: 45, quota: 4300000 },
    { model: 'gemini-1.5-pro', requests: 25, quota: 3200000 },
  ];
  const modelsToday = [
    { model: 'gpt-4o-mini', requests: 6, quota: 180000 },
    { model: 'claude-3.5-sonnet', requests: 3, quota: 150000 },
    { model: 'gemini-1.5-pro', requests: 3, quota: 100000 },
  ];
  const hourly = [0.1, 0, 0.2, 0, 0.05, 0.3, 0, 0.1, 0.15, 0, 0, 0.25, 0, 0.1, 0.2, 0, 0.05, 0.3, 0.15, 0, 0.1, 0.2, 0.25, 0.43];
  const daily = [0.5, 0.3, 0.8, 0.2, 0.6, 0.4, 0.43];
  return {
    ok: true, settings, account, mode: 'card',
    updatedAt: new Date().toISOString(),
    today, total, avgCost: total.requests ? total.quota / total.requests : 0,
    models, modelsToday, recent: [],
    hourly, daily, rows: 198, added: 0, pinned: true, pollSec: 15,
  };
}

function hourly(rows, st) {
  const now = Math.floor(Date.now() / 1000);
  const cur = Math.floor(now / 3600) * 3600;
  const buckets = Array.from({ length: 24 }, (_, i) => {
    const from = cur - (23 - i) * 3600;
    return { from, to: from + 3600, quota: 0, n: 0 };
  });
  for (const r of rows) {
    if (r.ts < buckets[0].from) continue;
    const i = Math.min(23, Math.max(0, Math.floor((r.ts - buckets[0].from) / 3600)));
    buckets[i].quota += r.quota;
    buckets[i].n++;
  }
  const per = (st && st.quotaPerUnit) || 500000;
  return buckets.map(b => +(b.quota / per).toFixed(6));
}

function daily(rows, st) {
  const per = (st && st.quotaPerUnit) || 500000;
  const day = (ts) => new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
  const now = Math.floor(Date.now() / 1000);
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const d = day(now - i * 86400);
    let quota = 0;
    for (const r of rows) if (day(r.ts) === d) quota += r.quota;
    out.push(+(quota / per).toFixed(6));
  }
  return out;
}

async function pull() {
  const { sync } = await loadMods();
  const headers = sync.loadAuth().headers;
  if (!settings) settings = await sync.loadSettings(headers);

  const rows = sync.loadStore(LOG);
  const known = new Set(rows.map(r => r.requestId || r.id));
  const since = rows.length ? Math.max(0, rows[rows.length - 1].ts - 120) : 0;
  const fetched = await sync.fetchConsumption(headers, since);
  const fresh = fetched.filter(r => !known.has(r.requestId || r.id));
  if (fresh.length) sync.appendStore(LOG, fresh);

  const account = await sync.loadAccount(headers);
  const all = fresh.length ? sync.loadStore(LOG) : rows;
  return { all, account, added: fresh.length };
}

// 读取启用的站点配置：88api（有访问令牌）+ apimart（auth.json 里配了 apiKey）
function loadSiteConfigs(sync) {
  const out = [];
  try { sync.loadAuth(); out.push({ id: '88api', name: '88API', type: '88api' }); } catch { /* 无 88api 令牌 */ }
  try {
    const file = path.join(ROOT, 'auth.json');
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg.apimart && cfg.apimart.apiKey) out.push({ id: 'apimart', name: 'APIMart', type: 'apimart', apiKey: String(cfg.apimart.apiKey).trim() });
    }
  } catch { /* 无 apimart 配置 */ }
  return out;
}

// 被用户在右键菜单里隐藏的站点 id 集合（存在 window.json 的 hidden 数组）
function hiddenSet() {
  return new Set(Array.isArray(state.hidden) ? state.hidden : []);
}

// 切换某个站点显示/隐藏，立即重拉让界面马上反映
function toggleSite(id) {
  const set = hiddenSet();
  if (set.has(id)) set.delete(id); else set.add(id);
  state.hidden = [...set];
  writeState();
  log('toggle-site', { id, hidden: [...set] });
  // 正在拉取时不要直接丢弃这次切换，等这一轮结束再补一次
  if (busy) pendingTick = true; else tick();
}

// 88api 站点：拉日志 + 聚合（现有逻辑）
async function tick88api(sync, report) {
  const { all, account, added } = await pull();
  const agg = report.aggregate(all, settings);
  const meta = { updatedAt: new Date().toISOString(), totalRows: all.length, account };
  report.writeAll(STORE, all, settings, meta, { html: true, refreshSec: 30 });
  return {
    site: '88api', ok: true, settings, account, mode, updatedAt: meta.updatedAt,
    today: agg.today, total: agg.total, avgCost: agg.avgCost,
    models: agg.models.slice(0, 4), modelsToday: agg.modelsToday.slice(0, 3),
    recent: agg.recent.slice(0, 2), hourly: hourly(all, settings), daily: daily(all, settings),
    rows: all.length, added, pinned: win ? win.isAlwaysOnTop() : true, pollSec: state.poll,
  };
}

// APIMart 站点：查余额 + 用量聚合
async function tickApimart(site) {
  const mod = await import(pathToFileURL(path.join(ROOT, 'apimart.mjs')).href);
  return await mod.pullApimart(site.apiKey);
}

// 把用户在界面上粘贴的站点凭据写入项目根 auth.json，立即生效
function setConfig(cfg) {
  const file = path.join(ROOT, 'auth.json');
  try {
    const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const accessToken = String(cfg && cfg.accessToken || '').trim();
    const apimartKey = String(cfg && cfg.apimartKey || '').trim();
    if (accessToken) { cur.accessToken = accessToken; if (cur.userId === undefined) cur.userId = ''; }
    if (apimartKey) cur.apimart = { apiKey: apimartKey };
    fs.writeFileSync(file, JSON.stringify(cur, null, 2));
    tick();
  } catch (e) {
    log('set-config failed', e);
  }
}

let shotDone = false;
async function capture() {
  if (shotDone || !SHOT || !win || win.isDestroyed()) return;
  shotDone = true;
  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(SHOT, img.toPNG());
  } catch (e) {
    console.error('capture failed', e);
  }
  app.quit();
}

function demoPayload() {
  if (process.env.API88_WIDGET_NEEDTOKEN) {
    return { sites: [{ ok: false, site: '88api', mode: 'card', error: '缺少 88API 访问令牌：请创建 auth.json 或在界面粘贴令牌', empty: true, needToken: true }], current: 0 };
  }
  const d1 = demoData();
  const d2 = demoData();
  d2.site = 'apimart';
  d2.settings = { ...d2.settings, symbol: 'C', systemName: 'APIMart' };
  d2.account = { quota: 36155.97, usedQuota: 64.02, username: '' };
  d2.today = { requests: 95, prompt: 880120, completion: 201300, cache: 0, quota: 18.44 };
  d2.total = { requests: 165, prompt: 0, completion: 0, cache: 0, quota: 64.02 };
  d2.models = [
    { model: 'gpt-image-2-official', requests: 39, quota: 18.44 },
    { model: 'claude-sonnet-4.5', requests: 28, quota: 9.1 },
    { model: 'sora-2-pro', requests: 16, quota: 3.2 },
  ];
  d2.modelsToday = [
    { model: 'gpt-image-2-official', requests: 22, quota: 8.1 },
    { model: 'claude-sonnet-4.5', requests: 18, quota: 6.2 },
  ];
  return { sites: [d1, d2], current: 0 };
}

async function tick() {
  if (busy) return;
  busy = true;
  tickAt = Date.now();
  try {
    if (DEMO) {
      const payload = demoPayload();
      if (win && !win.isDestroyed()) win.webContents.send('data', payload);
      if (SHOT) setTimeout(() => capture(), 800);
      return;
    }
    const { sync, report } = await loadMods();
    // 一轮刷新只取一次时间：88api 与 APIMart 拉取耗时不同（APIMart 慢约 3 秒），
    // 各取各的时间会让两个站点显示不一致
    const cycleAt = new Date().toISOString();
    allSites = loadSiteConfigs(sync);
    const hidden = hiddenSet();
    sites = allSites.filter((s) => !hidden.has(s.id));
    if (!sites.length) {
      const payload = allSites.length
        ? { sites: [{ ok: false, site: '', mode, error: '站点全部隐藏 · 右键菜单取消「不显示」即可恢复', empty: true }], current: 0 }
        : { sites: [{ ok: false, site: '88api', mode, error: '缺少 88API 访问令牌', empty: true, needToken: true }], current: 0 };
      if (win && !win.isDestroyed()) win.webContents.send('data', payload);
      return;
    }
    for (const site of sites) {
      try {
        siteData[site.id] = site.type === '88api'
          ? await tick88api(sync, report)
          : await tickApimart(site);
        siteData[site.id].updatedAt = cycleAt;   // 统一刷新时间
      } catch (e) {
        const raw = String(e && e.message || e);
        const needToken = raw.includes('缺少 88API 访问令牌');
        // APIMart 服务器在境外，境内直连会被墙；失败时给出明确提示，而不是静默显示 --
        const msg = site.type === 'apimart' && !needToken
          ? `${raw}（APIMart 服务器在境外，需要开启代理/VPN）`
          : raw;
        const prev = siteData[site.id];
        siteData[site.id] = prev
          ? { ...prev, ok: false, error: msg }
          : { ok: false, site: site.id, mode, error: msg, empty: true, needToken };
      }
    }
    // 选中项按 id 记，站点被隐藏后自动落到第一个可见站点
    let idx = sites.findIndex((s) => s.id === currentSiteId);
    if (idx < 0) idx = 0;
    currentSite = idx;
    currentSiteId = sites[idx].id;
    const payload = { sites: sites.map(s => siteData[s.id]), current: currentSite };
    lastGood = siteData[sites[currentSite].id];
    if (win && !win.isDestroyed()) win.webContents.send('data', payload);
    if (SHOT) setTimeout(() => capture(), 1200);
  } catch (e) {
    const msg = String(e && e.message || e);
    const payload = { sites: [{ ok: false, site: '88api', mode, error: msg, empty: true, needToken: msg.includes('缺少') }], current: 0 };
    if (win && !win.isDestroyed()) win.webContents.send('data', payload);
  } finally {
    busy = false;
    if (pendingTick) { pendingTick = false; tick(); }
  }
}

function schedule() {
  clearInterval(timer);
  timer = setInterval(tick, Math.max(5, state.poll) * 1000);
}

// ---------- 形态状态机 ----------
function workArea() {
  try { return screen.getPrimaryDisplay().workArea; }
  catch { return { x: 0, y: 0, width: 1920, height: 1040 }; }
}

// 灵动岛可以待在工作区任意位置（默认顶部居中），只保证整颗胶囊不出屏
function clampBox(p, w, h) {
  const a = workArea();
  return {
    x: Math.round(Math.min(Math.max(p.x, a.x), a.x + a.width - w)),
    y: Math.round(Math.min(Math.max(p.y, a.y), a.y + a.height - h)),
  };
}
function clampIsland(p) { return clampBox(p, ISLAND.w, ISLAND.h); }
function isSide(m) { return m === 'side-l' || m === 'side-r'; }

function islandBounds() {
  const a = workArea();
  const base = islandPos || { x: a.x + (a.width - ISLAND.w) / 2, y: a.y + 8 };
  const p = clampIsland(base);
  return { x: p.x, y: p.y, width: ISLAND.w, height: ISLAND.h };
}
// 竖条贴边：x 固定贴住边缘，纵向位置沿用松手时的位置（没给就居中）
function sideBounds(edge, y) {
  const a = workArea();
  const yy = Number.isFinite(y)
    ? Math.round(Math.min(Math.max(y, a.y), a.y + a.height - SIDE.h))
    : Math.round(a.y + (a.height - SIDE.h) / 2);
  return {
    x: edge === 'left' ? a.x : Math.round(a.x + a.width - SIDE.w),
    y: yy, width: SIDE.w, height: SIDE.h,
  };
}
function expandedBounds() {
  const a = workArea();
  return { x: Math.round(a.x + (a.width - EXPANDED.w) / 2), y: Math.round(a.y + 8), width: EXPANDED.w, height: EXPANDED.h };
}

function pushMode() {
  if (win && !win.isDestroyed()) win.webContents.send('mode', mode);
}

function setResizableForMode() {
  if (!win || win.isDestroyed()) return;
  const r = mode === 'card';
  if (win.isResizable() !== r) win.setResizable(r);
}

// 平滑补间窗口 bounds（easeOutCubic），动画期间不触发吸附检测
function animateBounds(to, dur = 240) {
  if (!win || win.isDestroyed()) { return; }
  const from = win.getBounds();
  const t0 = Date.now();
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  clearInterval(animTimer);
  animating = true;
  animTimer = setInterval(() => {
    const p = Math.min(1, (Date.now() - t0) / dur);
    const e = ease(p);
    if (win && !win.isDestroyed()) {
      win.setBounds({
        x: Math.round(from.x + (to.x - from.x) * e),
        y: Math.round(from.y + (to.y - from.y) * e),
        width: Math.round(from.width + (to.width - from.width) * e),
        height: Math.round(from.height + (to.height - from.height) * e),
      });
    }
    if (p >= 1) { clearInterval(animTimer); animating = false; }
  }, 16);
}

// 卡片拖到屏幕上方 → 在当前位置收成灵动岛（横向不再要求居中）
// 只有「从吸附区下方拖进吸附区」才收；已经贴在顶部的卡片怎么拖都不收，
// 否则双击展开成卡片后会立刻又被吸回胶囊
function maybeSnap() {
  if (animating || !win || win.isDestroyed()) return;
  if (mode !== 'card') { cardLastY = null; return; }
  const a = workArea();
  const b = win.getBounds();
  const inZone = b.y <= a.y + 48;
  const entered = inZone && cardLastY !== null && cardLastY > a.y + 48;
  cardLastY = b.y;
  if (entered) enterIsland(b);
}

function enterIsland(from, keepY = false) {
  const a = workArea();
  const cy = keepY ? from.y + from.height / 2 - ISLAND.h / 2 : a.y + 8;
  islandPos = clampIsland({ x: from.x + (from.width - ISLAND.w) / 2, y: cy });
  state.island = islandPos;
  writeState();
  mode = 'island'; hover = false;
  cardLastY = null;
  pushMode(); setResizableForMode();
  animateBounds(islandBounds(), 240);
}

// 吸成左右竖条（纵向沿用松手位置）
function enterSide(edge, y) {
  if (!win || win.isDestroyed()) return;
  mode = edge === 'left' ? 'side-l' : 'side-r';
  cardLastY = null;
  pushMode(); setResizableForMode();
  animateBounds(sideBounds(edge, y), 240);
  log('side-snap', { edge, y: y ?? null, to: sideBounds(edge, y) });
}

// 恢复卡片：以**胶囊当前的位置**为准展开——顶边不变、水平居中，
// 不再回到「吸附前的那个卡片位置」（那样会视觉跳一下）
function restoreCard() {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  mode = 'card'; hover = false;
  cardLastY = null;                 // 展开后第一次移动只记录，不触发吸附
  const w = state.w || 384, h = state.h || 340;
  const a = workArea();
  let x = Math.round(b.x + b.width / 2 - w / 2);
  let y = Math.round(b.y);
  x = Math.min(Math.max(x, a.x), a.x + a.width - w);
  y = Math.min(Math.max(y, a.y), a.y + a.height - h);
  pushMode(); setResizableForMode();
  animateBounds({ x, y, width: w, height: h }, 240);
  log('restore', { from: { x: b.x, y: b.y }, to: { x, y } });
}

function setHover(v) {
  if (mode === 'card') return; // 卡片模式没有悬停展开
  hover = !!v;
  if (mode === 'island' || mode === 'expanded') {
    if (v && mode !== 'expanded') {
      mode = 'expanded'; pushMode(); setResizableForMode();
      animateBounds(expandedBounds(), 240);
    } else if (!v && mode !== 'island') {
      mode = 'island'; pushMode(); setResizableForMode();
      animateBounds(islandBounds(), 240);
    }
  }
}

function snapToIsland() {
  if (mode !== 'card' || !win || win.isDestroyed()) return;
  enterIsland(win.getBounds());
}

// ---------- 窗口 ----------
function defaultPos(w, h) {
  const a = workArea();
  return { x: a.x + a.width - w - 28, y: a.y + 28 };
}

function createWindow() {
  const w = state.w, h = state.h;

  // 截图自检可指定初始形态（仅 SHOT 模式生效）
  let initMode = 'card';
  if (SHOT) {
    const m = process.env.API88_WIDGET_MODE;
    if (m === 'island' || m === 'expanded' || m === 'side-l' || m === 'side-r') initMode = m;
  }
  mode = initMode;

  let pos, size;
  if (mode === 'island') { const b = islandBounds(); pos = { x: b.x, y: b.y }; size = { w: b.width, h: b.height }; }
  else if (isSide(mode)) { const b = sideBounds(mode === 'side-l' ? 'left' : 'right'); pos = { x: b.x, y: b.y }; size = { w: b.width, h: b.height }; }
  else if (mode === 'expanded') { const b = expandedBounds(); pos = { x: b.x, y: b.y }; size = { w: b.width, h: b.height }; }
  else { pos = state.x === null ? defaultPos(w, h) : { x: state.x, y: state.y }; size = { w, h }; }

  win = new BrowserWindow({
    width: size.w, height: size.h, x: pos.x, y: pos.y,
    frame: false, transparent: true, resizable: mode === 'card', maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: state.pinned, hasShadow: false,
    fullscreenable: false, show: false,
    icon: path.join(HERE, 'icon.png'),
    webPreferences: {
      preload: path.join(HERE, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  win.setAlwaysOnTop(state.pinned, 'floating');
  win.loadFile(path.join(HERE, 'index.html'));
  win.once('ready-to-show', () => { win.show(); log('shown', { mode, bounds: win.getBounds(), area: workArea() }); });
  // 页面加载完可能还没等到第一轮数据，补推一次已有结果
  win.webContents.on('did-finish-load', () => {
    if (lastGood) win.webContents.send('data', lastGood);
    pushMode();
  });
  // 卡片拖动时落盘并检测吸附（手动拖动时每帧都会 moved，拖动中不写文件）；
  // 灵动岛/竖条的位置由 drag-end 单独存档
  win.on('moved', () => { if (mode === 'card' && !dragging) persist(); maybeSnap(); });
  win.on('resized', persist);
  win.on('closed', () => { win = null; });
  win.on('blur', persist);

  win.webContents.on('context-menu', () => openMenu());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') app.quit();
  });

  if (SHOT) {
    // 视觉自检：等首帧数据渲染完成再截图，最多等 25 秒
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => capture(), 25000).unref?.();
    });
  }
}

function openMenu() {
  log('menu', { mode });   // 记录菜单被打开（排查「右键没反应」用）
  Menu.buildFromTemplate([
    { label: win && win.isAlwaysOnTop() ? '取消置顶' : '窗口置顶', click: () => togglePin() },
    { type: 'separator' },
    {
      label: `刷新间隔（当前 ${state.poll}s）`,
      submenu: [5, 10, 15, 30, 60].map(s => ({
        label: `${s} 秒`, type: 'radio', checked: state.poll === s,
        click: () => { state.poll = s; persist(); schedule(); tick(); },
      })),
    },
    { label: '立即刷新', click: () => tick() },
    { type: 'separator' },
    {
      label: '不显示 88API',
      type: 'checkbox',
      checked: hiddenSet().has('88api'),
      enabled: allSites.some((s) => s.id === '88api'),
      click: () => toggleSite('88api'),
    },
    {
      label: '不显示 APIMart',
      type: 'checkbox',
      checked: hiddenSet().has('apimart'),
      enabled: allSites.some((s) => s.id === 'apimart'),
      click: () => toggleSite('apimart'),
    },
    { type: 'separator' },
    { label: '配置站点凭据', click: () => { if (win && !win.isDestroyed()) win.webContents.send('open-config'); } },
    { type: 'separator' },
    { label: mode === 'card' ? '收起为灵动岛' : '恢复为卡片', click: () => { if (mode === 'card') snapToIsland(); else restoreCard(); } },
    { label: '打开完整看板', click: () => shell.openPath(path.join(ROOT, 'dashboard.html')) },
    { label: '打开数据目录', click: () => shell.openPath(STORE) },
    { type: 'separator' },
    { label: '退出挂件', click: () => app.quit() },
  ]).popup({ window: win });
}

function togglePin() {
  if (!win) return;
  const next = !win.isAlwaysOnTop();
  win.setAlwaysOnTop(next, 'floating');
  persist();
  win.webContents.send('pinned', next);
}

ipcMain.on('action', (_e, name, arg) => {
  if (name === 'pin') togglePin();
  else if (name === 'refresh') tick();
  else if (name === 'dashboard') shell.openPath(path.join(ROOT, 'dashboard.html'));
  else if (name === 'quit') app.quit();
  else if (name === 'menu') openMenu();
  else if (name === 'hover') setHover(!!arg);
  else if (name === 'restore') restoreCard();
  else if (name === 'to-island') snapToIsland();
  else if (name === 'toggle-site') toggleSite(String(arg || ''));
  // 灵动岛拖动：用渲染层的 screenX/screenY 增量来挪窗口。
  // 不用 -webkit-app-region:drag，是因为它会把 hover / 双击事件吞掉，胶囊就没法双击展开了。
  else if (name === 'drag-start') { dragging = mode === 'card' || mode === 'island' || isSide(mode); }
  else if (name === 'move-by') {
    // 动画途中（吸附/展开）不跟随，避免和补间打架
    if (dragging && !animating && win && !win.isDestroyed() && arg) {
      const b = win.getBounds();
      // 按当前窗口尺寸夹取，卡片 / 横向胶囊 / 竖条都能拖
      const p = clampBox({ x: b.x + (Number(arg.dx) || 0), y: b.y + (Number(arg.dy) || 0) }, b.width, b.height);
      if (p.x !== b.x || p.y !== b.y) win.setPosition(p.x, p.y);
    }
  }
  else if (name === 'drag-end') {
    if (dragging && win && !win.isDestroyed()) {
      if (mode === 'card') {
        persist();                      // 卡片拖动结束才落盘（拖动中不写文件）
      } else {
        const b = win.getBounds();
        const a = workArea();
        const nearLeft = b.x <= a.x + SIDE_EDGE;
        const nearRight = b.x + b.width >= a.x + a.width - SIDE_EDGE;
        if (nearLeft || nearRight) {
          // 松手时贴着左右边缘 → 转成竖条贴边，纵向以松手点为中心
          enterSide(nearLeft ? 'left' : 'right', b.y + b.height / 2 - SIDE.h / 2);
        } else if (isSide(mode)) {
          enterIsland(b, true);         // 竖条被拖离边缘 → 变回横向胶囊
        } else if (mode === 'island') {
          islandPos = { x: b.x, y: b.y };
          state.island = islandPos;
          writeState();
          log('island-moved', islandPos);   // 拖动落点记一笔，出问题好查
        }
      }
    }
    dragging = false;
  }
  else if (name === 'set-config') setConfig(arg);
  else if (name === 'open-88api') shell.openExternal('https://88api.net');
  else if (name === 'open-apimart') shell.openExternal('https://apimart.ai/keys');
  else if (name === 'switch-site') {
    const i = Number(arg);
    if (sites.length && i >= 0 && i < sites.length) {
      currentSite = i;
      currentSiteId = sites[i].id;
      const payload = { sites: sites.map(s => siteData[s.id]), current: currentSite };
      if (win && !win.isDestroyed()) win.webContents.send('data', payload);
    }
  }
});

// ---------- 托盘 ----------
function createTray() {
  try {
    const icon = nativeImage.createFromPath(path.join(HERE, 'icon.png')).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip('API 用量灵动岛');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示 / 隐藏', click: () => { if (!win) return; win.isVisible() ? win.hide() : win.show(); } },
      { label: '立即刷新', click: () => tick() },
      { label: '打开完整看板', click: () => shell.openPath(path.join(ROOT, 'dashboard.html')) },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', () => { if (win) win.isVisible() ? win.hide() : win.show(); });
  } catch { /* 没有托盘也能用 */ }
}

app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');
app.setAppUserModelId('ai.88api.usage.widget');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
  app.whenReady().then(() => {
    log('ready');
    createWindow();
    if (!SHOT) createTray();
    tick();
    schedule();
  });
  app.on('window-all-closed', () => { log('all-closed'); app.quit(); });
  app.on('render-process-gone', (_e, _wc, d) => log('render-gone', d));
  app.on('child-process-gone', (_e, d) => log('child-gone', d));
  app.on('before-quit', () => { log('before-quit'); persist(); clearInterval(timer); clearInterval(animTimer); });
}
