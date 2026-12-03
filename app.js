// 学习机 Lite — 静态 PWA：内容来自 pack.json，进度存本地，AI 直连 OpenAI 兼容接口
'use strict';

const BUILD = '2026-12-03.11';

// ── 家庭账户 · 使用者档案（2026-11-30 任务单）──────────────────────
// 人 = {id, name}：id 只由 ASCII 组成，云端目录与本地库名一律用 id；
// name 是显示名（可中文，重命名不移动任何数据）。
// 分区键：localStorage 以 #<id> 结尾、IndexedDB 库名 __<id> 结尾。
// 设备级（不分区）：settings / sources / ghcache / schema；书源 zenus_src 保持设备级。

// 按人分区的键：读 LS.xxx 时自动拼 #<当前人 id>。设备级键（settings/sources/schema）不加后缀。
// ghcache 的键在 sync.js 内部硬编码，天然设备级。
const PERSON_LS_KEYS = ['progress', 'log', 'known', 'userCards', 'readpos', 'kpoints', 'cardIndex',
  'inbox', 'inboxDone', 'gen', 'chat', 'cloudOnly', 'knownDeleted', 'matDeleted'];

// 当前人 id。ensurePeople()（下方）在内存变量加载前跑一次，之后由 switchPerson() 改。
// 兜底 'p-main'：保证在任何时序下 LS/库名都有合法后缀，绝不出现裸键。
let __personId = 'p-main';
function currentPersonId() { return __personId; }
function currentPerson() {
  return (settings.people || []).find((p) => p && p.id === __personId) || { id: __personId, name: __personId };
}

// id 只由 ASCII 组成：优先 safeName 变形；洗完为空（纯中文/符号）就用名字短哈希，
// 确定性（重启不乱跳、不依赖 settings 是否写成功），绝不留空壳 'p-'。
function personIdFromName(name) {
  const base = String(name || '').trim().replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '').toLowerCase().slice(0, 24);
  if (base) return 'p-' + base;
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return 'p-u' + h.toString(36).slice(0, 6);
}

// 撞名就加随机后缀（同一个人名建第二次时用）
function newPersonId(name) {
  const taken = new Set(((typeof settings !== 'undefined' && settings.people) || []).map((p) => p && p.id));
  const id = personIdFromName(name);
  if (!taken.has(id) && id !== 'p-') return id;
  let alt;
  do { alt = id + '-' + Math.random().toString(36).slice(2, 6); } while (taken.has(alt));
  return alt;
}

// sync.js 里那份 safeName 的同款语义（sync.js 不保证先加载，这里自持一份）
function personSafeName(s) {
  return String(s || '').trim().replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64);
}

// 一次性迁移（写 peopleMigratedAt 后不再进）：
// 旧 syncPerson（自由字符串）→ people 数组；旧裸 LS 键 → 只读快照拷到 #<id> 键（旧键 7 天后清）。
function ensurePeople() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem('zenus.settings.v1')) || {}; } catch { s = {}; }
  if (s && s.peopleMigratedAt && Array.isArray(s.people) && s.people.length) {
    __personId = s.currentPerson || 'p-main';
    PEOPLE_BOOT = s;
    return s;
  }
  const legacy = String((s && s.syncPerson) || '').trim();
  // 建议 4：旧 syncPerson 是中文时 personSafeName 只留 '_'，洗空 → 会得到空壳 id 'p-'。
  // 统一走 personIdFromName（洗空 → p-u<短哈希>）。
  const person = legacy
    ? { id: personIdFromName(legacy), name: legacy }
    : { id: 'p-main', name: '我' };
  const people = [person];
  s.people = people;
  s.currentPerson = person.id;
  s.peopleMigratedAt = Date.now();
  // 旧裸键 → 新键的只读快照：拷贝不移动；旧键原样留着，7 天后由清理函数删
  const snapKeys = [];
  for (const k of PERSON_LS_KEYS) {
    const base = LS_BASE_OF[k];
    const old = localStorage.getItem(base);
    const neu = localStorage.getItem(base + '#' + person.id);
    if (old !== null && neu === null) {
      try { localStorage.setItem(base + '#' + person.id, old); snapKeys.push(base); } catch { /* 满了就留旧键 */ }
    }
  }
  s.peopleSnapshot = { at: s.peopleMigratedAt, keys: snapKeys };
  try { localStorage.setItem('zenus.settings.v1', JSON.stringify(s)); } catch { /* ignore */ }
  __personId = s.currentPerson || 'p-main';
  PEOPLE_BOOT = s;
  return s;
}
// ensurePeople() 在 `let settings` 初始化之前跑（内存变量要从带后缀的键里加载），
// 它算出的 people/currentPerson 先暂存在这里，settings 建好后再合并进去。
let PEOPLE_BOOT = null;

// LS_BASE_OF：无后缀基名（迁移与快照清理用）；LS：实际使用的键表（按人自动加 #<id>）
const LS_BASE_OF = {
  progress: 'zenus.progress.v1',
  log: 'zenus.log.v1',
  settings: 'zenus.settings.v1',
  chat: 'zenus.chat.v1',
  known: 'zenus.known.v1',
  knownDeleted: 'zenus.knowndeleted.v1',   // §2.1 已掌握删除墓碑 { word: ts }（按人）
  matDeleted: 'zenus.matdeleted.v1',       // §2.2 材料删除墓碑 { recordId: ts }（按人）
  userCards: 'zenus.usercards.v1',
  readpos: 'zenus.readpos.v1',
  kpoints: 'zenus.kpoints.v1',
  cardIndex: 'zenus.cards.index.v1',
  schema: 'zenus.schema.v2',
  sources: 'zenus.sources.v1',
  inbox: 'zenus.inbox.v1',
  inboxDone: 'zenus.inbox.done.v1',
  gen: 'zenus.gen.v1',
  cloudOnly: 'zenus.cloud.only.v1',   // 云端书库：记录里 cloud 有、本机材料库没的那些（按人）
};
const LS = new Proxy(LS_BASE_OF, {
  get(t, k) {
    const base = t[k];
    if (typeof base !== 'string') return base;
    return PERSON_LS_KEYS.includes(k) ? base + '#' + currentPersonId() : base;
  },
});

// 旧快照清理：peopleSnapshot.at 过了 LEARN_KEEP_DAYS 就删旧裸键（只删迁移时记录过的那些）
function cleanupPeopleSnapshot() {
  const snap = settings.peopleSnapshot;
  if (!snap || !snap.at) return;
  if (Date.now() - snap.at < 7 * 86400000) return;
  for (const k of snap.keys || []) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
  delete settings.peopleSnapshot;
  try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
}

// 开工先定人：任何按人键被 loadJSON 读到之前必须跑（inboxDone 等在文件前段就加载）。
ensurePeople();

const DEFAULT_SETTINGS = {
  apiBase: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  key: '',
  dailyNew: 10,
  autoGen: true,   // 200037：翻章后台生成卡片，默认开
  ttsRate: 0.9,
  ctxMsgs: 12,
  syncToken: '',
  syncRepo: 'AW6202/zenus-state',
  syncDevice: '',
  syncPerson: '',
  syncDriver: 'github',   // P1（2026-11-30）：同步通道只读提示；OneDrive 未实现，不给切换
  syncLast: 0,        // 上次「整轮无 rec.error」的成功时间戳（0 = 从未成功）；设置页按它标「已 N 天没同步」
  syncAttempt: 0,     // §1：每次跑完都更新（不论成败）——回前台 5 分钟门控用这个，失败后还能重试
  syncError: '',      // 整轮失败原因（成功即清空）；既有行为不动
  syncRecordsError: '', // §1：书记录同步失败原因（rec.error；成功即清空）
  textsError: '',     // 正文同步 §1.2：上传失败原因（成功即清空）；设置页红字常驻
  searchKey: '',
  visionBase: 'https://api.siliconflow.cn/v1',
  visionModel: 'Qwen/Qwen3-VL-8B-Instruct',
  visionKey: '',
  readFont: 16,
  readLine: 1.8,
  radarLang: 'auto',   // 生词雷达目标语言：auto/en/ja/zh
};

const state = {
  pack: null,
  courseId: null,
  tab: 'review',
  queue: [],
  current: null,
  revealed: false,
  picked: null,
  chat: [],
  busy: false,
  inbox: [],
  // 书架（B5）：NG 书目 + 网页档案混排；at = 数据截至的时间，stale = 这是缓存
  // 今天页（D7）：当前在 NG 读的是哪本 + 该复习多少 + 待确认多少
  today: { at: 0, book: null, reading: [], error: '' },
  shelf: { at: 0, source: '', stale: false, error: '', books: [] },
  shelfFilter: 'all',
  shelfPulling: false,
};

const $ = (s) => document.querySelector(s);

// 安装到主屏幕：浏览器给出提示时先接住，之后由设置页的按钮显式触发
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; });
window.addEventListener('appinstalled', () => { installEvent = null; toast('已安装到主屏幕'); });
const view = $('#view');

// ── 学习机 App 桥 ─────────────────────────────────────────────
// 只有装成 APK（WebView 壳）时才有 window.zenus。浏览器里它不存在，所有调用退回网页原生 API。
// 为什么需要：安卓 WebView 没有 speechSynthesis、读剪贴板也常被拒，这两件事只能交给原生。
// 桥对象是 WebView 在页面加载时注入的，未必赶在我们这段脚本之前 ——
// 所以每次用之前现探，探到了再挂监听；不要在脚本解析时拍板。
let CTRL = null;
function nativePort() {
  const port = window.zenus;
  if (!port || typeof port.postMessage !== 'function') return null;
  if (!CTRL || CTRL.port !== port) {
    CTRL = { port, seq: 0, waiting: new Map() };
    port.addEventListener('message', (e) => {
      let msg = null;
      try { msg = JSON.parse(e.data); } catch { return; }
      const cb = CTRL && CTRL.waiting.get(msg && msg.id);
      if (cb) { CTRL.waiting.delete(msg.id); cb(msg); }
    });
  }
  return CTRL;
}

function nativeCall(cmd, args = {}, timeout = 10000) {
  const ctrl = nativePort();
  if (!ctrl) return Promise.reject(new Error('不在 App 里'));
  return new Promise((resolve, reject) => {
    const id = ++ctrl.seq;
    const timer = setTimeout(() => {
      ctrl.waiting.delete(id);
      reject(new Error('桥超时：' + cmd));
    }, timeout);
    ctrl.waiting.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.ok) resolve(msg.data);
      else reject(new Error(msg.error || '桥调用失败'));
    });
    ctrl.port.postMessage(JSON.stringify({ id, cmd, args }));
  });
}

// ── 原生学习内核（Core）────────────────────────────────
// 只有 APK 里有；浏览器里所有调用返回 null，功能自动退回本地（离线兜底）。
// 约定：Core 是唯一真源，PWA 只做视图；S1 阶段先「导入 + 镜像」，不抢本地主库。
function coreCall(cmd, args = {}, timeout = 15000) {
  if (!nativePort()) return Promise.resolve(null);
  return nativeCall(cmd, args, timeout).catch(() => null);
}

// 2026-12-03 诊断：把网页侧阶段写进原生 action log（同一份 aegis-MMdd.log）。
// 手机上网页在调用 ocr.image 之前就崩时，原生日志一条 OCR 都没有；这个打点是唯一的证据。
// 关键阶段用 await，保证崩溃前这条已经落盘。
async function nativeLog(msg) {
  try {
    if (!nativePort()) return;
    await nativeCall('webLog', { msg: String(msg).slice(0, 280) }, 3000);
  } catch { /* 打点失败不影响主流程 */ }
}

// 桌面快捷方式：原生把 route 记在 SharedPreferences（网页读不到它），由桥的 shortcut.take 取走即清。
// 冷启动（init 里调）和「App 已开时点图标」（原生发 zenus:shortcut 事件）都走这一条。
// 听书那条 route 不会到网页：原生点了就直接起前台服务，不绕网页。
async function takeShortcut() {
  const r = await coreCall('shortcut.take', {}, 4000);
  const route = r && typeof r.route === 'string' ? r.route : '';
  if (route !== 'learn') return;
  if (state.tab === 'today') return;   // 已经在这一页，不用白重绘
  state.tab = 'today';
  render();
}
window.addEventListener('zenus:shortcut', () => { takeShortcut(); });
// 2026-12-03 诊断：启动即打点（证明桥/console 两条链都通）+ 记录被点到的按钮 id。
console.log('pwa loaded build=' + BUILD + ' native=' + !!nativePort());
nativeLog('pwa loaded build=' + BUILD);
document.addEventListener('click', (e) => {
  const t = e.target;
  const id = (t && t.id) || '';
  if (id) console.log('tap #' + id);
}, true);
// 2026-12-03 诊断：JS 异常/未处理 rejection 也落进原生日志（网页崩了才知道崩在哪）。
window.addEventListener('error', (e) => {
  nativeLog('js error ' + (e.message || '') + ' @' + (e.filename || '') + ':' + (e.lineno || 0));
});
window.addEventListener('unhandledrejection', (e) => {
  nativeLog('js rejection ' + String((e && e.reason) || '').slice(0, 200));
});

// AI 收口：App 里走原生 ai.ask（统一 key/规则/偏好/产物），浏览器里返回 null 走原来的直连
async function coreAsk(skill, opts = {}) {
  if (!nativePort()) return null;
  const args = {
    skill,
    input: opts.input || '',
    system: opts.system || '',
    context: opts.context || {},
  };
  // 只传调用方显式给的值：没给就跟随原生的技能默认（json/温度各自不同）
  if (opts.json !== undefined) args.json = opts.json;
  if (opts.temperature !== undefined) args.temperature = opts.temperature;
  // 原生 ZenusAi 读超时 180s；这里必须比它长，否则超时后直连兜底会把同一次请求打两遍
  const r = await coreCall('ai.ask', args, 200000);
  return r && typeof r.text === 'string' ? r.text : null;
}

function toCoreCard(c) {
  return {
    id: c.id,
    front: c.front || '',
    back: c.back || '',
    hint: c.hint || '',
    example: c.example || '',
    exampleCN: c.exampleCN || '',
    phonetic: c.hint || '',
    topic: c.topic || '',
    sourceKind: (c.source && c.source.kind) || 'pwa',
    sourceTitle: (c.source && c.source.title) || '',
    sourceUrl: (c.source && c.source.url) || '',
    bookId: c.bookId || '',
    bookTitle: c.bookTitle || '',
    chapter: c.chapter || 0,
    createdAt: c.createdAt || Date.now(),
    updatedAt: c.updatedAt || Date.now(),
  };
}

// 首次进 App：把本机已有的卡/进度/已掌握/流水一次性导进 Core；幂等，失败下次再试
let coreImporting = false;
async function importToCoreOnce() {
  if (!nativePort() || settings.coreImported || coreImporting) return;
  coreImporting = true;
  try {
    const payload = {
      userCards,
      progress,
      known,
      log: reviewLog.slice(-2000),
    };
    // 慢设备上 2000 条流水可能超过 30 秒；宁可等，也不要超时后重试导致并发导入
    const r = await coreCall('learner.import', { payload }, 60000);
    if (r) {
      settings.coreImported = true;
      saveJSON(LS.settings, settings);
    }
  } finally {
    coreImporting = false;
  }
}

// 拉原生「待确认」：**只列出、不清空**（SPEC §2.3，2026-11-14）。
// 处理状态在这边（按 id 去重），原生保留 7 天；老 APK 没有 inbox.list，
// 退回 inbox.take（那时它还是会清，但至少能拉到）。确认后才变成本地卡。
async function pullCoreInbox() {
  let arr = await coreCall('inbox.list', {}, 8000);
  if (!Array.isArray(arr)) arr = await coreCall('inbox.take', {}, 8000);
  if (!Array.isArray(arr) || !arr.length) return;
  const seen = new Set(state.inbox.map((x) => x.id || x.front));
  // 已经有卡片 / 已标记掌握 / 处理过的，都别再进待确认（2026-11-15）
  const haveCard = new Set((typeof userCards !== 'undefined' && userCards ? userCards : [])
    .map((c) => normWord(c.front)));
  let added = 0;
  const staleIds = [];   // 2026-11-24：过滤掉的行要从 Core 删掉，清掉设备上积压的历史行
  for (const it of arr) {
    const key = it.id || it.front;
    if (!key || seen.has(key)) continue;
    if (inboxDoneHas(it)) {                  // 已经加入/跳过的，别再塞回来
      if (it.id) staleIds.push(it.id);
      continue;
    }
    const w = normWord(it.front || '');
    if (w && (isKnown(it.front) || haveCard.has(w))) {   // 认识的/已有的，不该再问
      if (it.id) staleIds.push(it.id);
      continue;
    }
    // 壳「存卡」没带例句：用 selectionchange 记下的「选区所在句」回填（离线可用）
    if (!it.example) {
      const eg = recallSelectionExample(it.front);
      if (eg) it.example = eg;
    }
    seen.add(key);
    state.inbox.push(it);
    added++;
  }
  // 一次性删：Core 的「待同步」是原始行数，不删就永远比面板的「待确认」大。
  // best-effort：老 APK 没有 inbox.remove，coreCall 吞掉即可，不弹错。
  if (staleIds.length) coreCall('inbox.remove', { ids: staleIds }, 8000).catch(() => {});
  if (added) {
    saveJSON(LS.inbox, state.inbox);
    if (state.tab === 'review') renderReview();
    else toast('有 ' + state.inbox.length + ' 张待确认（阅读器存的）');
  }
}

// 待确认箱的三个拉取触发（SPEC §2.3）：① 打开页面（init 里已经拉）
// ② 切回前台（visibilitychange）③ 从听书界面回来（focus / pageshow）。
// 听书是原生前台服务，回到学习机时 WebView 会先 focus/pageshow，兜住这两个就够。
function bindInboxPull() {
  let last = 0;
  const pull = () => {
    const t = Date.now();
    if (t - last < 1500) return;                    // 三个事件常常一起来，别连发
    last = t;
    pullCoreInbox();
  };
  window.addEventListener('focus', pull);
  window.addEventListener('pageshow', pull);
}

function saveInbox() { saveJSON(LS.inbox, state.inbox); }

// 已处理过的待确认（2026-11-15）：
// 原生 inbox 是「只列出、不清空」+ 7 天过期，学习机这边如果只从 state.inbox 里删掉，
// 下一次 focus/pageshow 拉取会把刚「加入生词」或「跳过」的同一张卡又塞回来 —— 用户看到的就是
// 「跳过的词又出现了」。所以处理过就记一笔（id + 归一化词），拉取时先过滤。
let inboxDone = loadJSON(LS.inboxDone, {});
function inboxDoneHas(it) {
  if (!it) return false;
  if (it.id && inboxDone['id:' + it.id]) return true;
  const w = normWord(it.front || '');
  return !!(w && inboxDone['w:' + w]);
}
function inboxDoneMark(it) {
  if (!it) return;
  const now = Date.now();
  if (it.id) inboxDone['id:' + it.id] = now;
  const w = normWord(it.front || '');
  if (w) inboxDone['w:' + w] = now;
  const cutoff = now - 14 * 24 * 3600 * 1000;      // 原生留 7 天，这边留 14 天
  Object.keys(inboxDone).forEach((k) => { if (!(inboxDone[k] > cutoff)) delete inboxDone[k]; });
  saveJSON(LS.inboxDone, inboxDone);
}

// 撤销跳过（2026-11-23）：把 mark 写的两个键都抹掉，否则 pullCoreInbox 里
// inboxDoneHas() 还会按 id / 归一化词把它挡在待确认箱外 —— 反悔了却一刷新又不见。
function inboxDoneUnmark(it) {
  if (!it) return;
  if (it.id) delete inboxDone['id:' + it.id];
  const w = normWord(it.front || '');
  if (w) delete inboxDone['w:' + w];
  saveJSON(LS.inboxDone, inboxDone);
}

// 读剪贴板：App 里走原生（WebView 常被拒），浏览器里走标准 API
async function readClipText() {
  if (nativePort()) {
    try {
      const t = await nativeCall('clipboard', {}, 4000);
      if (typeof t === 'string') return t;
    } catch { /* 退回网页 API */ }
  }
  if (navigator.clipboard && navigator.clipboard.readText) {
    return await navigator.clipboard.readText();
  }
  return '';
}

// ── 存储 ──────────────────────────────────────────────
function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}
function saveJSON(key, val) { localStorage.setItem(key, JSON.stringify(val)); }

// P1b：复习流水不再 5000 截断。localStorage 写满时不能把内存/IDB 里的全量流水
// 丢掉，也不能假装成功：留一条可见告警，导出与同步改从 IndexedDB 取全量。
function saveReviewLog() {
  try { saveJSON(LS.log, reviewLog); return true; }
  catch (err) {
    if (state && state.learner) {
      state.learner.warn = '复习流水写 localStorage 失败：'
        + String(err && err.message || err) + '；本次全量仍在内存与 IndexedDB，导出/同步不受影响';
    }
    return false;
  }
}

// ── P1 · 学习者数据层（IndexedDB + 导出导入 + FSRS）─────────────
// 设计口径：localStorage 是旧库/迁移源，IndexedDB zenus_learner 是真源。
// 迁移只做一次（meta.migration.migratedAt），旧键留 7 天只读快照，不删除。
const LEARN_DB_BASE = 'zenus_learner';
// 按人分区：库 = zenus_learner__<id>（切人 = 换一整套数据）。
// zenus_src（书源）与 zenus_test 保持设备级不分区，不在这里。
function learnDbName() { return LEARN_DB_BASE + '__' + currentPersonId(); }
const LEARN_DB_VER = 1;
const LEARN_SCHEMA = 'zenus.learner.v1';
const FSRS_PIN = 'ts-fsrs@5.1.0 / FSRS-6';
const LEARN_BACKUP_PREFIX = 'zenus.backup.';
const LEARN_KEEP_DAYS = 7;
const LEARN_STORES = ['cards', 'srs', 'revlog', 'quiz_log', 'drafts', 'meta'];

state.learner = {
  ready: false, migratedAt: 0, counts: {}, warn: '',
  overrides: {}, deleted: new Set(),
};

function fsrsLib() { return (typeof window !== 'undefined' && window.FSRS) ? window.FSRS : null; }

function cardType(card) {
  if (!card) return 'vocab';
  const t = String(card.type || '').toLowerCase();
  if (['vocab', 'sentence', 'cloze', 'audio', 'qa'].includes(t)) return t;
  if (card.audio && (card.audio.key || card.audioKey)) return 'audio';
  if (card.cloze !== undefined || /\{\{c\d+::/.test(String(card.front || ''))) return 'cloze';
  if (card.source && card.source.refId) return 'sentence';
  const f = String(card.front || '').trim();
  return (/\s/.test(f) && f.length > 12) ? 'sentence' : 'vocab';
}

// §5.3 去重键按卡型分开：同一词的两张不同句子卡必须能共存
function cardKey(card) {
  const t = cardType(card);
  const n = normFront(card && card.front);
  if (t === 'sentence') return 'sentence:' + n + '|' + ((card.source && card.source.refId) || '');
  if (t === 'cloze') return 'cloze:' + n + '|' + String(card.clozeIndex === undefined ? 0 : card.clozeIndex);
  if (t === 'audio') return 'audio:' + ((card.audio && card.audio.key) || card.audioKey || n);
  if (t === 'qa') return 'qa:' + n;
  return 'vocab:' + n;
}

function learnerDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('没有 IndexedDB'));
    const req = indexedDB.open(learnDbName(), LEARN_DB_VER);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true; reject(new Error('学习者库打开超时'));
    }, 8000);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of LEARN_STORES) {
        if (db.objectStoreNames.contains(name)) continue;
        const key = (name === 'cards') ? 'id' : (name === 'srs') ? 'cardId' : (name === 'meta') ? 'key' : 'id';
        db.createObjectStore(name, { keyPath: key });
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (settled) { try { req.result.close(); } catch (e) { /* ignore */ } return; }
      settled = true; resolve(req.result);
    };
    req.onerror = () => { clearTimeout(timer); if (!settled) { settled = true; reject(req.error); } };
  });
}

async function idbAll(store) {
  const db = await learnerDb();
  try {
    return await new Promise((res, rej) => {
      const q = db.transaction(store, 'readonly').objectStore(store).getAll();
      q.onsuccess = () => res(q.result || []);
      q.onerror = () => rej(q.error);
    });
  } finally { db.close(); }
}

async function idbGet(store, key) {
  const db = await learnerDb();
  try {
    return await new Promise((res, rej) => {
      const q = db.transaction(store, 'readonly').objectStore(store).get(key);
      q.onsuccess = () => res(q.result || null);
      q.onerror = () => rej(q.error);
    });
  } finally { db.close(); }
}

async function idbPut(store, value) {
  const db = await learnerDb();
  try {
    return await new Promise((res, rej) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  } finally { db.close(); }
}

async function idbPutMany(writes) {
  const db = await learnerDb();
  try {
    return await new Promise((res, rej) => {
      const groups = {};
      for (const [store, value] of writes) (groups[store] = groups[store] || []).push(value);
      const tx = db.transaction(Object.keys(groups), 'readwrite');
      for (const store of Object.keys(groups)) {
        const os = tx.objectStore(store);
        for (const v of groups[store]) os.put(v);
      }
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  } finally { db.close(); }
}

async function idbDelete(store, key) {
  const db = await learnerDb();
  try {
    return await new Promise((res, rej) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  } finally { db.close(); }
}

function srsFromEntry(id, e) {
  const f = e && e.fsrs;
  return {
    cardId: id, due: Number(e && e.due) || 0,
    last_review: Number(e && e.last) || 0,
    state: Number(f && f.state) || 0,
    stability: Number(f && f.stability) || 0,
    difficulty: Number(f && f.difficulty) || 0,
    elapsed_days: Number(f && f.elapsed_days) || 0,
    scheduled_days: Number(f && f.scheduled_days) || Math.max(0, Math.round(Number(e && e.interval) || 0)),
    reps: Number(e && e.reps) || 0, lapses: Number(e && e.lapses) || 0,
    learning_steps: Number(f && f.learning_steps) || 0,
    version: 'FSRS-6', lib: FSRS_PIN, migrator: (f && f.migrated) ? 'log' : '',
    updatedAt: Date.now(),
  };
}

// FSRS-6 评分；坏 srs（缺 stability / 坏日期）回退 New，绝不把页面打崩
function fsrsReview(id, e, rating, now) {
  const F = fsrsLib();
  if (!F || !F.FSRS || !F.createEmptyCard) return null;
  const grade = {
    again: F.Rating.Again, hard: F.Rating.Hard, good: F.Rating.Good, easy: F.Rating.Easy,
  }[rating];
  if (grade === undefined) return null;
  let fresh = false, approx = false;
  try {
    const f = (e && e.fsrs) || {};
    const s = Number(f.stability);
    const st = Number(f.state);
    // P1b：Learning / Relearning 也是合法状态。旧代码只认 Review，导致新卡第一次
    // 评分后每次到期都被当 New 重算，永远卡在 10 分钟学习步且 reps 倒退。
    const valid = Number.isFinite(s) && s > 0 && (Number(e.reps) || 0) > 0
      && [F.State.Learning, F.State.Review, F.State.Relearning].includes(st);
    let card;
    if (valid) {
      // schedule() 已先把 e.reps +1；ts-fsrs 的 card.reps 是「本次评分前」的次数，
      // 这里减回去，否则每次复习会重复 +1。
      const priorReps = Math.max(0, (Number(e.reps) || 0) - 1);
      card = {
        due: new Date(Number(e.due) || now), stability: s,
        difficulty: Number(f.difficulty) || 5,
        elapsed_days: Number(f.elapsed_days) || 0,
        scheduled_days: Number(f.scheduled_days) || 0,
        reps: priorReps, lapses: Number(e.lapses) || 0,
        learning_steps: Number(f.learning_steps) || 0,
        state: st, last_review: new Date(Number(e.last) || now),
      };
      if (isNaN(card.due.getTime())) throw new Error('bad due');
    } else {
      card = F.createEmptyCard(new Date(Number(e.due) || now));
      fresh = true; approx = (Number(e && e.reps) || 0) > 0;
    }
    const out = new F.FSRS().next(card, new Date(now), grade);
    if (!out || !out.card || !out.log) return null;
    return { card: out.card, log: out.log, algo: 'FSRS-6', lib: FSRS_PIN, approx, recovered: false };
  } catch (err) {
    try {
      const out = new F.FSRS().next(F.createEmptyCard(new Date(now)), new Date(now), grade);
      return { card: out.card, log: out.log, algo: 'FSRS-6', lib: FSRS_PIN,
               approx: true, recovered: true, reason: String(err && err.message || err) };
    } catch { return null; }
  }
}

async function persistLearnerReview(id, e, rating, now, fr) {
  if (!state.learner.ready) return;
  try {
    const row = {
      id: id + '@' + now + '@' + rating, cardId: id, rating: rating, reviewedAt: now,
      reviewKind: 'learn', prev: (e && e.fsrs) || null,
      next: fr ? { due: new Date(fr.card.due).getTime(), stability: fr.card.stability } : null,
      algo: fr ? fr.algo : 'sm2', lib: fr ? fr.lib : 'legacy', durationMs: 0,
    };
    await idbPut('revlog', row);
    await idbPut('srs', srsFromEntry(id, e));
  } catch (err) {
    state.learner.warn = '复习流水写不进 IndexedDB：' + String(err && err.message || err);
  }
}

function logQuizEntry(cardId, detail) {
  if (!state.learner.ready) return Promise.resolve(false);
  return idbPut('quiz_log', {
    id: 'quiz-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    cardId, at: Date.now(), detail: detail || null,
  }).catch(() => false);
}

function learnerCounts() {
  const now = Date.now();
  const entries = Object.entries(progress);
  return {
    due: entries.filter(([, e]) => (e.reps || 0) > 0 && (e.due || 0) <= now).length,
    unlearned: entries.filter(([, e]) => !(e.reps > 0)).length,
    known: Object.keys(known).length,
  };
}

async function loadLearnerMeta() {
  const meta = await idbGet('meta', 'migration');
  // §1.1 正文索引存在 learner 快照里（IDB meta，不单独占 LS 键）：
  // 重启后没同步也能列出「云端书库」的正文行；老库没有这个键就保持空。
  try {
    const ti = await idbGet('meta', 'texts-index');
    if (ti && ti.texts) {
      texts = (window.ZSync && typeof ZSync.cleanTexts === 'function')
        ? ZSync.cleanTexts(ti.texts) : ti.texts;
    }
  } catch { /* 老库 / 读失败：按空索引走 */ }
  if (!meta) return false;
  state.learner.migratedAt = Number(meta.migratedAt) || 0;
  state.learner.counts = meta.counts || {};
  state.learner.warn = meta.warn || '';
  const rows = await idbAll('cards');
  const overrides = {};
  const deleted = new Set();
  for (const c of rows) {
    if (c.deletedAt) deleted.add(c.id);
    else if (c.__override) overrides[c.id] = c;
  }
  state.learner.overrides = overrides;
  state.learner.deleted = deleted;
  return true;
}

async function migrateLearner() {
  if (state.learner.ready) return state.learner.counts;
  const before = learnerCounts();
  const db = await learnerDb();
  try {
    if (await loadLearnerMeta()) {
      state.learner.ready = true;
      rebuildCardIndex();
      return state.learner.counts;
    }
    const writes = [];
    const seen = new Map();
    const all = [];
    let staticCardCount = 0;
    for (const c of (state.pack && state.pack.courses) || []) {
      for (const card of c.cards || []) { all.push({ card, deckId: c.id }); staticCardCount++; }
    }
    for (const card of userCards) all.push({ card, deckId: MINE_ID });
    for (const { card, deckId } of all) {
      if (!card || !card.id) continue;
      writes.push(['cards', {
        id: card.id, type: cardType(card), front: card.front || '', back: card.back || '',
        extra: card.extra || card.explain || '', hint: card.hint || '',
        example: card.example || '', exampleCN: card.exampleCN || '',
        cloze: card.cloze, clozeIndex: card.clozeIndex, audio: card.audio || null,
        source: card.source || null, tags: card.tags || [], deckId: deckId,
        status: 'active', createdAt: card.createdAt || Date.now(), updatedAt: card.updatedAt || Date.now(),
        deletedAt: null,
      }]);
      if (card.front) seen.set(cardKey(card), card.id);
    }
    for (const [id, e] of Object.entries(progress)) writes.push(['srs', srsFromEntry(id, e)]);
    const quiz = [];
    for (const row of reviewLog) {
      if (!row || !row.id) continue;
      if (String(row.id).indexOf('quiz-') === 0) {
        quiz.push(['quiz_log', { id: row.id, cardId: row.id, at: row.ts || Date.now(), detail: row }]);
      } else {
        writes.push(['revlog', {
          id: row.id + '@' + (row.ts || 0) + '@' + (row.r || ''), cardId: row.id,
          rating: row.r || '', reviewedAt: row.ts || 0, reviewKind: 'migrated',
          prev: null, next: null, algo: 'legacy-log', lib: FSRS_PIN, durationMs: 0,
        }]);
      }
    }
    writes.push(...quiz);
    await idbPutMany(writes);
    const stored = await idbAll('cards');
    const expected = all.filter((x) => x && x.card && x.card.id).length;
    if (stored.length !== expected) {
      throw new Error('迁移数量对不上：源 ' + expected + ' / 库 ' + stored.length);
    }
    const after = learnerCounts();
    const drift = ['due', 'unlearned', 'known'].filter((k) =>
      before[k] && Math.abs(after[k] - before[k]) / before[k] > 0.05);
    const counts = { cards: stored.length, staticCards: staticCardCount,
                     userCards: userCards.length, progress: Object.keys(progress).length,
                     log: reviewLog.length, deckIndex: seen.size, before, after };
    const stamp = Date.now();
    const backupKey = LEARN_BACKUP_PREFIX + 'migration-' + stamp;
    // 旧键 7 天内保留一份整体快照：meta 只记指针，不删原键，随时可人工回滚
    try {
      localStorage.setItem(backupKey, JSON.stringify({
        at: stamp, progress, log: reviewLog, userCards, known, cardIndex,
      }));
    } catch (e) { /* 存储满也不阻断迁移，旧键本身还在 */ }
    await idbPut('meta', {
      key: 'migration', schema: LEARN_SCHEMA, migratedAt: stamp, fsrs: FSRS_PIN,
      keepUntil: stamp + LEARN_KEEP_DAYS * 86400000,
      counts, warn: drift.length ? '迁移前后偏差 >5%：' + drift.join('/') : '',
      backupPointer: backupKey,
    });
    await loadLearnerMeta();
    rebuildCardIndex();
    state.learner.ready = true;
    return counts;
  } finally {
    db.close();
  }
}

// ── 家庭账户 · 首次迁移旧整库（2026-11-30 任务单 §2 P0-4）──────────
// 旧设备级库 zenus_learner / zenus_materials → zenus_*__<id>（按人）。
// 只做一次：新库 meta 写 family-migration + 设备级 settings 写 familyDbCopiedAt。
// 旧库不删；旧 localStorage 裸键作为只读快照保留，7 天后由 cleanupPeopleSnapshot() 清
// （LEARN_KEEP_DAYS 同款口径）。
// 读旧库整库快照。返回 null = 旧库确实不存在（没什么可搬）；
// 抛异常 = 读失败（被占用/超时/权限）——调用方必须当成「没搬成」，不许写迁移标记。
function idbReadWholeRaw(dbName, stores) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const probe = async () => {
      // databases() 可用时先查存在性，避免 open() 把不存在的旧库凭空建出来
      if (indexedDB.databases) {
        try {
          const list = await indexedDB.databases();
          if (Array.isArray(list) && !list.some((d) => d && d.name === dbName)) return { db: null };
        } catch { /* 列不出来就退到 open 探测，靠 created 标记收拾凭空建的库 */ }
      }
      return await new Promise((res, rej) => {
        let created = false;
        const req = indexedDB.open(dbName);
        req.onupgradeneeded = () => { created = true; };   // 不存在 → 被建了个空库
        req.onsuccess = () => res({ db: req.result, created });
        req.onerror = () => rej(req.error || new Error('打开旧库失败：' + dbName));
        req.onblocked = () => rej(new Error('旧库被占用：' + dbName));
      });
    };
    probe().then(async ({ db, created }) => {
      if (!db) return resolve(null);
      // 凭空建出来的空库：读不到东西就立刻删掉，绝不给用户留垃圾库
      const dropIfCreated = () => {
        if (!created) return;
        try { indexedDB.deleteDatabase(dbName); } catch { /* ignore */ }
      };
      try {
        const present = stores.filter((s) => db.objectStoreNames.contains(s));
        if (!present.length) {
          try { db.close(); } catch { /* ignore */ }
          dropIfCreated();
          return resolve(null);
        }
        const out = [];
        for (const s of present) {
          const rows = await new Promise((res, rej) => {
            const q = db.transaction(s, 'readonly').objectStore(s).getAll();
            q.onsuccess = () => res(q.result || []);
            q.onerror = () => rej(q.error || new Error('读旧库表失败：' + s));
          });
          for (const r of rows) out.push([s, r]);
        }
        try { db.close(); } catch { /* ignore */ }
        resolve(out);
      } catch (err) {
        try { db.close(); } catch { /* ignore */ }
        dropIfCreated();
        reject(err);
      }
    }, reject);
  });
}

async function migrateOldPersonDbs() {
  if (!settings.peopleMigratedAt || settings.familyDbCopiedAt) return false;
  let copiedLearner = 0, copiedMat = 0;
  const errs = [];
  const emsg = (err) => String((err && err.message) || err);
  // 旧学习者库：整库拷（含 meta.migration → migrateLearner() 会识别成已迁移，直接用拷来的数据）
  try {
    const rows = await idbReadWholeRaw(LEARN_DB_BASE, LEARN_STORES);
    if (rows && rows.length) {
      await idbPutMany(rows);
      copiedLearner = rows.length;
    }
  } catch (err) {
    errs.push('旧学习者库迁移失败：' + emsg(err));
  }
  // 旧材料库：materials/documents/archives 三个 store，经 idbOpen() 建好 schema（含索引）再写
  try {
    const rows = await idbReadWholeRaw(MAT_DB_BASE, ['materials', 'documents', 'archives']);
    if (rows && rows.length) {
      const db = await idbOpen();
      try {
        await new Promise((res, rej) => {
          const stores = [...new Set(rows.map(([s]) => s))];
          const tx = db.transaction(stores, 'readwrite');
          for (const [s, r] of rows) tx.objectStore(s).put(r);
          tx.oncomplete = () => res(true);
          tx.onerror = () => rej(tx.error);
        });
        copiedMat = rows.length;
      } finally { db.close(); }
    }
  } catch (err) {
    errs.push('旧材料库迁移失败：' + emsg(err));
  }
  // 只有真的搬完（或旧库确实不存在）才写标记；失败留错误、下次启动重试。
  // 半途失败也不会写脏数据：put 是幂等的（同 key 覆盖），重试等于再做一遍。
  if (errs.length) {
    settings.familyDbCopyError = errs.join('；');
    state.learner.warn = errs.join('；');
    try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    return false;
  }
  delete settings.familyDbCopyError;
  settings.familyDbCopiedAt = Date.now();
  try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
  try {
    await idbPut('meta', {
      key: 'family-migration', at: settings.familyDbCopiedAt,
      from: [LEARN_DB_BASE, MAT_DB_BASE], copied: { learner: copiedLearner, mat: copiedMat },
    });
  } catch { /* 标记写不进去也不阻断（familyDbCopiedAt 已经挡住重跑） */ }
  return true;
}

// ── 家庭账户 · 切换使用者（P0-5）─────────────────────
// 切换 = flush 未落盘 → 关旧人写入（state.learner.ready=false 挡住）→ 改 currentPerson
// → 换一整套内存数据（LS 按人后缀自动切换）→ 重开学习库 → 重渲染。
// 切换期间绝不写旧人的库；切完 ready=true 才放行。
async function switchPerson(id) {
  id = String(id || '').trim();
  if (!id || id === __personId) return false;
  if (!(settings.people || []).some((p) => p && p.id === id)) return false;
  // 1) flush 未落盘
  try {
    saveJSON(LS.progress, progress);
    saveReviewLog();
    saveJSON(LS.known, known);
    saveJSON(LS.knownDeleted, knownDeleted);
    saveJSON(LS.matDeleted, matDeleted);
    saveJSON(LS.userCards, userCards);
    saveJSON(LS.inboxDone, inboxDone);
    saveJSON(LS.readpos, readPositions);
    saveJSON(LS.kpoints, kpStore);
    saveJSON(LS.cardIndex, cardIndex);
    saveInbox();
    saveJSON(LS.chat, state.chat.slice(-60));
  } catch { /* 尽力而为，别因为单个键失败就放弃切换 */ }
  // 2) 挡住一切旧人写入（复习/测验/自动生成都看 state.learner.ready）
  state.learner.ready = false;
  // 3) 改 currentPerson（设备级 settings）；切完冷启动直接进这个人
  // 正文索引按人暂存：会话内切回来还在；不写 LS（走 learner 快照）
  textsByPerson.set(__personId, texts);
  __personId = id;
  personEpoch++;                                   // 飞行中的云上传/下载全部作废
  if (cloudTimer) { clearTimeout(cloudTimer); cloudTimer = null; }
  settings.currentPerson = id;
  try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
  // 4) 内存变量换成新人那套（LS Proxy 按新 id 取键）
  progress = loadJSON(LS.progress, {});
  known = loadJSON(LS.known, {});
  knownDeleted = loadJSON(LS.knownDeleted, {});
  matDeleted = loadJSON(LS.matDeleted, {});
  texts = textsByPerson.get(id) || {};
  userCards = loadJSON(LS.userCards, []);
  reviewLog = loadJSON(LS.log, []);
  state.inbox = loadJSON(LS.inbox, []);
  state.chat = loadJSON(LS.chat, []);
  inboxDone = loadJSON(LS.inboxDone, {});
  readPositions = loadJSON(LS.readpos, {});
  kpStore = loadJSON(LS.kpoints, {});
  cardIndex = loadJSON(LS.cardIndex, {});
  // 阅读器里开着的书属于旧人的材料库，一并关掉
  if (typeof resetBook === 'function') { try { resetBook(); } catch { /* ignore */ } }
  // 5) 学习库重开：新人是空库 → 标准迁移把 pack 卡写进去；ready 由迁移成功后置 true
  state.learner = { ready: false, migratedAt: 0, counts: {}, warn: '', overrides: {}, deleted: new Set() };
  try { await migrateLearner(); }
  catch (err) {
    state.learner.warn = '切换使用者后学习库打开失败：' + String(err && err.message || err);
  }
  rebuildCardIndex();
  renderHeader();
  render();
  return true;
}

async function persistCardOverride(card, extra) {
  if (!state.learner.ready) return false;
  const row = {
    id: card.id, __override: true, type: cardType(card), front: card.front,
    back: card.back || '', hint: card.hint || '', explain: card.explain || '',
    topic: card.topic || '', extra: card.extra || '', tags: card.tags || [],
    options: card.options || [], source: card.source || null,
    updatedAt: Date.now(), ...(extra || {}),
  };
  await idbPut('cards', row);
  state.learner.overrides[card.id] = row;
  return true;
}

async function softDeleteCard(id) {
  if (!id) return false;
  const prev = (await idbGet('cards', id)) || { id, updatedAt: Date.now() };
  await idbPut('cards', { ...prev, deletedAt: Date.now(), updatedAt: Date.now() });
  state.learner.deleted.add(id);
  delete state.learner.overrides[id];
  // §1（2026-12-02）：内存里的自建卡也要摘掉。以前只加墓碑不摘内存，
  // allCards() 渲染时过滤得掉，可「本机卡」计数一直数着它（真机 33 vs 29）。
  const k = userCards.findIndex((c) => c && c.id === id);
  if (k >= 0) { userCards.splice(k, 1); saveJSON(LS.userCards, userCards); }
  scheduleSync();                       // 墓碑要传出去，否则别的设备会把卡推回来
  if (state.tab === 'browse' || state.tab === 'review') render();
  return true;
}

function duplicateIdsOf(id) {
  const all = [];
  for (const c of (state.pack && state.pack.courses) || []) all.push(...(c.cards || []));
  all.push(...userCards);
  const card = all.find((c) => c && c.id === id);
  if (!card) return [];
  const key = cardKey(card);
  return all.filter((c) => c && c.id !== id && !state.learner.deleted.has(c.id) && cardKey(c) === key)
    .map((c) => c.id);
}

// P1c：把 IDB revlog 里 fromId 的行批量改到 toId（真源跟内存一起走）。
async function remapRevlog(fromId, toId) {
  if (!fromId || !toId || fromId === toId || !(state.learner && state.learner.ready)) return 0;
  const rows = (await idbAll('revlog')).filter((r) => r && r.cardId === fromId);
  if (!rows.length) return 0;
  await idbPutMany(rows.map((r) => ['revlog', { ...r, cardId: toId, mergedFrom: fromId }]));
  return rows.length;
}

async function mergeDuplicateCards(keepId, dropId) {
  if (!keepId || !dropId || keepId === dropId) return { merged: false };
  const a = progress[keepId];
  const b = progress[dropId];
  if (b && (!a || (b.reps || 0) > (a.reps || 0) || (b.due || 0) > (a.due || 0))) {
    progress[keepId] = b;
  }
  delete progress[dropId];
  for (const row of reviewLog) {
    if (row.id === dropId) { row.id = keepId; row.mergedFrom = dropId; }
  }
  saveJSON(LS.progress, progress);
  saveReviewLog();
  // P1b：IDB revlog 是真源。只改内存数组会留下 cardId=dropId 的孤儿流水，
  // 合并后历史就断了。P1c：这段抽成 remapRevlog，absorbProgress 也走同一条路。
  let idbRemapped = 0, idbSrsDeleted = false;
  if (state.learner && state.learner.ready) {
    idbRemapped = await remapRevlog(dropId, keepId);
    // 被删卡的 srs 不留：进度已并进 keepId，孤儿 srs 只会让统计和迁移计数漂移
    if (await idbGet('srs', dropId)) {
      await idbDelete('srs', dropId);
      idbSrsDeleted = true;
    }
  }
  await softDeleteCard(dropId);
  return { merged: true, keepId, dropId, idbRemapped, idbSrsDeleted };
}

// 导出：五项一个不少（schema/exportedAt 是包元信息，不算五项）
function exportBundle() {
  return {
    schema: LEARN_SCHEMA, exportedAt: new Date().toISOString(),
    progress: JSON.parse(JSON.stringify(progress)),
    log: JSON.parse(JSON.stringify(reviewLog)),
    userCards: JSON.parse(JSON.stringify(userCards)),
    known: JSON.parse(JSON.stringify(known)),
    cardIndex: JSON.parse(JSON.stringify(cardIndex)),
  };
}

// P1b：IndexedDB revlog 是真源、不设上限；导出/同步把它的行折回 legacy {id,r,ts}
// 形状，和内存数组按 (id,ts) 求并集。localStorage 写失败也不会少带一条流水。
async function idbLegacyLog() {
  const out = [];
  const seen = new Set();
  const add = (row) => {
    if (!row || !row.id || row.ts === undefined) return;
    const k = row.id + '@' + row.ts;
    if (seen.has(k)) return;
    seen.add(k); out.push(row);
  };
  for (const r of reviewLog) add(r);
  if (state.learner && state.learner.ready) {
    try {
      for (const row of await idbAll('revlog')) {
        add({ id: row.cardId, r: row.rating, ts: row.reviewedAt,
              algo: row.algo, lib: row.lib,
              ...(row.mergedFrom ? { mergedFrom: row.mergedFrom } : {}) });
      }
      for (const row of await idbAll('quiz_log')) {
        add({ id: row.id, r: (row.detail && row.detail.r) || 'good', ts: row.at });
      }
    } catch (err) {
      if (state.learner) state.learner.warn = '读 IndexedDB 全量流水失败：' + String(err && err.message || err);
    }
  }
  out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return out;
}

async function exportBundleFull() {
  const b = exportBundle();
  b.log = await idbLegacyLog();
  return b;
}

function validateBundle(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('文件不是一个对象');
  for (const k of ['progress', 'log', 'userCards', 'known', 'cardIndex']) {
    if (!(k in data)) throw new Error('缺字段：' + k);
  }
  if (!data.progress || typeof data.progress !== 'object' || Array.isArray(data.progress)) throw new Error('progress 格式不对');
  if (!Array.isArray(data.log)) throw new Error('log 不是数组');
  if (!Array.isArray(data.userCards)) throw new Error('userCards 不是数组');
  if (!data.known || typeof data.known !== 'object' || Array.isArray(data.known)) throw new Error('known 格式不对');
  if (!data.cardIndex || typeof data.cardIndex !== 'object' || Array.isArray(data.cardIndex)) throw new Error('cardIndex 格式不对');
  const ids = new Set([...Object.keys(data.progress), ...data.userCards.map((c) => c && c.id)]);
  for (const c of (state.pack && state.pack.courses) || []) for (const x of c.cards || []) ids.add(x.id);
  for (const row of data.log) {
    if (!row || !row.id || row.ts === undefined) throw new Error('log 条目缺 id/ts');
    if (!ids.has(row.id)) throw new Error('log 引用了包外卡片：' + row.id);
  }
  return true;
}

function dryRunBundle(data) {
  validateBundle(data);
  const pAdded = Object.keys(data.progress).filter((id) => !progress[id]).length;
  const pMerged = Object.keys(data.progress).filter((id) => !!progress[id]).length;
  const seen = new Set(reviewLog.map((x) => x.id + '@' + x.ts));
  const lAdded = data.log.filter((x) => !seen.has(x.id + '@' + x.ts)).length;
  const kAdded = Object.keys(data.known).filter((k) => !known[k]).length;
  const cIds = new Set(userCards.map((c) => c.id));
  const cAdded = data.userCards.filter((c) => c && c.front && !cIds.has(c.id)).length;
  return {
    valid: true, added: pAdded + lAdded + kAdded + cAdded,
    merged: pMerged, skipped: data.log.length - lAdded,
    detail: { progressAdded: pAdded, progressMerged: pMerged, logAdded: lAdded,
              knownAdded: kAdded, cardsAdded: cAdded },
  };
}

async function applyBundle(data, plan) {
  if (!plan || !plan.valid) throw new Error('必须先 dry-run 通过');
  validateBundle(data);
  const stamp = Date.now();
  localStorage.setItem(LEARN_BACKUP_PREFIX + stamp, JSON.stringify({
    schema: LEARN_SCHEMA, at: stamp, progress, log: reviewLog, userCards, known, cardIndex,
  }));
  for (const [id, v] of Object.entries(data.progress)) {
    const cur = progress[id];
    if (!cur || (v.reps || 0) > (cur.reps || 0) || (v.due || 0) > (cur.due || 0)) progress[id] = v;
  }
  const seen = new Set(reviewLog.map((x) => x.id + '@' + x.ts));
  for (const row of data.log) {
    const k = row.id + '@' + row.ts;
    if (!seen.has(k)) { reviewLog.push(row); seen.add(k); }
  }
  reviewLog.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const [k, v] of Object.entries(data.known)) {
    if (!known[k] || (v.at || 0) > (known[k].at || 0)) known[k] = v;
  }
  for (const c of data.userCards) if (c && c.front) upsertCard(c);
  saveJSON(LS.progress, progress);
  saveReviewLog();
  saveJSON(LS.known, known);
  saveJSON(LS.userCards, userCards);
  rebuildCardIndex();
  if (state.learner.ready) {
    await persistLearnerSnapshot();
  }
  return { ...plan, backupKey: LEARN_BACKUP_PREFIX + stamp };
}

/** §1.1：正文索引写进 learner 快照（IDB meta 的独立键，不碰 migration meta）。 */
async function persistTextsIndex() {
  if (!state.learner || !state.learner.ready) return false;
  try {
    await idbPut('meta', { key: 'texts-index', texts: JSON.parse(JSON.stringify(texts || {})) });
    return true;
  } catch { return false; }
}

async function persistLearnerSnapshot() {
  if (!state.learner.ready) return false;
  const writes = [];
  for (const [id, e] of Object.entries(progress)) writes.push(['srs', srsFromEntry(id, e)]);
  for (const row of reviewLog) {
    if (String(row.id).indexOf('quiz-') === 0) continue;
    writes.push(['revlog', {
      id: row.id + '@' + (row.ts || 0) + '@' + (row.r || ''), cardId: row.id,
      rating: row.r || '', reviewedAt: row.ts || 0, reviewKind: 'imported',
      prev: null, next: null, algo: 'legacy-log', lib: FSRS_PIN, durationMs: 0,
    }]);
  }
  await idbPutMany(writes);
  return true;
}

let progress = loadJSON(LS.progress, {});
let known = loadJSON(LS.known, {});   // 已掌握词表：下次抓生词时跳过
// §2 删除墓碑账：{ key: ts }。只记本机删过的，合并在 sync.js 里按 ts 取最大。
// 与 known 一样按人分区（LS Proxy），切人时必须一起换，否则 A 的墓碑会压掉 B 的词。
let knownDeleted = loadJSON(LS.knownDeleted, {});
let matDeleted = loadJSON(LS.matDeleted, {});
// §1.1 正文索引：{ <docId>: { name, kind, key, size, savedAt, tooBig? } }。
// 按人分区走内存（会话内切来切回不丢）；**不单独存 LS** —— 它随 learner 快照跨设备走，
// 重启后由同步合回来。章节字节不进这里，只在 <人>/texts/<docId>.json。
let texts = {};
const textsByPerson = new Map();
let userCards = loadJSON(LS.userCards, []);  // 阅读时自己存的卡
let reviewLog = loadJSON(LS.log, []);
let settings = { ...DEFAULT_SETTINGS, ...loadJSON(LS.settings, {}) };
// ensurePeople() 在 settings 建好之前跑的，把 people/currentPerson/迁移标记合并进来
if (PEOPLE_BOOT) {
  settings.people = PEOPLE_BOOT.people;
  settings.currentPerson = PEOPLE_BOOT.currentPerson;
  settings.peopleMigratedAt = PEOPLE_BOOT.peopleMigratedAt;
  settings.peopleSnapshot = PEOPLE_BOOT.peopleSnapshot || null;
}
state.inbox = loadJSON(LS.inbox, []);
state.chat = loadJSON(LS.chat, []);

// ── 材料落库（IndexedDB）──────────────────────────────
// 以前导入的正文只存在内存（RDR.book），关掉 App 就没了：读过的文章、打开过的书都得重来一遍。
// 现在把章节正文存进 IndexedDB，阅读器首页列出「最近读过」，点一下接着读。
// 注意：EPUB 的图片是 blob URL，存不下来（只存文字）；PDF 字节太大也不存。
const MAT_DB_BASE = 'zenus_materials';
// 材料库按人分区（书不共享）：库 = zenus_materials__<id>。
// conv.js 也开这个库（documents/archives 两个 store），经 window.__zenusMatDbName 取同一份名字。
function matDbName() { return MAT_DB_BASE + '__' + currentPersonId(); }
window.__zenusMatDbName = matDbName;
const MAT_STORE = 'materials';
const MAT_MAX = 20;                            // 文本类（只存 chapters）最近上限
const MAT_BLOB_MAX = 5;                        // 带 blob 的 PDF/图片/漫画最近上限
const MAT_MAX_BYTES = 30 * 1024 * 1024;        // 单份内容上限 30MB（先看 File.size，超了只存 tooBig 元数据）
const MAT_SHELF_MAX_BYTES = 500 * 1024 * 1024; // 书架总量上限，加入时超了明确拒绝
const MAT_TOO_BIG = '太大 · 未保存内容';

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(matDbName(), 3);
    // WebView 的 IndexedDB 一旦坏掉，open() 可能永远不回调——页面就永远停在加载态，
    // 看起来就是「这一页打不开」。给个上限：超时按失败算，页面降级（空书架/不入库），
    // 错误会走全局错误条画在屏幕上，而不是静默卡死。
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB 打开超时（' + matDbName() + '）'));
    }, 8000);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MAT_STORE)) {
        db.createObjectStore(MAT_STORE, { keyPath: 'id' });
      }
      // v2：文本档案（conv.js 用）——一份材料一条 documents，每次转换一条 archives。
      // 两边都要「缺了就建」，否则谁先打开数据库谁就把另一个的 store 漏掉。
      if (!db.objectStoreNames.contains('documents')) {
        const s = db.createObjectStore('documents', { keyPath: 'docId' });
        s.createIndex('fileHash', 'fingerprint.fileHash', { unique: false });
      }
      if (!db.objectStoreNames.contains('archives')) {
        const a = db.createObjectStore('archives', { keyPath: 'id' });
        a.createIndex('docId', 'docId', { unique: false });
      }
      // v3（2026-11-30 云端书库）：差集上传队列。keyPath 'id' = 材料 id，
      // 同一份材料重复入队只会有一条（幂等）。conv.js 也升到 3 并同样建它。
      if (!db.objectStoreNames.contains('cloudq')) {
        db.createObjectStore('cloudq', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (settled) { try { req.result.close(); } catch (e) { /* 忽略 */ } return; }
      settled = true;
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(req.error);
    };
    req.onblocked = () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB 被占用（' + matDbName() + '）'));
    };
  });
}

async function matGet(id) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MAT_STORE, 'readonly');
    const req = tx.objectStore(MAT_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

// 所有落库都走这里统一盖章：savedAt 只写首次，lastOpenedAt 每次写都刷新，
// shelf 缺省 false 且一旦为 true 就保住（继续抓/重存不能把书架里的书踢出去）。
// 测试里可以显式传 lastOpenedAt 来摆出「老记录」。
async function matPut(rec) {
  const now = Date.now();
  let prev = null;
  try { prev = await matGet(rec.id); } catch (e) { /* 新记录 */ }
  const out = {
    ...(prev || {}),
    ...rec,
    savedAt: (prev && prev.savedAt) || rec.savedAt || now,
    lastOpenedAt: (rec.lastOpenedAt != null ? rec.lastOpenedAt : now),
    shelf: rec.shelf === true || !!(prev && prev.shelf === true),
  };
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MAT_STORE, 'readwrite');
    tx.objectStore(MAT_STORE).put(out);
    tx.oncomplete = () => {
      resolve(true);
      // P0-1：**落库成功**才入云上传队列（有字节材料）。不 await —— 入队失败不该拖累阅读路径。
      cloudEnqueue(out).catch((e) => {
        // 不拖累阅读，但也不能无声：写进设置页的「待上传」一行（任务单 §5）
        try {
          settings.cloudQueueError = '入队失败：' + errText(e);
          saveJSON(LS.settings, settings);
        } catch { /* ignore */ }
      });
    };
    tx.onerror = () => reject(tx.error);
  });
}

async function matAll() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MAT_STORE, 'readonly');
    const req = tx.objectStore(MAT_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function matDelete(id) {
  // §2.2（2026-12-01）：墓碑按**记录 id**（docId）记，不是材料 id（名字|大小）。
  // 先读出材料算 docId，删库成功后才落墓碑、清队列项 —— 别把「删失败」记成墓碑。
  let docId = '';
  try {
    const m = await matGet(id);
    if (m) docId = (m.cloud && m.cloud.docId) || cloudDocId(m.id);
  } catch { /* 读不到材料也要让它从本机删掉，墓碑用 id 兜底 */ }
  if (!docId) docId = cloudDocId(id);
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MAT_STORE, 'readwrite');
    tx.objectStore(MAT_STORE).delete(id);
    tx.oncomplete = async () => {
      const ts = Date.now();
      if (!matDeleted[docId] || ts > Number(matDeleted[docId])) matDeleted[docId] = ts;
      try { saveJSON(LS.matDeleted, matDeleted); } catch { /* ignore */ }
      // 队列项按材料 id 存；清掉它，别让删掉的书下次又被上传/拉回来。
      try { await cloudqDel(id); } catch { /* 清不掉不拖累删除 */ }
      // 云端书库清单里若有这一条也按墓碑摘掉（不删云端文件，只不让它在列表里复活）。
      try {
        const only = loadJSON(LS.cloudOnly, []);
        const kept = (Array.isArray(only) ? only : []).filter((x) =>
          !x || (x.docId !== docId && x.key !== id));
        if (kept.length !== only.length) saveJSON(LS.cloudOnly, kept);
      } catch { /* ignore */ }
      scheduleSync();     // 墓碑要传出去，否则另一台把云端清单又推回来
      resolve(true);
    };
    tx.onerror = () => reject(tx.error);
  });
}

// ── 云端书库 · 差集上传队列（2026-11-30 任务单 P0）──────────────
// 口径照 Koodo：本地书单 vs 云端书单**求差集**上传，不做「读完就传」。
// 云端路径 /apps/Aegis/zenus/<personId>/books/<docId>.<ext>：
// 路径里**不放原名**（中文/重名/长度都难伺候），还原靠记录里的 cloud.origName。
const CLOUD_DIR = 'books';
const CLOUD_RETRY_MIN = [1, 2, 4, 8];    // 失败退避（分钟）：1/2/4/8，之后都按 8
const CLOUD_MAX_TRIES = 5;               // 第 5 次失败停在「失败 M」里等人点重试，不再自动跑
const CLOUD_DEBOUNCE_MS = 60000;         // 入队后 60 秒防抖再跑（连续导几本只跑一轮）

function errText(e) { return String((e && e.message) || e); }

/** 「有字节材料」= 真存了文件的那种；纯 chapters 的网页长文不算（§3 P3：不上传）。 */
function matHasBytes(r) {
  // 2026-12-01 尾巴 §1：漫画往返已做（下载侧复用 parseComicZipBytes 还原 images、保留 entry.key）。
  // 但漫画**必须有整包 zip（blob）**才进上传队列：2026-11-26 之前的老漫画只有 images，
  // 上传时 `m.blob || m.images[0]` 会拿第一张图顶替整包 —— 多图长度不符永久失败、
  // 单图会传出一张 JPEG 冒充漫画，别的设备拉下来解包直接报错（2026-12-01 审）。
  if (!r || r.tooBig) return false;
  if (r.kind === 'comic') return !!r.blob;
  return !!(r.blob || (r.images && r.images.length));
}

/**
 * 材料 id → 云端文件名主干。稳定哈希：同一份材料永远同一个名字（幂等靠它），
 * 又不把中文/`|` 带进 URL 和文件系统。
 * 材料 id 对带 blob 的材料本来就是 `名字|大小`，所以「本地文件改了 → 新 id → 新 docId」自然成立。
 */
function cloudDocId(matId) {
  const s = String(matId || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = ((h1 ^ c) * 0x01000193) >>> 0;
    h2 = (h2 * 31 + c) >>> 0;
  }
  return 'm' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function cloudExt(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : 'bin';
}

function cloudFileName(mat, docId) {
  return (docId || cloudDocId(mat && mat.id)) + '.' + cloudExt(mat && mat.name);
}

function cloudDirOf(rootDir) {
  return String(rootDir || '').replace(/\/+$/, '') + '/' + currentPersonId() + '/' + CLOUD_DIR;
}

async function cloudqAll() {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const q = db.transaction('cloudq', 'readonly').objectStore('cloudq').getAll();
    q.onsuccess = () => resolve(q.result || []);
    q.onerror = () => reject(q.error);
  });
}

async function cloudqPut(rec) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cloudq', 'readwrite');
    tx.objectStore('cloudq').put(rec);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function cloudqDel(id) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('cloudq', 'readwrite');
    tx.objectStore('cloudq').delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function cloudQueueStats() {
  let all = [];
  try { all = await cloudqAll(); } catch { all = []; }
  return {
    queued: all.filter((x) => !x.failed).length,
    failed: all.filter((x) => x.failed).length,
    total: all.length,
  };
}

/**
 * 入队（幂等）：同一材料重复入队只留一条（keyPath=id）。
 * 已经传过的（清单里 size 对得上）直接跳过 —— 否则每次打开书都白跑一轮上传。
 */
async function cloudEnqueue(rec) {
  if (!nativePort()) return false;              // 浏览器里没有桥：不建队列（§3 #7）
  if (!matHasBytes(rec)) return false;
  const size = matBytes(rec);
  // 2026-12-01 polish §1：只比 size 会漏掉「同名同大小但内容改了」（OCR 后重导）。
  // 跳过条件 = 上次上传写回的指纹与当前采样指纹相等；老记录没有 cloud.fp → 重传一次，之后稳定。
  const fp = await matFp(rec);
  if (rec.cloud && rec.cloud.fp && fp && rec.cloud.fp === fp) return false;
  // 已排队就只更新名字/大小/指纹：tries/nextAt/failed 必须保住 —— 否则点开书读一下
  // （matTouch→matPut→这里）就把 5 次上限和退避清零，「失败 M」永远留不住。
  let prev = null;
  try { prev = (await cloudqAll()).find((x) => x && x.id === rec.id) || null; } catch { prev = null; }
  await cloudqPut({
    id: rec.id, name: rec.name || '', size, fp,
    queuedAt: (prev && prev.queuedAt) || Date.now(),
    tries: (prev && Number(prev.tries)) || 0,
    nextAt: (prev && Number(prev.nextAt)) || 0,
    lastError: (prev && prev.lastError) || '',
    failed: !!(prev && prev.failed),
  });
  try { if (settings.cloudQueueError) { settings.cloudQueueError = ''; saveJSON(LS.settings, settings); } } catch { /* ignore */ }
  cloudSchedule();
  return true;
}

let cloudTimer = null;
let cloudBusy = false;
let personEpoch = 0;          // 每次切换使用者 +1；飞行中的异步任务据此作废（2026-12-01 审）

/** 防抖排期：入队后 60 秒跑一次；有失败项时按最近的 nextAt 再叫醒自己。 */
function cloudSchedule(delay) {
  if (!nativePort()) return;
  if (cloudTimer) clearTimeout(cloudTimer);
  cloudTimer = setTimeout(() => {
    cloudTimer = null;
    cloudSyncOnce({ quiet: true }).catch(() => { /* 后台跑，失败已经写进 stats */ });
  }, delay == null ? CLOUD_DEBOUNCE_MS : Math.max(1000, delay));
}

// 一条材料在IndexedDB里实际占的字节数（书架 500MB 口径；tooBig 只有元数据，算 0）
function matBytes(r) {
  if (!r || r.tooBig) return 0;
  if (r.blob) return r.blob.byteLength || r.blob.length || 0;
  if (r.images && r.images.length) {
    return r.images.reduce((n, b) => n + (b.size || b.byteLength || 0), 0);
  }
  return Number(r.bytes) || 0;
}

/**
 * §1 采样指纹：kind|size + 头 8KB + 尾 8KB 的 FNV-1a 32 位（8 位十六进制）。
 * 纯函数、可被 smoke 直接调；只取采样，绝不整份哈希（30MB 书每次开页都会算）。
 * 字节源与上传一致：m.blob || m.images[0]；没字节返回 ''（空指纹一律视为无法判等）。
 */
async function matFp(m) {
  if (!m || m.tooBig) return '';
  const size = matBytes(m);
  if (!(size > 0)) return '';
  const src = m.blob || (m.images && m.images[0]);
  if (!src) return '';
  const HEAD = 8192;
  let head = null, tail = null, whole = null;
  if (ArrayBuffer.isView(src)) {
    whole = new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  } else if (src instanceof ArrayBuffer) {
    whole = new Uint8Array(src);
  } else if (typeof src.slice === 'function' && typeof src.arrayBuffer === 'function') {
    // Blob：先 slice 再取字节，不把整本书读进内存
    const n = Number(src.size) || size;
    if (n <= HEAD * 2) whole = new Uint8Array(await src.slice(0, n).arrayBuffer());
    else {
      head = new Uint8Array(await src.slice(0, HEAD).arrayBuffer());
      tail = new Uint8Array(await src.slice(n - HEAD, n).arrayBuffer());
    }
  } else return '';
  if (whole) {
    if (!whole.length) return '';
    if (whole.length <= HEAD * 2) { head = whole; tail = null; }
    else { head = whole.subarray(0, HEAD); tail = whole.subarray(whole.length - HEAD); }
  }
  if ((!head || !head.length) && (!tail || !tail.length)) return '';
  let h = 0x811c9dc5;                       // FNV-1a 32
  const mix = (b) => { h = ((h ^ b) * 0x01000193) >>> 0; };
  const prefix = String(m.kind || '') + '|' + size;
  for (let i = 0; i < prefix.length; i++) mix(prefix.charCodeAt(i) & 0xff);
  for (const part of [head, tail]) {
    if (!part) continue;
    for (let i = 0; i < part.length; i++) mix(part[i]);
  }
  return h.toString(16).padStart(8, '0');
}

function matIsBlob(r) { return !!(r && (r.blob || (r.images && r.images.length))); }

// 统一 LRU：分文本/带 blob 两组，各留 MAT_MAX / MAT_BLOB_MAX 份。
// shelf:true 的永不淘汰；超了就从 lastOpenedAt 最老的 shelf:false 开始删。
async function matTrim() {
  const all = await matAll();
  const byTime = (a, b) => (a.lastOpenedAt || a.savedAt || 0) - (b.lastOpenedAt || b.savedAt || 0);
  const groups = [all.filter((r) => !matIsBlob(r)), all.filter(matIsBlob)];
  const caps = [MAT_MAX, MAT_BLOB_MAX];
  let removed = 0;
  for (let g = 0; g < groups.length; g++) {
    let need = groups[g].length - caps[g];
    if (need <= 0) continue;
    const rest = groups[g].filter((r) => r.shelf !== true).sort(byTime);
    for (const old of rest) {
      if (need <= 0) break;
      await matDelete(old.id);
      removed++;
      need--;
    }
  }
  return removed;
}

// 加入书架：写库才算数（只改内存不算）；超 500MB 明确拒绝，不静默淘汰书架里的书
async function matAddToShelf(id) {
  let all = [];
  try { all = await matAll(); } catch (e) { return { ok: false, msg: '书架现在读不了，请稍后再试' }; }
  const rec = all.find((r) => r.id === id);
  if (!rec) return { ok: false, msg: '这份材料已经不在了' };
  if (rec.shelf === true) return { ok: true, msg: '已经在书架里了' };
  const used = all.filter((r) => r.shelf === true).reduce((n, r) => n + matBytes(r), 0);
  if (used + matBytes(rec) > MAT_SHELF_MAX_BYTES) {
    return { ok: false, msg: '书架满了，先删几本' };
  }
  await matPut({ id: rec.id, shelf: true, lastOpenedAt: Date.now() });
  return { ok: true, msg: '已加入书架' };
}

// 打开已落库的材料 = 最近一次打开，刷新 lastOpenedAt（savedAt 由 matPut 保住）
async function matTouch(id, at) {
  await matPut({ id: id, lastOpenedAt: at || Date.now() });
}

// 太大：只存元数据，绝不把整份文件读进内存再判断
async function matStoreTooBig(f, kind) {
  const id = docKey(f);
  RDR.key = id;
  await matPut({
    id, name: f.name || '未命名材料', kind: kind || 'pdf',
    bytes: f.size || 0, tooBig: true,
  });
  await matTrim();
  return id;
}

// 网页档案（Aegis Browser 已有显式「存到书架」菜单）不弹加入书架提示
function matIsWebMaterial(r) {
  if (!r) return false;
  if (r.kind === 'web') return true;
  const o = r.origin || {};
  return !!(o.docId || o.kind === 'doc' || o.kind === 'web');
}

// 打开一份文字材料后调用：把章节正文存下来（文本类照旧走 chapters，不存原始文件）
async function persistMaterial(kind) {
  try {
    if (!RDR.book || !RDR.book.chapters || !RDR.book.chapters.length) return;
    // AZW3/MOBI：章节 HTML 里的图片是 blob URL，存章节 JSON 重开就是死链。
    // 与 PDF 同款——存原字节 blob，重开时重建 File 再解析（任务书 §2.3）。
    if ((kind || RDR.kind) === 'kindle') {
      if (!RDR.azw3Bytes) return;
      const id = RDR.key || (RDR.book.name + '|' + RDR.azw3Bytes.byteLength);
      RDR.key = id;
      await matPut({
        id, name: RDR.book.name || '未命名材料', kind: 'kindle',
        bytes: RDR.azw3Bytes.byteLength, blob: RDR.azw3Bytes.slice(),
      });
      await matTrim();
      return;
    }
    // 章节上的额外字段（NG 书的 idx）也要保住，否则「继续抓」不知道抓到第几章了
    const payload = RDR.book.chapters.map((c) => ({ ...c, title: c.title || '', text: c.text || '', html: c.html || '' }));
    const json = JSON.stringify(payload);
    const id = RDR.key || (RDR.book.name + '|' + json.length);
    RDR.key = id;
    const base = {
      id,
      name: RDR.book.name || '未命名材料',
      kind: kind || RDR.kind || 'text',
      // origin 里存着书源 JSON / 目录地址：丢了就再也抓不了后面几章（以前每次重开都会丢）
      origin: RDR.book.origin || null,
    };
    if (json.length > MAT_MAX_BYTES) {
      // 超限不再静默丢：只存一条 tooBig 元数据，列表里看得到名字，点开提示重新选文件
      await matPut({ ...base, bytes: json.length, tooBig: true });
    } else {
      await matPut({ ...base, bytes: json.length, chapters: payload });
    }
    await matTrim();
    // A 批：顺手建一份「文本档案」（段落 / 每段来源 / 页码映射 / 指纹 / 覆盖率），
    // 听书和 AI 后面都吃它。建不出来不影响阅读，也不弹提示。
    try {
      if (window.ZConv) await ZConv.archiveBook(RDR.book, { kind: kind || RDR.kind, name: RDR.book.name, key: id });
    } catch (e) { /* 档案失败不阻塞阅读 */ }
  } catch (e) { /* 隐私模式/配额不足：静默，不影响阅读 */ }
}

// NG 当前章 → 学习机材料（打通 MCP 听的文字与学习机阅读/测验/问 AI）
// 依赖原生桥 ng.chapter；取不到就明说，不伪造内容。
// 2026-11-15：不再「一章一份材料」——同一本书归到同一个材料（ngbook:<书名>），
// 否则书架每导一章就多一张卡，点开还不是同一本。
async function importNgChapter(chapterIndex) {
  if (!nativePort()) return toast('要在 App 里用（浏览器取不到 NG）');
  const r = await coreCall('ng.chapter', { chapter: Number(chapterIndex) || 0 }, 20000);
  if (!r || !r.ok || !r.text || !String(r.text).trim()) {
    return toast((r && r.error) || '取不到 NG 的章节（先在 NG 里打开一本书）');
  }
  const book = r.book || 'NG 书';
  const idx = Number(r.chapter) || 0;
  const saved = await saveNgChapter(book, idx, r.title, r.text, r.workKey);
  toast('已导入：《' + book + '》第 ' + (idx + 1) + ' 章（书架里可直接打开）');
  return { id: saved.id, name: book };
}
// 从库里重新打开一份材料。chIndex 给了就跳到那一章（NG 书点开时用），
// 不给才按上次的阅读位置恢复。
async function openStoredMaterial(id, chIndex) {
  try {
    const all = await matAll();
    const rec = all.find((r) => r.id === id);
    if (!rec) { toast('这份材料已经不在了'); return; }
    await matTouch(id);
    if (rec.tooBig) {
      // 超限记录只有元数据：明确提示重新选文件，不崩也不假装能读
      view.innerHTML = '<div class="empty">太大 · 未保存内容<br><span class="sub">《'
        + esc(rec.name || '这份材料') + '》当时超过 30MB，没存正文。请重新选择文件。</span>'
        + '<div class="row" style="margin-top:14px"><button class="btn primary" id="tooBigPick">重新选择文件</button></div></div>';
      const pick = document.getElementById('tooBigPick');
      if (pick) pick.onclick = () => {
        state.tab = 'reader'; render();
        openFilePicker();
      };
      return;
    }
    if (rec.kind === 'comic') { openComicMaterial(rec); return; }
    // AZW3/MOBI：从材料库取回原字节重建 File，直接走 Kindle 解析（不重新选文件）
    if (rec.blob && rec.kind === 'kindle') {
      const f = new File([rec.blob], rec.name || '材料', { type: 'application/vnd.amazon.ebook' });
      return openKindleBook(f);
    }
    // PDF / 图片：用存下来的原始 bytes 走同一套渲染，不用重新选文件
    if (rec.blob && (rec.kind === 'pdf' || rec.kind === 'image')) {
      const f = new File([rec.blob], rec.name || '材料', { type: rec.kind === 'pdf' ? 'application/pdf' : 'image/*' });
      if (rec.kind === 'image') return openImageFile(f);
      return openPdfFile(f);
    }
    resetBook();
    RDR.kind = rec.kind === 'epub' ? 'epub' : (rec.kind === 'md' ? 'md' : 'text');
    // P4（2026-12-03）：旧记录可能没有 chapters，直接塞进去会让 applyReadPos 等处 TypeError
    RDR.book = { id: rec.id, name: rec.name, chapters: rec.chapters || [], origin: rec.origin || null };
    RDR.ch = 0;
    RDR.key = rec.id;
    RDR.pageIdx = 0;
    let ratio = 0;
    if (chIndex != null && Number.isFinite(Number(chIndex)) && chIndex >= 0) {
      // 明确要读这一章：别让「上次读到第几章」把位置抢走
      RDR.ch = Math.min(Number(chIndex) || 0, Math.max(0, (rec.chapters || []).length - 1));
      RDR.pendingRatio = 0;
    } else {
      ratio = applyReadPos();
    }
    renderReader();
    if (ratio) requestAnimationFrame(() => scrollToRatio(ratio));
  } catch (e) {
    toast('打开失败：' + e.message);
  }
}

// ── 朗读（Web Speech API，不花流量、不依赖任何服务）──────────
function pickVoice(lang) {
  const vs = window.speechSynthesis?.getVoices?.() || [];
  if (!vs.length) return null;
  // 2026-11-27：去掉只读不写的 settings.ttsVoice（全仓没有写入方），直接按语言挑
  const base = lang.slice(0, 2).toLowerCase();
  return vs.find((v) => v.lang?.toLowerCase().startsWith(base)) || null;
}

function speak(text, lang = 'en-US') {
  if (!text) return;
  if (nativePort()) {
    // App 里没有 Web Speech API，交给原生 TTS
    nativeCall('speak', { text: String(text), lang })   // 语速由 App 的朗读设置决定
      .catch((e) => toast('朗读失败：' + e.message));
    return;
  }
  if (!('speechSynthesis' in window)) { toast('这台设备不支持朗读'); return; }
  const synth = window.speechSynthesis;
  synth.cancel();
  const say = () => {
    const u = new SpeechSynthesisUtterance(String(text));
    u.lang = lang;
    u.rate = Number(settings.ttsRate) || 0.9;
    const v = pickVoice(lang);
    if (v) u.voice = v;
    u.onerror = (ev) => {
      const why = (ev && ev.error) || '';
      if (why === 'canceled' || why === 'interrupted') return;   // 自己 cancel() 触发的，不算失败
      toast('朗读失败（' + (why || '未知') + '）：' + u.text.slice(0, 12) + '…');
    };
    synth.speak(u);
  };
  // 部分 Android WebView 里 cancel() 后立刻 speak() 会被丢掉，隔一拍再播
  setTimeout(say, 60);
}

// 把一句话拆成可点的词：#每个词单独成 span，点哪个读哪个
function speakable(text) {
  return esc(text).replace(/([A-Za-z][A-Za-z'’\-]*)/g,
    '<span class="tapw" data-w="$1">$1</span>');
}

if ('speechSynthesis' in window) {
  window.speechSynthesis.onvoiceschanged = () => { /* 触发一次加载 */ };
}

// ── 已知词表（抓生词时用来跳过）──────────────────────
function normWord(w) {
  return String(w || '').toLowerCase().trim().replace(/[’']/g, "'").replace(/\s+/g, ' ');
}
function isKnown(w) { return !!known[normWord(w)]; }

// 选区所在句按词暂存（2026-11-24）：APK 里选词走的是壳的「存卡」，例句没经网页这条线。
// selectionchange 时把「词 → 那一句」记在这里（留最近 40 条），拉原生待确认箱时按词回填，
// 这样飞行模式存的卡在待确认里也带真实语境例句。纯内存、不落盘，重启就没，正好避免串味。
const selectionExamples = new Map();
function rememberSelectionExample(word, sentence) {
  const key = normWord(word);
  if (!key || !sentence) return;
  selectionExamples.set(key, { sentence, at: Date.now() });
  if (selectionExamples.size > 40) {
    const oldest = selectionExamples.keys().next().value;
    if (oldest !== undefined) selectionExamples.delete(oldest);
  }
}
function recallSelectionExample(word) {
  const hit = selectionExamples.get(normWord(word));
  // 只认 30 分钟内的：旧的选区句跟这次存的词对不上，宁可没有
  if (!hit || Date.now() - hit.at > 30 * 60 * 1000) return '';
  return hit.sentence || '';
}

// 「已掌握」的唯一判定口径：卡片的正面词是否在 known 里。
// 复习队列、统计、抓词入库都必须走这一个函数，别各写一套把口径写散。
function isKnownCard(card) { return !!(card && card.front && isKnown(card.front)); }

function markKnown(w, why) {
  const k = normWord(w);
  if (!k) return;
  const at = Date.now();
  known[k] = { at, why: why || 'manual' };
  saveJSON(LS.known, known);
  // §2.1：更晚的重新标记把墓碑冲掉 —— 否则合并时墓碑 >= known.ts 会立刻把它删回去。
  // ts 相等不冲（单调：删除优先），必须严格 >。
  if (Number(knownDeleted[k]) && at > Number(knownDeleted[k])) {
    delete knownDeleted[k];
    saveJSON(LS.knownDeleted, knownDeleted);
  }
  scheduleSync();                       // 生词也要跨设备（2026-12-01）
}

// 手动结论（用户自己点的）不许被复习结果覆盖
function knownIsManual(w) {
  const v = known[normWord(w)];
  return !!(v && typeof v === 'object' && v.why === 'manual');
}
function unmarkKnown(w) {
  const k = normWord(w);
  if (k) {
    // §2.1：先记墓碑再删 known。旧代码只删本机，另一台旧 known 合并时把它复活。
    // 无论本机有没有这条 known 都记墓碑（对端可能推过来了），并且一定要排同步。
    const ts = Date.now();
    if (!knownDeleted[k] || ts > Number(knownDeleted[k])) knownDeleted[k] = ts;
    saveJSON(LS.knownDeleted, knownDeleted);
    if (known[k]) { delete known[k]; saveJSON(LS.known, known); }
    scheduleSync();
  }
  // 原生 learner 表里的 known:<word> 也要一起清，否则生词雷达永远不再推这个词。
  // 浏览器里 nativePort() 为空 → coreCall 直接 no-op（见 coreCall）。
  if (k) coreCall('learner.unmarkKnown', { word: w }, 3000).catch(() => {});
}
// 判定：间隔 ≥21 天、复习 ≥3 次、最近 3 次都是「记得/简单」→ 视为已掌握
function maybePromote(id, word, e) {
  const last3 = reviewLog.filter((x) => x.id === id).slice(-3);
  const solid = e.interval >= 21 && e.reps >= 3 && last3.length >= 3
    && last3.every((x) => x.r === 'good' || x.r === 'easy');
  if (solid && !known[normWord(word)]) markKnown(word, 'review');
}

// ── 调度（SM-2 简化版）────────────────────────────────
const DAY = 86400000;
function entry(id) {
  return progress[id] || { due: 0, interval: 0, ease: 2.5, reps: 0, lapses: 0, last: 0 };
}
function schedule(id, rating, word) {
  const e = { ...entry(id) };
  const now = Date.now();
  e.last = now;
  e.reps += 1;
  const fr = fsrsReview(id, e, rating, now);
  if (fr) {
    // P1：ts-fsrs 5.1.0（FSRS-6）算 due，同时落 srs + revlog；legacy 字段继续给旧视图用
    const days = Math.max(0, Math.round(Number(fr.card.scheduled_days) || 0));
    e.due = new Date(fr.card.due).getTime();
    e.interval = days || (Number(e.interval) || 0);
    e.reps = Number(fr.card.reps) || e.reps;
    e.lapses = Number(fr.card.lapses) || 0;
    e.fsrs = {
      stability: fr.card.stability, difficulty: fr.card.difficulty,
      elapsed_days: fr.card.elapsed_days, scheduled_days: fr.card.scheduled_days,
      learning_steps: fr.card.learning_steps, state: fr.card.state,
      version: 'FSRS-6', approx: !!fr.approx, recovered: !!fr.recovered,
    };
  } else {
    // 库没加载/算法出错时退回原 SM-2，不让复习卡死
    if (rating === 'again') {
      e.lapses += 1; e.interval = 0; e.ease = Math.max(1.3, e.ease - 0.2);
      e.due = now + 10 * 60000;
    } else if (rating === 'hard') {
      e.interval = e.interval < 1 ? 1 : Math.max(1, Math.round(e.interval * 1.2));
      e.ease = Math.max(1.3, e.ease - 0.05);
      e.due = now + e.interval * DAY;
    } else if (rating === 'good') {
      e.interval = e.interval < 1 ? 1 : Math.round(e.interval * e.ease);
      e.due = now + e.interval * DAY;
    } else {
      e.interval = e.interval < 1 ? 2 : Math.round(e.interval * e.ease * 1.3);
      e.ease = Math.min(3.2, e.ease + 0.15);
      e.due = now + e.interval * DAY;
    }
  }
  progress[id] = e;
  saveJSON(LS.progress, progress);

  // 只追加的复习流水：换调度算法或换 App 都不丢历史；P1b 去掉 5000 截断
  reviewLog.push({ id, r: rating, ts: now, algo: fr ? fr.algo : 'sm2', lib: fr ? fr.lib : 'legacy' });
  saveReviewLog();
  persistLearnerReview(id, e, rating, now, fr);

  scheduleSync();

  // 复习结果联动已知词表：答错就退回「不认识」，答得稳就升级
  if (word) {
    if (rating === 'again' && !knownIsManual(word)) unmarkKnown(word);
    else maybePromote(id, word, e);
  }

  // 镜像到原生学习内核（App 里才有；浏览器里是 no-op）。S1 先双写，不抢本地主库。
  coreCall('review.rate', { cardId: id, rating, source: 'pwa' });
}

// ── 数据 ──────────────────────────────────────────────
async function loadPack() {
  // 2026-10-31 真机上出现「内容包加载失败 / Failed to fetch」：以前是带 ?v=时间戳 的强刷请求，
  // 5G 抖一下、或者 GitHub Pages 慢一点，整个 App 就只剩一个错误页，还得手动刷新。
  // 现在：新鲜请求重试 → 浏览器缓存 → 本地缓存，三档回落，任意一档成功都能用。
  const cached = loadJSON('zenus.pack.cache', null);
  const fetchJson = async (url, timeoutMs) => {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, ctl ? { signal: ctl.signal } : undefined);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fresh = await fetchJson('pack.json?v=' + Date.now(), 8000);
      applyPack(fresh, true);
      return;
    } catch (e) { /* 下一档 */ }
  }
  // 第二档：不带版本参数 → 吃浏览器/SW 缓存
  try {
    const cachedHttp = await fetchJson('pack.json', 8000);
    applyPack(cachedHttp, false);
    return;
  } catch (e) { /* 下一档 */ }
  // 第三档：上次成功时的本地快照
  if (cached && Array.isArray(cached.courses) && cached.courses.length) {
    state.pack = cached;
    const saved = loadJSON('zenus.course.v1', null);
    state.courseId = state.pack.courses.some((c) => c.id === saved) ? saved : state.pack.courses[0]?.id;
    state.packFromCache = true;
    return;
  }
  throw new Error('内容包拉不到（网络断了？）');
}

function applyPack(pack, persist) {
  if (!pack || !Array.isArray(pack.courses)) throw new Error('内容包格式不对');
  state.pack = pack;
  if (persist) {
    try { saveJSON('zenus.pack.cache', pack); } catch { /* 配额不足就放弃缓存 */ }
  }
  const saved = loadJSON('zenus.course.v1', null);
  state.courseId = state.pack.courses.some((c) => c.id === saved)
    ? saved
    : state.pack.courses[0]?.id;
}

/** 内容包没拉到时顶一条横幅：能重试，但别挡着用本地材料/书源。 */
function showPackBanner(msg) {
  if (document.getElementById('packBar')) return;
  const bar = document.createElement('div');
  bar.id = 'packBar';
  bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:999;background:#7a1f1f;color:#fff;'
    + 'font:12px/1.6 sans-serif;padding:8px 10px;display:flex;gap:8px;align-items:center';
  bar.innerHTML = '<span style="flex:1">内容包没加载：' + esc(msg) + '（本地材料和书源照常用）</span>'
    + '<button id="packRetry" style="background:#fff;color:#7a1f1f;border:0;border-radius:6px;padding:6px 10px">重试</button>';
  document.body.appendChild(bar);
  const b = bar.querySelector('#packRetry');
  b.onclick = async () => {
    b.disabled = true;
    b.textContent = '重试中…';
    try {
      await loadPack();
      state.packError = null;
      bar.remove();
      renderHeader();
      render();
      toast('内容包已恢复');
    } catch (e) {
      b.disabled = false;
      b.textContent = '重试';
    }
  };
}

const MINE_ID = 'mine';
function course() {
  if (state.courseId === MINE_ID) {
    return { id: MINE_ID, title: '我的生词（阅读时存的）', kind: 'vocab', lang: 'en-US', cards: userCards };
  }
  return state.pack?.courses.find((c) => c.id === state.courseId) || null;
}
/**
 * §1（2026-12-02）：一张卡是不是被墓碑（软删）压住了。
 * allCards() 用它过滤渲染，设置页计数与顶部课程下拉也必须同口径 ——
 * 真机 2026-12-02 就是这里不一致：列表里 29 张，设置页「本机卡 33」（另有 4 个墓碑）。
 */
function cardTombstoned(id) {
  const L = state.learner;
  return !!(L && L.ready && L.deleted && L.deleted.has(id));
}

/** 我自己的卡里，没被墓碑压住的那些（计数/下拉用；渲染仍走 allCards()）。 */
function liveUserCards() {
  return userCards.filter((c) => c && !cardTombstoned(c.id));
}

function allCards() {
  let arr = course()?.cards || [];
  const L = state.learner;
  if (!L || !L.ready) return arr;
  arr = arr.filter((c) => !L.deleted.has(c.id));
  return arr.map((c) => (L.overrides[c.id] ? { ...c, ...L.overrides[c.id] } : c));
}

function dueQueue() {
  const now = Date.now();
  // 已掌握的词不进复习队列：否则「标记已掌握」就只是多了个标记，卡片照样天天刷
  const cards = allCards().filter((c) => !isKnownCard(c));
  const due = cards.filter((c) => entry(c.id).reps > 0 && entry(c.id).due <= now);
  const fresh = cards.filter((c) => entry(c.id).reps === 0).slice(0, settings.dailyNew);
  return [...due, ...fresh];
}

// ── 渲染 ──────────────────────────────────────────────
function renderHeader() {
  const sel = $('#courseSel');
  const list = [...(state.pack?.courses || [])];
  // §1：下拉里的 N 用「过滤墓碑后」的条数，跟设置页同一口径
  const mine = liveUserCards();
  if (mine.length) list.unshift({ id: MINE_ID, title: `我的生词（${mine.length}）` });
  // P5：卡被删光后「我的生词」选项消失，courseId 还指着它 → 下拉看着是别的书、正文却空
  if (!mine.length && state.courseId === MINE_ID) {
    state.courseId = list.length ? list[0].id : '';
    saveJSON('zenus.course.v1', state.courseId);
  }
  sel.innerHTML = list
    .map((c) => `<option value="${c.id}"${c.id === state.courseId ? ' selected' : ''}>${c.title}</option>`)
    .join('');
  sel.onchange = () => {
    state.courseId = sel.value;
    saveJSON('zenus.course.v1', state.courseId);
    state.queue = [];
    render();
  };
}

// 沉浸阅读：真的打开了一本书/PDF/图片时才藏底部导航；阅读器的"选一本书"首页不藏（还要靠它跳走）
function syncReadingChrome() {
  const reading = state.tab === 'reader'
    && !!(RDR.book || RDR.pdf || RDR.kind === 'image'
      || (RDR.textMode && RDR.textLines && RDR.textLines.length));
  document.body.classList.toggle('reading', reading);
}

// 页面级的报错也要能被看见：手机 WebView 没有控制台，render 一抛错就只剩「点了没反应」，
// 而且旧的 innerHTML 还留在屏幕上（2026-11-02 学习机「各页打不开、两个圈一直转」就是这么被误判成 WebView 坏的）。
function reportError(where, err) {
  const msg = (err && (err.message || String(err))) || '未知错误';
  if (typeof window.__zenusReport === 'function') {
    window.__zenusReport('页面', where + '：' + msg, '', err && err.stack);
  } else if (typeof console !== 'undefined') {
    console.error('[' + where + ']', err);
  }
}

// ── 关阅读器：统一出口 + Legado 式「加入书架？」提示 ────────
// 一次会话同一份材料只提示一次（内存 Set，不落盘）；网页档案（Aegis Browser）
// 已有显式「存到书架」菜单，不弹；已在书架的不弹。
const shelfPrompted = new Set();
let shelfPromptTimer = null;

function dismissShelfPrompt() {
  clearTimeout(shelfPromptTimer);
  shelfPromptTimer = null;
  const bar = document.getElementById('shelfPrompt');
  if (bar) bar.remove();
}

async function maybePromptShelf(key) {
  if (shelfPrompted.has(key)) return;
  let rec = null;
  try {
    const all = await matAll();
    rec = all.find((r) => r.id === key);
  } catch (e) { return; }
  if (!rec || rec.shelf === true || matIsWebMaterial(rec)) return;
  shelfPrompted.add(key);
  dismissShelfPrompt();
  const bar = document.createElement('div');
  bar.id = 'shelfPrompt';
  bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(74px + env(safe-area-inset-bottom,0px));'
    + 'z-index:98;background:#20242d;border:1px solid var(--line);border-radius:12px;padding:10px 12px;'
    + 'display:flex;align-items:center;gap:8px;font-size:13px;box-shadow:0 6px 24px rgba(0,0,0,.4)';
  const txt = document.createElement('span');
  txt.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  txt.textContent = '把《' + (rec.name || '这份材料') + '》加入书架？';
  const yes = document.createElement('button');
  yes.id = 'shelfPromptAdd'; yes.className = 'btn'; yes.style.cssText = 'width:auto;padding:7px 12px'; yes.textContent = '加入';
  const no = document.createElement('button');
  no.id = 'shelfPromptNo'; no.className = 'btn ghost'; no.style.cssText = 'width:auto;padding:7px 12px'; no.textContent = '不用';
  yes.onclick = async () => {
    dismissShelfPrompt();
    const r = await matAddToShelf(key);
    toast(r.msg);
    fillRecentMaterials();
    if (state.tab === 'shelf') renderShelfTab();
  };
  no.onclick = () => dismissShelfPrompt();
  bar.append(txt, yes, no);
  document.body.appendChild(bar);
  shelfPromptTimer = setTimeout(dismissShelfPrompt, 8000);
}

// keepView=true 用于切 tab：只收尾+提示，不重绘阅读器（render() 接着画新页）
function leaveReader(opts) {
  const o = opts || {};
  const key = RDR.key;
  const kind = RDR.kind;
  if (kind === 'comic') saveComicPos(); else saveReadPos();
  resetBook();
  if (!o.keepView) renderReader();
  if (key) maybePromptShelf(key);
}

let prevTab = null;
function render() {
  if (prevTab === 'reader' && state.tab !== 'reader') leaveReader({ keepView: true });
  prevTab = state.tab;
  if (!state.pack) {
    view.innerHTML = '<div class="empty">内容包还没加载好<br><span class="sub">等一下再点，或去「设置 → 检查更新」</span></div>';
    return;
  }
  document.querySelectorAll('.tabbar button').forEach((b) => {
    b.classList.toggle('on', b.dataset.tab === state.tab);
  });
  document.body.classList.toggle('reader-mode', state.tab === 'reader');
  if (state.tab !== 'reader') window.__zenusMenuMode = '';
  syncReadingChrome();
  try {
    if (state.tab === 'today') return renderToday();
    if (state.tab === 'review') return renderReview();
    if (state.tab === 'shelf') return renderShelfTab();
    if (state.tab === 'browse') return renderBrowse();
    if (state.tab === 'reader') return renderReader();
    if (state.tab === 'quiz') return renderQuizTab();
    if (state.tab === 'chat') return renderChat();
    if (state.tab === 'settings') return renderSettings();
  } catch (err) {
    reportError('render/' + state.tab, err);
    view.innerHTML = '<div class="empty">这个页面出错了<br><span class="sub">' + esc(err.message || err) + '</span>'
      + '<div class="row" style="margin-top:12px"><button class="btn" id="rerender">重试</button></div></div>';
    const rb = document.getElementById('rerender');
    if (rb) rb.onclick = () => render();
  }
}

function statsBar() {
  const all = allCards();
  const now = Date.now();
  // 与 dueQueue 同一口径：已掌握的不算「待复习」也不算「未学」，单独列出来
  const knownCount = all.filter(isKnownCard).length;
  const cards = all.filter((c) => !isKnownCard(c));
  const n = cards.filter((c) => entry(c.id).reps > 0 && entry(c.id).due <= now).length;
  const fresh = cards.filter((c) => entry(c.id).reps === 0).length;
  return `<div class="meta"><span>待复习 ${n} · 未学 ${fresh}</span><span>共 ${all.length} 张 · 已掌握 ${knownCount}</span></div>`;
}

function courseLang() {
  const c = course();
  if (c?.lang) return c.lang;
  return (c?.id || '').startsWith('jp') ? 'ja-JP' : 'en-US';
}

// 原生阅读器「存卡」进来的待确认箱：确认才入复习，跳过即丢
function inboxBar() {
  const n = (state.inbox || []).length;
  if (!n) return '';
  return `<div class="row" style="margin-bottom:8px">
    <button class="btn" id="inboxBtn">待确认 ${n} 张（阅读器/AI 存的）</button>
  </div>`;
}

function bindInboxBtn() {
  const b = document.getElementById('inboxBtn');
  if (b) b.onclick = showInboxSheet;
}

function showInboxSheet() {
  const items = state.inbox || [];
  let o = document.getElementById('inboxOverlay');
  if (!o) {
    o = document.createElement('div');
    o.id = 'inboxOverlay';
    o.className = 'kpsheet';
    document.body.appendChild(o);
  }
  const body = items.length ? items.map((it, i) => `<div class="card" style="margin:8px 0" data-row="${i}">
      <div class="front" style="font-size:17px">${esc(it.front || '')}</div>
      ${(!it.back && !it.hint) ? '<div class="sub" data-missing="1" style="font-size:12px">词典未收录 · 加入后自动补释义</div>' : ''}
      ${it.hint ? `<div class="sub">${esc(it.hint)}</div>` : ''}
      ${it.back ? `<div class="back">${esc(it.back)}</div>` : ''}
      ${it.example ? `<div class="eg">${esc(it.example)}</div>` : ''}
      ${it.exampleCN ? `<div class="egcn">${esc(it.exampleCN)}</div>` : ''}
      <div class="row" style="margin-top:8px">
        <button class="btn primary" data-add="${i}">加入生词</button>
        <button class="btn ghost" data-skip="${i}">跳过</button>
      </div>
    </div>`).join('') : '<div class="empty">没有待确认</div>';
  o.innerHTML = `<div class="kpPanel"><div class="kpHead"><span>待确认（${items.length}）</span>
    <button id="inboxClose">关闭</button></div><div class="kpBody">
    <div class="sub" style="margin-bottom:6px">确认后进「我的生词」；在顶部课程下拉里选它就能复习</div>
    ${body}</div></div>`;
  const close = () => {
    o.remove();
    state.inbox = state.inbox.filter((x) => !x._resolved);
    saveInbox();
    renderReview();
  };
  o.querySelector('#inboxClose').onclick = close;
  o.onclick = (e) => { if (e.target === o) close(); };
  o.querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = async () => {
      const i = Number(b.dataset.add);
      const it = items[i];
      if (!it) return;
      if (isKnown(it.front)) { toast('「' + it.front + '」已标记为已掌握'); b.disabled = true; return; }
      const r = upsertCard({
        front: it.front,
        back: it.back,
        hint: it.hint,
        example: it.example,
        exampleCN: it.exampleCN,
        topic: it.topic || '阅读生词',
        source: { kind: it.sourceKind || 'native', title: it.sourceTitle || '', url: it.sourceUrl || '' },
        bookId: it.bookId,
        bookTitle: it.bookTitle,
        chapter: it.chapter,
      });
      if (r.card) {
        await coreCall('cards.upsert', { cards: [toCoreCard(r.card)] });
        b.textContent = r.reason === 'merged' ? '已存在' : '已加入';
        b.disabled = true;
        // 立即刷新顶部课程下拉，让「我的生词（N）」当场出现（以前要重启才见）
        renderHeader();
        // 2026-11-24：词典没收录的词背面是空的。补释义异步跑，不 await、不挡按钮，
        // 也不因为 API 没配而把「已加入」改成红字——补不上是正常情况。
        if (!r.card.back) fillCardMeaning(r.card);
      } else {
        b.textContent = '已存在';
        b.disabled = true;
      }
      // 不要按索引 splice：后面的按钮还拿着旧索引，会跳项。标记后按对象过滤。
      it._resolved = true;
      inboxDoneMark(it);                       // 记住这张卡已处理，原生那边还留着也不会再回来
      // 处理即删（2026-11-24）：Core 那一行也删掉，「待同步」才会等于「待确认」。
      // best-effort，老 APK 不认 inbox.remove 时 coreCall 吞掉，不影响入卡。
      if (it.id) coreCall('inbox.remove', { ids: [it.id] }, 8000).catch(() => {});
      state.inbox = state.inbox.filter((x) => !x._resolved);
      saveInbox();
      const left = state.inbox.length;
      const head = o.querySelector('.kpHead span');
      if (head) head.textContent = '待确认（' + left + '）';
      if (!left) setTimeout(() => { o.remove(); renderReview(); }, 350);
    };
  });
  o.querySelectorAll('[data-skip]').forEach((b) => {
    b.onclick = () => {
      const i = Number(b.dataset.skip);
      const it = items[i];
      const row = o.querySelector('[data-row="' + i + '"]');
      if (!it) return;
      const head = o.querySelector('.kpHead span');

      // 再点一次「已掌握」= 撤销跳过（2026-11-23）：回到未处理。
      if (b.dataset.done === '1') {
        // a. 本地 known：只撤 skip 写的那条；用户手动标的 / 复习晋级的不能误删。
        const kv = known[normWord(it.front || '')];
        if (kv && typeof kv === 'object' && kv.why === 'skip') unmarkKnown(it.front);
        // b. 墓碑：id: 和 w: 两个键都要删，少一个再拉取还是会被挡回来。
        inboxDoneUnmark(it);
        // c. 原位插回 state.inbox（i 是打开面板时的原始下标），清 _resolved 让 close() 不再滤掉它。
        // 用「第一个原始下标比 i 大的现存条目」定位，别直接 splice(i)：前面也跳过几条时 i 会错位。
        delete it._resolved;
        const pos = state.inbox.findIndex((x) => items.indexOf(x) > i);
        state.inbox.splice(pos < 0 ? state.inbox.length : pos, 0, it);
        saveInbox();
        if (row) row.style.opacity = '1';
        b.textContent = '跳过';
        delete b.dataset.done;
        if (head) head.textContent = '待确认（' + state.inbox.length + '）';
        return;
      }

      // 首次点 = 跳过。语义是「我认识这个词」，不是「现在不想学」。
      // 本地 known 记一笔（isKnown / isKnownCard / 生词过滤都读它），
      // 同时同步给原生学习内核（learner 的 known:<word>，zenus_vocab_get 带出来）。
      if (row) row.style.opacity = '.35';
      if (it.front) {
        markKnown(it.front, 'skip');
        b.textContent = '已掌握';
        b.dataset.done = '1';                 // 再点一次进入撤销分支
        coreCall('learner.markKnown', { word: it.front, why: 'skip' }, 3000).catch(() => {});
        // 跳过 = 处理完：Core 行也删（best-effort）。本轮还留在 items[] 里，
        // 所以「再点一次已掌握」仍能撤销；关面板后再撤销走已掌握那条路（app.js:1624 的 unmarkKnown）。
        if (it.id) coreCall('inbox.remove', { ids: [it.id] }, 8000).catch(() => {});
      }
      it._resolved = true;
      inboxDoneMark(it);                      // 本地 known + 原生 known + 这里记一笔
      state.inbox = state.inbox.filter((x) => !x._resolved);
      saveInbox();
      const left = state.inbox.length;
      if (head) head.textContent = '待确认（' + left + '）';
      // 不再自动关面板：跳过后要能再点一次「已掌握」撤销，最后一条尤其如此。
      // 用户自己点关闭即可（close 会 renderReview）。
    };
  });
}

function renderReview() {
  if (!state.queue.length) {
    state.queue = dueQueue();
    state.current = null;
    state.revealed = false;
  }
  if (!state.queue.length) {
    view.innerHTML = `${inboxBar()}${statsBar()}
      <div class="empty">今天这一课清空了 👍<br><span class="sub">换一门课，或让 AI 出几道新题</span></div>
      <div class="row" style="margin-top:16px">
        <button class="btn primary" id="aiQuizBtn">做 10 道测验题</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn" id="againAll">再来一遍（全部重排）</button>
      </div>`;
    $('#againAll').onclick = () => {
      for (const c of allCards()) delete progress[c.id];
      saveJSON(LS.progress, progress);
      state.queue = dueQueue(); render();
    };
    $('#aiQuizBtn').onclick = () => { state.tab = 'quiz'; state.quiz = null; render(); };
    bindInboxBtn();
    return;
  }
  if (!state.current) {
    state.current = state.queue[0];
    state.revealed = false;
    state.picked = null;
  }
  const c = state.current;
  const e = entry(c.id);
  const isQuiz = Array.isArray(c.options) && c.options.length;

  const lang = courseLang();
  const speech = !lang.startsWith('zh');
  let body = `<div class="front">${speech ? speakable(c.front) : esc(c.front)}
    ${speech ? `<button class="spk" data-full="${esc(c.front)}" aria-label="朗读">🔊</button>` : ''}</div>`;
  if (c.hint && !state.revealed) body += `<div class="sub">${esc(c.hint)}</div>`;

  if (isQuiz) {
    body += `<div class="opts">${c.options.map((o, i) =>
      `<button data-i="${i}" class="${optClass(c, i)}">${esc(o)}</button>`).join('')}
    </div>`;
  }

  if (state.revealed) {
    const correct = isQuiz ? c.options.indexOf(c.back) === state.picked : null;
    body += `<div class="back">${esc(c.back)}</div>`;
    if (isQuiz) {
      body += `<div class="sub" style="color:${correct ? 'var(--ok)' : 'var(--bad)'}">
        ${correct ? '✓ 答对了' : '✗ 再想想'}</div>`;
    }
    if (c.example) {
      body += `<div class="eg">${speech ? speakable(c.example) : esc(c.example)}
        ${speech ? `<button class="spk" data-full="${esc(c.example)}" aria-label="朗读例句">🔊</button>` : ''}</div>`;
      if (c.exampleCN) body += `<div class="egcn">${esc(c.exampleCN)}</div>`;
    }
    if (c.explain) body += `<div class="explain">${esc(c.explain)}</div>`;
    // 200037：自动生成的卡必须能一键回原文；手存卡没有 materialId 时这行不渲染。
    if (c.source && c.source.kind === 'material' && c.source.materialId != null) {
      body += `<div class="sub" style="margin-top:6px">来源：<button class="btn ghost" id="genSource"
        data-gen-source="1" style="padding:2px 6px;font-size:12px">${esc(c.source.title || '原文')}
        · 第 ${Number(c.source.chapter) + 1} 章</button></div>`;
    }
    body += `<div class="row" style="width:100%;margin-top:4px">
      <button class="btn ghost" id="askAI">问 AI 讲讲这道</button>
    </div>
`;
  }

  const rates = `<div class="rates">
    <button data-r="again">忘了</button>
    <button data-r="hard">模糊</button>
    <button data-r="good">记得</button>
    <button data-r="easy">简单</button>
  </div>
  <div class="row" style="margin-top:8px">
    <button class="btn ghost" id="toggleKnown" style="font-size:13px;padding:9px">
      ${isKnown(c.front) ? '✓ 已在「已掌握」里，点此移除' : '标记为已掌握（以后抓生词会跳过）'}
    </button>
    ${c.auto === true ? '<button class="btn ghost" id="dropUseless" style="font-size:13px;padding:9px">这张没价值</button>' : ''}
  </div>`;

  view.innerHTML = `${inboxBar()}${statsBar()}
    <div class="card" id="cardBox">${body}</div>
    ${state.revealed ? rates : `<div class="row" style="margin-top:12px">
      <button class="btn primary" id="reveal">${isQuiz ? '看答案' : '翻面'}</button></div>`}`;

  const box = $('#cardBox');
  box.onclick = (ev) => {
    if (ev.target.closest('button')) return;
    const w = ev.target.closest('.tapw');
    if (w && state.revealed) {        // 翻面后才点词朗读
      ev.stopPropagation();
      speak(w.dataset.w, lang);
      return;
    }
    if (!state.revealed && !isQuiz) { state.revealed = true; renderReview(); }
  };
  view.querySelectorAll('.spk').forEach((b) => {
    b.onclick = (ev) => { ev.stopPropagation(); speak(b.dataset.full, lang); };
  });
  const rv = $('#reveal');
  if (rv) rv.onclick = () => { state.revealed = true; renderReview(); };
  view.querySelectorAll('.opts button').forEach((b) => {
    b.onclick = () => {
      if (state.revealed) return;
      state.picked = Number(b.dataset.i);
      state.revealed = true;
      renderReview();
    };
  });
  view.querySelectorAll('.rates button').forEach((b) => {
    b.onclick = () => {
      schedule(c.id, b.dataset.r, c.front);
      state.queue.shift();
      state.current = null;
      state.revealed = false;
      state.picked = null;
      renderReview();
    };
  });
  const ask = $('#askAI');
  if (ask) ask.onclick = () => askAbout(c);
  const tk = $('#toggleKnown');
  if (tk) tk.onclick = (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    if (isKnown(c.front)) { unmarkKnown(c.front); toast('已移出「已掌握」'); }
    else { markKnown(c.front, 'manual'); toast('已标记为掌握，下次抓词会跳过'); }
    renderReview();
  };
  const gs = $('#genSource');
  if (gs) gs.onclick = (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    openStoredMaterial(c.source.materialId, c.source.chapter);
  };
  const du = $('#dropUseless');
  if (du) du.onclick = async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    await softDeleteCard(c.id);
    if (c.auto === true) {
      const i = userCards.findIndex((x) => x.id === c.id);
      if (i >= 0) { userCards.splice(i, 1); saveJSON(LS.userCards, userCards); }
      const ck = cardKey(c);
      if (cardIndex[ck] === c.id) { delete cardIndex[ck]; saveJSON(LS.cardIndex, cardIndex); }
    }
    // 同 key 的 pending 候选一并标 dropped，别联网后又冒出来
    try {
      const ds = await idbAll('drafts');
      for (const d of ds) {
        if (d.card && cardKey(d.card) === cardKey(c) && d.status === 'pending') {
          d.status = 'dropped'; await idbPut('drafts', d);
        }
      }
    } catch (e) { /* 墓碑已落，drafts 标不上也不阻塞删卡 */ }
    state.queue.shift();
    state.current = null;
    state.revealed = false;
    state.picked = null;
    renderReview();
  };

  bindInboxBtn();

  // 显示下次复习间隔，给出反馈感
  if (state.revealed) {
    const label = e.reps ? `上次间隔 ${e.interval} 天` : '新卡';
    $('#cardBox').insertAdjacentHTML('beforeend',
      `<div class="sub" style="margin-top:2px">${label}</div>`);
  }
}

function optClass(c, i) {
  if (!state.revealed) return state.picked === i ? 'sel' : '';
  if (c.options[i] === c.back) return 'right';
  if (i === state.picked) return 'wrong';
  return '';
}

function renderBrowse() {
  const now = Date.now();
  const items = allCards().map((c) => {
    const e = entry(c.id);
    const tag = isKnown(c.front) ? '✓ 已掌握'
      : e.reps === 0 ? '未学' : e.due <= now ? '到期' : `${Math.ceil((e.due - now) / DAY)} 天后`;
    const dup = duplicateIdsOf(c.id).length;
    return `<div class="it" data-card="${esc(c.id)}"><span>${esc(c.front)}</span><small>${tag}</small>`
      + `<span class="cardTools"><button class="btn ghost ceEdit" data-card="${esc(c.id)}">编辑</button>`
      + `<button class="btn ghost ceDel" data-card="${esc(c.id)}">删除</button>`
      + (dup ? `<button class="btn ghost ceMerge" data-card="${esc(c.id)}">合并 ${dup}</button>` : '')
      + '</span></div>';
  }).join('');
  view.innerHTML = `<div class="row" style="margin:6px 0 4px">
      <button class="btn primary" id="aiQuizBtn2">做测验</button>
    </div>
    <h2>${esc(course()?.title || '')} · ${allCards().length} 张</h2>
    <div class="list">${items || '<div class="empty">这门课还没有卡片</div>'}</div>`;
  $('#aiQuizBtn2').onclick = () => { state.tab = 'quiz'; state.quiz = null; render(); };
  view.querySelectorAll('.ceEdit').forEach((b) => {
    b.onclick = () => openCardEditor(b.dataset.card);
  });
  view.querySelectorAll('.ceDel').forEach((b) => {
    b.onclick = async () => { await softDeleteCard(b.dataset.card); toast('已删除（刷新也不会复活）'); };
  });
  view.querySelectorAll('.ceMerge').forEach((b) => {
    b.onclick = async () => {
      const drop = duplicateIdsOf(b.dataset.card)[0];
      const r = await mergeDuplicateCards(b.dataset.card, drop);
      toast(r.merged ? '已合并重复卡，复习记录保留' : '没有可合并的卡');
      render();
    };
  });
}

// 卡片详情：编辑 front/back/extra/tags/来源，保存写 updatedAt；删除走软删除墓碑
function findCardById(id) {
  return allCards().find((c) => c.id === id) || userCards.find((c) => c.id === id) || null;
}

function openCardEditor(id) {
  const c = findCardById(id);
  if (!c) return null;
  const old = document.getElementById('cardEditOverlay');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'cardEditOverlay';
  box.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.45);display:flex;'
    + 'align-items:center;justify-content:center;padding:16px';
  box.innerHTML = `<div style="background:var(--bg,#fff);color:var(--text,#222);padding:16px;border-radius:12px;`
    + `width:min(440px,100%);max-height:90vh;overflow:auto">
      <h3>编辑卡片</h3>
      <label class="f">正面</label><input class="t" id="ceFront" value="${esc(c.front || '')}">
      <label class="f">背面</label><input class="t" id="ceBack" value="${esc(c.back || '')}">
      <label class="f">补充</label><input class="t" id="ceExtra" value="${esc(c.extra || '')}">
      <label class="f">标签（逗号分隔）</label><input class="t" id="ceTags" value="${esc((c.tags || []).join(','))}">
      <label class="f">来源</label><input class="t" id="ceSource" value="${esc((c.source && (c.source.title || c.source.kind)) || '')}">
      <div class="row" style="margin-top:12px;flex-wrap:wrap">
        <button class="btn primary" id="ceSave">保存</button>
        <button class="btn ghost" id="ceDel2">删除</button>
        <button class="btn ghost" id="ceClose">取消</button>
      </div></div>`;
  document.body.appendChild(box);
  box.querySelector('#ceClose').onclick = () => box.remove();
  box.querySelector('#ceDel2').onclick = async () => {
    await softDeleteCard(id); box.remove(); render(); toast('已删除');
  };
  box.querySelector('#ceSave').onclick = async () => {
    const fields = {
      front: box.querySelector('#ceFront').value.trim(),
      back: box.querySelector('#ceBack').value.trim(),
      extra: box.querySelector('#ceExtra').value.trim(),
      tags: box.querySelector('#ceTags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      source: { ...(c.source || {}), title: box.querySelector('#ceSource').value.trim() },
      updatedAt: Date.now(),
    };
    if (!fields.front) { toast('正面不能为空'); return; }
    Object.assign(c, fields);
    if (userCards.some((x) => x.id === id)) saveJSON(LS.userCards, userCards);
    await persistCardOverride(c);
    rebuildCardIndex();
    box.remove(); render(); toast('已保存');
  };
  return box;
}

async function saveCardEdit(id, fields) {
  const c = findCardById(id);
  if (!c) return false;
  Object.assign(c, fields || {}, { updatedAt: Date.now() });
  if (userCards.some((x) => x.id === id)) saveJSON(LS.userCards, userCards);
  await persistCardOverride(c);
  rebuildCardIndex();
  if (state.tab === 'browse' || state.tab === 'review') render();
  return true;
}

// ── 书架（B5）：NG 书目 + 网页档案混排 ──────────────────────────
// 两条数据来源：① 原生桥 shelf.list（NG 活着拉最新；NG 不在就回缓存，并带「数据截至」）
//              ② 本机文本档案（conv.js 的 documents：网页 / 文章）
// 只做展示，**不改 NG 的书架**（SPEC §8.3：不合并书架）。
async function pullShelf(force) {
  if (!nativePort() || state.shelfPulling) return false;
  if (!force && state.shelf.at && Date.now() - state.shelf.at < 60000) return false;
  state.shelfPulling = true;
  try {
    const snap = await coreCall('shelf.list', {}, 25000);
    if (!snap || typeof snap !== 'object') return false;
    state.shelf = {
      at: Number(snap.at) || 0,
      source: String(snap.source || ''),
      stale: !!snap.stale,
      error: String(snap.error || ''),
      books: Array.isArray(snap.books) ? snap.books : [],
    };
    return true;
  } finally {
    state.shelfPulling = false;
  }
}

function fmtWhen(ts) {
  if (!ts) return '未知时间';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// 卡片上的 1–5 个关键词：保存时 AI 抽过就用它；没有就退回标题前 8 字（不装成「AI 抽的」）
function shelfKeywords(doc) {
  if (doc && Array.isArray(doc.keywords) && doc.keywords.length) {
    return doc.keywords.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 5);
  }
  const base = String((doc && doc.name) || '').replace(/\.[a-z0-9]+$/i, '');
  const parts = base.split(/[\s·—_\-|,，、]+/).filter(Boolean);
  if (parts.length > 1) return parts.slice(0, 3).map((s) => s.slice(0, 8));
  return [base.slice(0, 8)].filter(Boolean);
}

function shelfDomain(doc) {
  const url = String((doc && (doc.url || doc.sourceUrl)) || '');
  if (!url) return '';
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// 「记下这页」的原生档案（B7）：只列出、不清空；学习机按 url 去重后誊进自己的文本档案。
// 正文归学习机（§2.2），原生那份是「学习机没打开时」的备份。
async function pullNativePages() {
  if (!nativePort() || !window.ZConv) return 0;
  let raw = await coreCall('page.list', {}, 10000);
  let arr = raw;
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { arr = null; } }
  if (!Array.isArray(arr) || !arr.length) return 0;
  let added = 0;
  for (const pg of arr) {
    const url = String((pg && pg.url) || '');
    if (!url) continue;
    if (await ZConv.docByUrl(url)) continue;          // 同一页只誊一次
    const name = String(pg.title || url);
    const text = String(pg.text || '').trim();
    // 只收藏（level 4）的页也留一条：卡片上写「仅收藏」，但正文是空的，不假装能听
    const body = text || name;
    const r = await ZConv.convert({ text: body, name, kind: 'web' });
    await ZConv.setDocMeta(r.doc.docId, {
      url,
      sourceUrl: url,
      keywords: Array.isArray(pg.keywords) ? pg.keywords : [],
      sourceLevel: Number(pg.level) || 4,
      sourceChars: Number(pg.chars) || 0,
      sourceWhy: String(pg.why || ''),
    });
    added++;
  }
  return added;
}

// 长按卡片：重抽关键词（只重算关键词，不动正文）
async function refreshPageKeywords(docId) {
  const doc = await ZConv.docGet(docId);
  if (!doc || !doc.url) return false;
  const raw = await coreCall('page.list', {}, 10000);
  let arr = raw;
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { arr = null; } }
  const hit = Array.isArray(arr) ? arr.find((p) => p && p.url === doc.url) : null;
  if (!hit) return false;
  await ZConv.setDocMeta(docId, { keywords: Array.isArray(hit.keywords) ? hit.keywords : [] });
  return true;
}

// ── 档案三种看法（§3：原文 / 抽字稿 / AI 清洗稿）──────────────
// 听的时候不能切（播放器按段落定位），停下来再切——这是硬约束，界面上写明。

// C8 后半：把「当前要听的那一章」推给 Aegis 的本地副本（localText.put）。
// 清洗稿优先、没有就用抽字稿；每本书只留最近一章，挤旧章由原生侧负责。
async function pushChapterToAegis(docId, chapterIndex) {
  if (!nativePort() || !window.ZConv) return false;
  const doc = await ZConv.docGet(docId);
  const arc = await ZConv.arcCurrent(docId);
  if (!doc || !arc) return false;
  const ai = ZConv.paragraphsOf(arc, 'ai');
  const src = ai.length ? ai : ZConv.paragraphsOf(arc, 'text');
  const text = src.map((p) => p.text).filter(Boolean).join('\n');
  if (!text.trim()) return false;
  const r = await coreCall('localText.put', {
    book: doc.name || '未命名',
    chapter: Number(chapterIndex) || 0,
    title: doc.name || '',
    text,
  }, 20000);
  return !!(r && r.ok);
}

async function openArchiveViewer(docId) {
  if (!window.ZConv) return toast('这个版本还没有档案功能');
  const doc = await ZConv.docGet(docId);
  const arc = await ZConv.arcCurrent(docId);
  if (!doc || !arc) return toast('这份材料还没有档案');
  const join = (arr) => (arr || []).map((p) => p.text).filter(Boolean).join('\n');
  const views = [
    { k: 'source', label: '原文', text: ZConv.sourceText(arc), empty: '没留原文快照（只有抽不到正文的第 4 级才留）' },
    { k: 'text', label: '抽字稿', text: join(arc.paragraphs), empty: '还没抽出正文' },
    { k: 'ai', label: '清洗稿', text: join(arc.clean && arc.clean.paragraphs), empty: '还没清洗过（默认手动触发）' },
  ];
  let cur = views.find((v) => v.text) || views[1];
  let o = document.getElementById('arcOverlay');
  if (!o) {
    o = document.createElement('div');
    o.id = 'arcOverlay';
    o.className = 'kpsheet';
    document.body.appendChild(o);
  }
  const tabs = views.map((v) =>
    '<button class="arcTab' + (v.k === cur.k ? ' on' : '') + '" data-k="' + v.k + '"'
    + (v.text ? '' : ' disabled') + '>' + v.label + '</button>').join('');
  o.innerHTML = '<div class="kpPanel"><div class="kpHead"><span>' + esc(doc.name || '档案')
    + '</span><button id="arcClose">关闭</button></div>'
    + '<div class="filters" id="arcTabs">' + tabs + '</div>'
    + '<div class="hint" id="arcMeta">' + esc(String(arc.levelName || '')) + ' · ' + (arc.coverage?.paras || 0)
    + ' 段 · ' + (arc.coverage?.chars || 0) + ' 字</div>'
    + '<div class="kpBody" id="arcBody" style="white-space:pre-wrap">'
    + (cur.text ? esc(cur.text.slice(0, 20000)) : esc(cur.empty)) + '</div>'
    + (nativePort() ? '<div class="row" style="margin-top:10px"><button class="btn primary" id="arcPush">推到听书（精听）</button></div>' : '')
    + '<div class="hint">听的时候不能切视图（播放器按段落定位）；停下来再切。</div></div>';
  const close = () => o.remove();
  document.getElementById('arcClose').onclick = close;
  o.onclick = (e) => { if (e.target === o) close(); };
  o.querySelectorAll('.arcTab').forEach((b) => {
    b.onclick = () => {
      const v = views.find((x) => x.k === b.dataset.k);
      if (!v) return;
      cur = v;
      o.querySelectorAll('.arcTab').forEach((x) => x.classList.toggle('on', x.dataset.k === v.k));
      document.getElementById('arcBody').textContent = v.text ? v.text.slice(0, 20000) : v.empty;
    };
  });
  const push = document.getElementById('arcPush');
  if (push) {
    push.onclick = async () => {
      const ok = await pushChapterToAegis(docId, 0);
      toast(ok ? '已推到 Aegis · 去 NG 点「听书」就吃这份稿' : '推不过去（没有正文或原生桥不可用）');
    };
  }
}

// 2026-11-15：底部「书架」= **唯一书架**。
// 以前有两个书架（底部这个只列 NG 目录、材料里那个才能读），用户明确要求收敛成一个入口：
// 这里把 ①材料（书源书/文件/漫画/NG 导入）②网页档案 ③NG 书目 放在同一页，点卡片就是读。
async function renderShelfTab() {
  window.__zenusMenuMode = '';
  if (state.shelf.at === 0 && nativePort() && !state.shelfPulling) {
    view.innerHTML = '<div class="empty">正在向 NG 取书架…</div>';
    await pullShelf(true);
  }
  // 「记下这页」的原生档案先誊进来（按 url 去重，重复进来不会多一张卡）
  if (nativePort() && window.ZConv) await pullNativePages();

  let mats = [];
  try { mats = await matAll(); } catch { mats = []; }
  mats = await migrateLegacyNgMaterials(mats);
  mats.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  const docs = (window.ZConv ? await ZConv.docAll() : []).filter((d) => !d.deletedAt);

  const kindName = (k) => k === 'epub' ? 'EPUB' : k === 'kindle' ? 'AZW3' : k === 'docx' ? 'DOCX' : k === 'md' ? 'MD'
    : k === 'web' ? '网页' : k === 'comic' ? '漫画' : '文本';
  // 文档已经落成过材料（doc.key 或材料 origin.docId）就不再重复列一张卡
  const matIds = new Set(mats.map((m) => m.id));
  const linkedDocs = new Set(mats.map((m) => (m.origin && m.origin.docId) || '').filter(Boolean));

  // ① 材料：只列用户明确「加入书架」的（shelf:true）；网页档案 / NG 书目两条来源不变
  const matItems = mats.filter((m) => m.shelf === true).map((r) => ({
    type: r.kind === 'web' ? 'web' : 'book',
    src: 'mat',
    title: String(r.name || '未命名'),
    sub: (r.origin && r.origin.ng ? 'NG · ' : '') + kindName(r.kind) + ' · ' + Math.round((r.bytes || 0) / 1024) + 'KB'
      + (flatWarn(r) ? ' · 旧版抓取（没分段）' : ''),
    at: Number(r.savedAt) || 0,
    order: 0,
    keywords: [],
    domain: '',
    level4: false,
    id: r.id,
    mat: r,
  }));
  // ② 网页档案：点开就读（第一次点把正文落成材料，之后按材料读；档案本身不动）
  const docItems = docs
    .filter((d) => ['html', 'web'].includes(String(d.kind || 'html')))
    .filter((d) => !(d.key && matIds.has(d.key)) && !linkedDocs.has(d.docId))
    .map((d) => ({
      type: 'web',
      src: 'doc',
      title: String(d.name || '未命名网页'),
      sub: '',
      at: Number(d.updatedAt) || 0,
      order: 2,
      keywords: shelfKeywords(d),
      domain: shelfDomain(d),
      level4: Number(d.sourceLevel) === 4,
      docId: d.docId,
    }));
  // ③ NG 书目：已经导入过的（材料 id = ngbook:<书名>）不再重复列一张卡。
  // 只有「NG 正在读的那一本」能当场导入本章，其余等下一批接目录接口。
  const importedNg = new Set(mats.map((m) => String(m.id || '')).filter((id) => id.startsWith('ngbook:')));
  const books = (state.shelf.books || []).filter((b) => {
    const t = String(b.title || (b.workKey || '').split('\n')[0] || '');
    return !importedNg.has('ngbook:' + t);
  }).map((b) => ({
    type: 'book',
    src: 'ng',
    title: String(b.title || (b.workKey || '').split('\n')[0] || '未命名'),
    sub: [b.author, (Number(b.chapterIndex) || 0) > 0 ? '第 ' + (Number(b.chapterIndex) + 1) + ' 章' : '']
      .filter(Boolean).join(' · '),
    at: Number(b.lastReadAt) || 0,
    order: 1,
    keywords: [],
    domain: '',
    book: b,
  }));

  const f = state.shelfFilter;
  let items = matItems.concat(books, docItems);
  if (f === 'book') items = items.filter((x) => x.type === 'book');
  if (f === 'web') items = items.filter((x) => x.type === 'web');
  items = items.slice().sort((a, b) => (b.at || 0) - (a.at || 0) || (a.order - b.order));

  const chips = [['all', '全部'], ['book', '只看书'], ['web', '只看网页']]
    .map(([k, label]) => `<button class="${f === k ? 'on' : ''}" data-filter="${k}">${label}</button>`).join('');

  let banner = '';
  if (!nativePort()) {
    banner = '<div class="banner">现在是在浏览器里：只能看本机档案，NG 上的书要装 App 才取得到。</div>';
  } else if (!state.shelf.at) {
    banner = '<div class="banner">还没拿到 NG 书架' + (state.shelf.error ? '：' + esc(state.shelf.error) : '') + '</div>';
  } else if (state.shelf.stale) {
    banner = '<div class="banner">NG 现在不在，显示的是缓存 —— 数据截至 ' + fmtWhen(state.shelf.at)
      + (state.shelf.error ? '（' + esc(state.shelf.error) + '）' : '') + '</div>';
  } else {
    banner = '<div class="banner">数据截至 ' + fmtWhen(state.shelf.at) + '　共 ' + books.length + ' 本书 · '
      + docItems.length + ' 篇网页</div>';
  }
  const shelfMatCount = mats.filter((m) => m.shelf === true).length;
  const matLine = shelfMatCount
    ? '<div class="hint">书架里的本机材料 ' + shelfMatCount + ' 份：点卡片直接读；读到抓完的那章，在目录里点「继续抓」。</div>'
    : '';

  const cards = items.map((it, i) => {
    const kw = it.keywords.length
      ? '<div class="kw">' + it.keywords.map((k) => '<span>' + esc(k) + '</span>').join('') + '</div>'
      : '';
    let bottom;
    if (it.src === 'mat') {
      bottom = '<div class="dom">' + (it.sub ? esc(it.sub) : '材料')
        + (it.mat && it.mat.origin && it.mat.origin.raw
          ? ' <button class="matBtn" data-refetch="' + esc(it.id) + '">重抓</button>' : '')
        + ' <button class="matBtn" data-del="' + esc(it.id) + '">删除</button></div>';
    } else if (it.src === 'doc') {
      bottom = '<div class="dom">' + (it.domain ? '来源：' + esc(it.domain) : '本机档案')
        + (it.level4 ? ' · 仅收藏，不能听' : '')
        + (it.docId ? ' <button class="arcBtn" data-doc="' + esc(it.docId) + '">档案</button>' : '')
        + '</div>';
    } else {
      bottom = '<div class="dom">' + (it.sub ? esc(it.sub) + ' · ' : '') + 'NG 书架</div>';
    }
    return `<div class="shelfCard" data-i="${i}" data-type="${it.type}" data-src="${it.src}">`
      + '<div class="st">' + esc(it.title) + '</div>' + kw + bottom + '</div>';
  }).join('');

  view.innerHTML = `<div class="filters" id="shelfFilters">${chips}</div>`
    + '<div class="row" style="margin:2px 0 8px;flex-wrap:wrap">'
    + '<button class="btn ghost" id="shSources">书源管理（' + sources.length + '）</button>'
    + (nativePort() ? '<button class="btn ghost" id="shRefresh">刷新 NG 书目</button>' : '')
    + '</div>'
    + banner + matLine
    + (cards ? '<div class="shelfGrid">' + cards + '</div>'
      : '<div class="empty">' + (f === 'book' ? '还没有书' : f === 'web' ? '还没有网页档案'
        : '书架还空着 —— 在材料里读完点「加入书架」') + '</div>')
    + cloudLibHtml();

  const srcBtn = document.getElementById('shSources');
  if (srcBtn) srcBtn.onclick = () => renderSourceManager();
  const refreshBtn = document.getElementById('shRefresh');
  if (refreshBtn) {
    refreshBtn.onclick = async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = '刷新中…';
      await pullShelf(true);
      state.shelfFilter = 'all';
      await renderShelfTab();
    };
  }

  // 云端书库的「下载」按钮（只有 App 里才渲染这个按钮；浏览器里是网盘链接，不用绑）
  view.querySelectorAll('[data-cloud-dl]').forEach((b) => {
    b.onclick = (ev) => {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      cloudDownload(b.dataset.cloudDl, b);
    };
  });
  // 正文的「拉取正文」按钮：GitHub 通道两端都通，App 与浏览器共用同一个处理函数
  view.querySelectorAll('[data-text-pull]').forEach((b) => {
    b.onclick = (ev) => {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      textPull(b.dataset.textPull, b);
    };
  });

  document.querySelectorAll('#shelfFilters button').forEach((b) => {
    b.onclick = () => { state.shelfFilter = b.dataset.filter; render(); };
  });
  view.querySelectorAll('.shelfCard').forEach((el) => {
    const it = items[Number(el.dataset.i)];
    el.onclick = async (ev) => {
      const ds = (ev.target && ev.target.dataset) || {};
      // 「档案」小按钮：看原文 / 抽字稿 / 清洗稿，不要触发「打开」
      if (ev.target && ev.target.classList && ev.target.classList.contains('arcBtn')) {
        ev.stopPropagation();
        if (it && it.docId) await openArchiveViewer(it.docId);
        return;
      }
      if (ds.del) { ev.stopPropagation(); await matDelete(ds.del); renderShelfTab(); return; }
      if (ds.refetch) { ev.stopPropagation(); await refetchMaterial(ds.refetch, ev.target); return; }
      if (!it) return;
      if (it.src === 'mat') {
        // NG 的书走「补目录 / 预取 / 定位当前章」那条；普通材料直接开
        if (it.mat && it.mat.origin && it.mat.origin.ng) { await openNgMaterial(it.mat); return; }
        await openStoredMaterial(it.id);
        return;
      }
      if (it.src === 'doc') { await openDocAsMaterial(it.docId); return; }
      await openNgBook(it.book);
    };
    // 长按网页卡片：重抽关键词（§2.2「长按可重抽」；手改留到有编辑框时再做）
    el.oncontextmenu = async (ev) => {
      ev.preventDefault();
      if (!it || it.src !== 'doc' || !it.docId) return;
      const ok = await refreshPageKeywords(it.docId);
      toast(ok ? '关键词已重抽' : '这条没有对应的原生档案（或原生没开）');
      if (ok) render();
    };
  });
  view.scrollTop = 0;
}

function normTitle(s) { return String(s || '').replace(/\s+/g, '').trim(); }

// 2026-11-15：老版本「导入 NG 当前章」是**一章一份材料**（id `ng:<书>:<章>`，名字带「· 第 N 章」），
// 新版本一本书一份（`ngbook:<书>`）。书架里因此会同时出现「书名」和「书名 · 第 537 章」两本。
// 这里把存量逐章材料并进书里再删掉——只搬正文，不动 NG，也不新建重复卡。
async function migrateLegacyNgMaterials(mats) {
  const legacy = (mats || []).filter((m) => /^ng:/.test(String(m.id || '')));
  if (!legacy.length) return mats;
  for (const old of legacy) {
    const mm = /^(.*) · 第 (\d+) 章$/.exec(String(old.name || ''));
    if (!mm) continue;
    const book = mm[1].trim();
    const idx = Math.max(0, (Number(mm[2]) || 1) - 1);
    const targetId = 'ngbook:' + book;
    const target = (mats || []).find((m) => m.id === targetId);
    const chapters = ((target && target.chapters) || []).slice();
    for (const c of (old.chapters || [])) {
      const ci = (c.idx != null) ? Number(c.idx) : idx;
      if (!chapters.some((x) => Number(x.idx) === ci)) {
        chapters.push({ idx: ci, title: c.title || ('第 ' + (ci + 1) + ' 章'), text: c.text || '' });
      }
    }
    chapters.sort((a, b) => (Number(a.idx) || 0) - (Number(b.idx) || 0));
    const payload = chapters.map((c) => ({ idx: Number(c.idx) || 0, title: c.title || '', text: c.text || '' }));
    await matPut({
      id: targetId,
      name: book,
      kind: 'text',
      savedAt: Date.now(),
      bytes: JSON.stringify(payload).length,
      chapters: payload,
      shelf: true,   // NG 书目是显式的书架来源，并入后仍留在书架
      origin: (target && target.origin) || { ng: true, title: book },
    });
    await matDelete(old.id);
  }
  return matAll();
}

// 网页档案 → 材料 → 阅读器。
// 第一次点会把档案正文落成一份材料（id = doc:<docId>），之后就是普通材料；档案本身不动。
async function openDocAsMaterial(docId) {
  if (!window.ZConv) return toast('这个版本没有档案功能');
  try {
    const doc = await ZConv.docGet(docId);
    if (!doc) return toast('这份档案已经不在了');
    const arc = await ZConv.arcCurrent(docId);
    const ai = arc ? ZConv.paragraphsOf(arc, 'ai') : [];
    const src = ai.length ? ai : (arc ? ZConv.paragraphsOf(arc, 'text') : []);
    const text = src.map((p) => p.text).filter(Boolean).join('\n').trim();
    if (!text) { await openArchiveViewer(docId); return toast('这份档案没有正文，只能看原文快照'); }
    const id = 'doc:' + docId;
    const all = await matAll();
    const old = all.find((m) => m.id === id);
    const name = doc.name || '网页';
    const chapters = [{ title: name, text }];
    if (!old || !old.chapters || !old.chapters[0] || old.chapters[0].text !== text) {
      await matPut({
        id, name, kind: 'text', savedAt: Date.now(),
        bytes: JSON.stringify(chapters).length, chapters,
        shelf: true,   // 网页档案是显式书架来源，转成材料后仍留在书架
        origin: { docId, url: doc.url || doc.sourceUrl || '', kind: 'doc' },
      });
    }
    await openStoredMaterial(id);
  } catch (e) {
    toast('打开失败：' + (e.message || e));
  }
}

// NG 书目 → 学习机阅读（第二批 2026-11-15）：任意一本都能点开。
// 目录走 ng.toc，正文走 ng.text（先查原生缓存，没有再问 NG）；打开后后台预取下一章。
async function openNgBook(book) {
  const b = book || {};
  if (!nativePort()) return toast('要在 App 里才能取 NG 的书');
  const title = String(b.title || '').trim();
  if (!title) return toast('这本书没有书名');
  const workKey = String((b.book && b.book.workKey) || b.workKey || '').trim();
  if (!workKey) return toast('这本书缺 work_key（NG 那边字段没对上），取不了目录');
  const all = await matAll();
  const mat = all.find((m) => m.id === 'ngbook:' + title) || null;
  return openNgBookCore(title, workKey, mat);
}

// 已经落成材料的 NG 书：从书架点材料卡也走这里（补目录 / 预取 / 定位当前章）。
async function openNgMaterial(mat) {
  const o = (mat && mat.origin) || {};
  if (!o.workKey) return openStoredMaterial(mat.id);
  return openNgBookCore(mat.name || o.title || 'NG 书', o.workKey, mat);
}

async function openNgBookCore(title, workKey, mat) {
  const id = 'ngbook:' + title;
  const chapters = ((mat && mat.chapters) || []).slice();
  // 是不是 NG 正在读的那本：是就从 NG 当前章打开，不是就从上次读到的那章 / 第 0 章
  const cur = await coreCall('shelf.current', {}, 15000);
  const isCurrent = !!(cur && cur.ok && normTitle(cur.title) === normTitle(title));
  let startIdx;
  if (isCurrent) {
    startIdx = Math.max(0, Number(cur.chapterIndex) || 0);
  } else if (chapters.length) {
    const rp = readPositions[id];
    const lastPos = Math.max(0, Math.min(Number((rp && rp.ch) || 0), chapters.length - 1));
    startIdx = Number(chapters[lastPos].idx) || 0;
  } else {
    startIdx = 0;
  }
  // 目录：材料里存过就用，没有再问 NG（上限 300 章）
  let toc = (mat && mat.origin && Array.isArray(mat.origin.toc) && mat.origin.toc.length)
    ? mat.origin.toc : null;
  if (!toc) {
    const r = await coreCall('ng.toc', { workKey, start: 0, limit: 300 }, 25000);
    if (r && r.ok && Array.isArray(r.chapters)) {
      toc = r.chapters.map((c) => ({ idx: Number(c.index) || 0, title: String(c.title || ''), cached: !!c.cached }));
    }
  }
  const origin = { ng: true, workKey, title, toc: toc || [] };

  // 要打开的那一章：本地有就用，没有就 ng.text
  let pos = chapters.findIndex((c) => Number(c.idx) === startIdx);
  if (pos < 0) {
    const r = await coreCall('ng.text', { workKey, index: startIdx }, 25000);
    if (r && r.ok && String(r.text || '').trim()) {
      chapters.push({ idx: startIdx, title: r.title || ('第 ' + (startIdx + 1) + ' 章'), text: String(r.text) });
      chapters.sort((a, c) => (Number(a.idx) || 0) - (Number(c.idx) || 0));
      pos = chapters.findIndex((c) => Number(c.idx) === startIdx);
    }
  }
  const payload = chapters.map((c) => ({ idx: Number(c.idx) || 0, title: c.title || '', text: c.text || '' }));
  await matPut({
    id, name: title, kind: 'text', savedAt: Date.now(),
    bytes: JSON.stringify(payload).length, chapters: payload,
    shelf: true,   // 从 NG 书目点进来的，用户明确要它在书架
    origin,
  });

  if (pos < 0) {
    await openStoredMaterial(id);
    return toast('目录拿到了，但第 ' + (startIdx + 1) + ' 章还没缓存：在「目录」里挑一章，或先在 NG 里打开它');
  }
  await openStoredMaterial(id, pos);
  // 后台预取：让 NG 排后面 2 章 + 把下一章正文预热进本地缓存（不阻塞阅读）
  const nextIdx = startIdx + 1;
  coreCall('ng.prefetch', { workKey, start: nextIdx, count: 2 }, 8000);
  coreCall('ng.text', { workKey, index: nextIdx }, 20000);
}

// 从 NG 取某一章进当前这本书（目录里点「未下载」的章走这里）。
async function ngLoadChapter(idx) {
  const b = RDR.book;
  const workKey = (b && b.origin && b.origin.workKey) || '';
  if (!workKey) { toast('这本书缺 work_key，取不了这一章'); return -1; }
  const r = await coreCall('ng.text', { workKey, index: idx }, 25000);
  if (!r || !r.ok || !String(r.text || '').trim()) {
    toast((r && r.error) || '这一章还没缓存（先在 NG 里打开这一章）');
    return -1;
  }
  const chapters = b.chapters || (b.chapters = []);
  const ch = { idx: Number(idx) || 0, title: r.title || ('第 ' + ((Number(idx) || 0) + 1) + ' 章'), text: String(r.text) };
  let pos = chapters.findIndex((c) => Number(c.idx) === ch.idx);
  if (pos >= 0) chapters[pos] = ch;
  else { chapters.push(ch); chapters.sort((a, c) => (Number(a.idx) || 0) - (Number(c.idx) || 0)); }
  const payload = chapters.map((c) => ({ idx: Number(c.idx) || 0, title: c.title || '', text: c.text || '' }));
  await matPut({
    id: RDR.key, name: b.name || 'NG 书', kind: 'text', savedAt: Date.now(),
    bytes: JSON.stringify(payload).length, chapters: payload, origin: b.origin,
  });
  return chapters.findIndex((c) => (Number(c.idx) || 0) === ch.idx);
}

// 把 NG 的一章写进「这本书」的材料里（同一本书一本书、章节按 idx 排序）。
// 返回 { id, pos }：pos 是这一章在 chapters 里的下标，打开时直接定位。
async function saveNgChapter(bookTitle, idx, title, text, workKey, toc) {
  const id = 'ngbook:' + (bookTitle || 'NG 书');
  const all = await matAll();
  const old = all.find((m) => m.id === id);
  const chapters = ((old && old.chapters) || []).slice();
  const ch = { idx: Number(idx) || 0, title: title || ('第 ' + ((Number(idx) || 0) + 1) + ' 章'), text: String(text || '') };
  const pos = chapters.findIndex((c) => Number(c.idx) === ch.idx);
  if (pos >= 0) chapters[pos] = ch;
  else { chapters.push(ch); chapters.sort((a, c) => (Number(a.idx) || 0) - (Number(c.idx) || 0)); }
  const payload = chapters.map((c) => ({ idx: Number(c.idx) || 0, title: c.title || '', text: c.text || '' }));
  const prev = (old && old.origin) || {};
  await matPut({
    id, name: bookTitle || 'NG 书', kind: 'text', savedAt: Date.now(),
    bytes: JSON.stringify(payload).length, chapters: payload,
    shelf: true,   // importNgChapter 明确说「书架里可直接打开」
    origin: {
      ...prev,
      ng: true,
      title: bookTitle || '',
      workKey: workKey || prev.workKey || '',
      toc: Array.isArray(toc) ? toc : (prev.toc || []),
    },
  });
  return { id, pos: chapters.findIndex((c) => (Number(c.idx) || 0) === ch.idx) };
}

// ── 今天页（D7）──────────────────────────────────────────
// 一条原则：只回答「现在该干什么」，不做数据仪表盘。
// 当前书从 NG 取（shelf.current），复习/待确认是本机的数；拿不到就如实说拿不到。
async function pullToday(force) {
  if (!nativePort()) return false;
  if (!force && state.today.at && Date.now() - state.today.at < 60000) return false;
  const r = await coreCall('shelf.current', {}, 20000);
  const ok = !!(r && r.ok);
  state.today = {
    at: Date.now(),
    book: ok ? {
      title: String(r.title || ''),
      author: String(r.author || ''),
      chapterIndex: Number(r.chapterIndex) || 0,
      chapterPos: Number(r.chapterPos) || 0,
    } : null,
    reading: state.today.reading || [],
    error: ok ? '' : String((r && r.error) || 'NG 没响应'),
  };
  const rows = await coreCall('reading.state', { kind: 'read_ng' }, 8000);
  if (Array.isArray(rows)) state.today.reading = rows.slice(0, 5);
  const stats = await coreCall('stats.get', { days: 7 }, 8000);
  state.today.stats = Array.isArray(stats) ? stats : [];
  return ok;
}

function todayCounts() {
  const all = allCards();
  const now = Date.now();
  const due = all.filter((c) => !isKnownCard(c) && entry(c.id).reps > 0 && entry(c.id).due <= now).length;
  const fresh = all.filter((c) => !isKnownCard(c) && entry(c.id).reps === 0).length;
  return { due, fresh, inbox: (state.inbox || []).length };
}

async function renderToday() {
  if (!state.today.at && nativePort()) {
    view.innerHTML = '<div class="empty">正在问 NG：你现在在读哪本…</div>';
    await pullToday();
  }
  const c = todayCounts();
  const b = state.today.book;
  const bookBlock = b && b.title
    ? '<div class="todayCard">'
      + '<div class="tt">' + esc(b.title) + '</div>'
      + '<div class="ts">' + esc(b.author || 'NG 当前书') + ' · 第 ' + (b.chapterIndex + 1) + ' 章'
      + (b.chapterPos > 0 ? ' · 本章第 ' + b.chapterPos + ' 字' : '') + '</div>'
      + '<div class="todayRow"><button id="todayListen"><b>▶</b><span>继续听</span></button>'
      + '<button id="todayOpenShelf"><b>≡</b><span>书架</span></button></div></div>'
    : '<div class="todayCard"><div class="tt">还不知道你在读哪本</div>'
      + '<div class="ts">' + esc(nativePort() ? (state.today.error || 'NG 没响应') : '浏览器里取不到 NG 的书') + '</div></div>';

  const readingBlock = (state.today.reading || []).length
    ? '<h2>最近在读</h2><div class="list">' + state.today.reading.map((r) =>
      '<div class="it"><span>' + esc(String(r.book || '')) + '</span>'
      + '<small>第 ' + (Number(r.chapter) + 1) + ' 章</small></div>').join('') + '</div>'
    : '';

  // D14 统计：近 7 天听书（只算 Aegis 自己听的）
  const stats = state.today.stats || [];
  let listenBlock = '';
  if (stats.length) {
    const maxSec = Math.max(1, ...stats.map((d) => Number(d.seconds) || 0));
    const totalMin = Math.round(stats.reduce((n, d) => n + (Number(d.seconds) || 0), 0) / 60);
    const totalChars = stats.reduce((n, d) => n + (Number(d.chars) || 0), 0);
    listenBlock = '<h2>近 7 天听书</h2>'
      + '<div class="bars">' + stats.map((d) => {
        const h = Math.round(((Number(d.seconds) || 0) / maxSec) * 100);
        return '<div class="barCol"><div class="bar" style="height:' + Math.max(2, h) + '%"></div>'
          + '<span>' + esc(String(d.date || '').slice(5)) + '</span></div>';
      }).join('') + '</div>'
      + '<div class="hint">共 ' + totalMin + ' 分钟 · ' + totalChars + ' 字（只算 Aegis 听的）</div>';
  }

  view.innerHTML = bookBlock
    + '<div class="todayRow">'
    + '<button id="todayReview"><b>' + c.due + '</b><span>到期复习</span></button>'
    + '<button id="todayFresh"><b>' + c.fresh + '</b><span>没学过</span></button>'
    + '<button id="todayInbox"><b>' + c.inbox + '</b><span>待确认生词</span></button>'
    + '</div>'
    + readingBlock
    + listenBlock
    + (nativePort() ? '<div class="row" style="margin-top:12px"><button class="btn" id="todayImportNg">导入 NG 当前章（可读 / 可测 / 可问）</button></div>' : '')
    + '<div class="hint" style="margin-top:14px">统计口径：这里只有本机记到的复习与生词、以及 <b>Aegis 自己听的</b>时长与字数；'
    + '在 NG 里读的、在电脑上听的时间拿不到（§D8）。</div>';

  const go = (tab) => { state.tab = tab; render(); };
  const l = document.getElementById('todayListen');
  // 2026-11-15：直接起 Aegis 自己的听书服务（桥 listen.start），不再只弹「去 NG 点听书」。
  // 手搓听书早就不依赖 NG 的阅读界面，这里和桌面快捷方式「听当前书」是同一个行为。
  if (l) l.onclick = async () => {
    const r = await coreCall('listen.start', {}, 8000);
    if (r && r.ok) { toast('开始听书：Aegis 自己念，不用回 NG'); return; }
    toast('启动听书失败：' + ((r && r.error) || '原生桥不可用（装最新包）'));
  };
  const s = document.getElementById('todayOpenShelf');
  if (s) s.onclick = () => go('shelf');
  const r1 = document.getElementById('todayReview');
  if (r1) r1.onclick = () => go('review');
  const r2 = document.getElementById('todayFresh');
  if (r2) r2.onclick = () => go('review');
  const r3 = document.getElementById('todayInbox');
  if (r3) r3.onclick = () => go('review');
  // 「导入 NG 当前章」：把 MCP 听的文字变成学习机能读/能测的材料
  const im = document.getElementById('todayImportNg');
  if (im) im.onclick = async () => {
    im.disabled = true;
    try {
      const idx = (state.today.book && state.today.book.chapterIndex) || 0;
      const r = await importNgChapter(idx);
      if (r) go('shelf');
    } finally {
      im.disabled = false;
    }
  };
}

function renderChat() {
  const msgs = state.chat.map((m) =>
    `<div class="msg ${m.role === 'user' ? 'me' : m.role === 'system' ? 'sys' : 'ai'}">${esc(m.content || '')}</div>`
  ).join('');
  view.innerHTML = `<div class="meta">
      <span>携带最近 ${settings.ctxMsgs} 条 · 共 ${state.chat.length} 条</span>
      <span><a href="javascript:void 0" id="clearChat" style="color:var(--acc)">新对话</a></span>
    </div>
    <div class="chat" id="chatBox">${msgs || '<div class="empty">问点什么：这个词怎么用？这道题为什么错？</div>'}</div>
    <div class="composer">
      <textarea id="input" placeholder="输入问题…"></textarea>
      <button id="send">发送</button>
    </div>`;
  const box = $('#chatBox');
  box.scrollTop = box.scrollHeight;
  $('#send').onclick = sendChat;
  const cc = $('#clearChat');
  if (cc) cc.onclick = (ev) => {
    ev.preventDefault();
    if (!state.chat.length) return toast('本来就是空的');
    state.chat = [];
    saveJSON(LS.chat, []);
    renderChat();
    toast('已开新对话，之前的不再带入');
  };
  $('#input').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
  };
}

function showLearnerStatus() {
  const el = $('#learnerStatus');
  if (!el) return;
  const L = state.learner || {};
  if (!L.ready) {
    el.textContent = '学习库迁移失败或未完成：' + (L.warn || 'IndexedDB 不可用，暂时沿用旧存储');
    el.style.color = '#b00020';
    return;
  }
  const n = (L.counts && L.counts.cards) || 0;
  const keep = L.migratedAt ? new Date(L.migratedAt + LEARN_KEEP_DAYS * 86400000).toLocaleDateString() : '-';
  el.style.color = L.warn ? '#b00020' : '';
  el.textContent = `已迁移 ${n} 张 / 旧键保留至 ${keep}（只读快照）`
    + ` · 算法 ${FSRS_PIN}`
    + (L.warn ? ' · 警告：' + L.warn : '');
}

// 已掌握词表逐词列表（200035 §4c）：按加入时间倒序，skip/manual/review 全列，
// 行尾小字标来源。只渲染列表内容；移除单条时由事件处理器就地删行，不重渲染整页。
function knownListHtml() {
  const entries = Object.keys(known).map((w) => {
    const v = known[w] || {};
    return { w, at: Number(v.at) || 0, why: v.why || '' };
  }).sort((a, b) => b.at - a.at);
  if (!entries.length) return '<div class="hint">还没有标记过已掌握的词</div>';
  const cap = 200;
  const whyLabel = { skip: '跳过', manual: '手动', review: '复习晋级' };
  const rows = entries.slice(0, cap).map((e) => `<div class="it" data-known-row="${esc(e.w)}">
      <span>${esc(e.w)} <small>${esc(whyLabel[e.why] || e.why || '已掌握')}</small></span>
      <button class="btn ghost" data-known-remove="${esc(e.w)}" style="width:auto;padding:4px 10px;font-size:12px">移除</button>
    </div>`).join('');
  return `<div class="list">${rows}</div>`
    + (entries.length > cap ? '<div class="hint">只显示最近 200 条</div>' : '');
}

// ── 网盘备份（批量层，2026-11-27）──────────────────────────────
// 大文件（书/PDF/词典）走这里；记录层仍是 sync.js 的 GitHub。
async function cloudStatus() {
  if (!nativePort()) return null;
  try { return await coreCall('cloud.status', {}, 5000); } catch (e) { return null; }
}

// 授权两步走（必修 4，2026-11-30 二轮审）：App 里 prompt() 静默返回 null，
// 所以「粘授权码」必须是页面内联输入，不能靠 JS 对话框。
// 第一步：拿授权链接并打开；第二步：把页面上那串 code 交回原生换 token。
async function cloudAuthStart() {
  const r = await coreCall('cloud.authUrl', {}, 5000);
  if (!r || !r.url) throw new Error('拿不到授权链接（App 版本过旧？）');
  try { window.open(r.url, '_blank'); } catch { /* 打不开就把链接写在提示里，用户自己复制 */ }
  return r.url;
}

async function cloudAuthSubmit(code) {
  const c = String(code || '').trim();
  if (!c) return null;
  return await coreCall('cloud.auth', { code: c }, 20000);
}

/** 把一段字节分块喂给原生暂存区，返回落盘路径。 */
async function cloudStageBlob(blobLike, name) {
  // 材料库里的 blob 三种形态都有：Blob（文件选择器）/ Uint8Array（PDF、图片入库时自己切的）/
  // ArrayBuffer。之前只认后两种里的 ArrayBuffer，Uint8Array 会 TypeError —— 而材料库**主要**存的就是它。
  let buf;
  if (blobLike instanceof ArrayBuffer) buf = blobLike;
  else if (ArrayBuffer.isView(blobLike)) {
    buf = blobLike.buffer.slice(blobLike.byteOffset, blobLike.byteOffset + blobLike.byteLength);
  } else if (blobLike && typeof blobLike.arrayBuffer === 'function') buf = await blobLike.arrayBuffer();
  else throw new Error('这份材料没有可上传的字节');
  const bytes = new Uint8Array(buf);
  const begin = await nativeCall('cloud.stage.begin', { name }, 15000);
  const id = begin && begin.id;
  if (!id) throw new Error('暂存失败：没拿到会话 id');
  const CH = 50000;                       // 与 blob 下载钩子同粒度
  for (let i = 0; i < bytes.length; i += CH) {
    const part = bytes.subarray(i, Math.min(i + CH, bytes.length));
    let bin = '';
    for (let j = 0; j < part.length; j++) bin += String.fromCharCode(part[j]);
    await nativeCall('cloud.stage.chunk', { id, data: btoa(bin) }, 30000);
  }
  const end = await nativeCall('cloud.stage.end', { id }, 15000);
  if (!end || !end.file) throw new Error('暂存收尾失败');
  return end.file;
}

/**
 * 跑一轮差分同步（P0-3）：列云端目录 → 与本地队列求差集 → 逐个建目录 + 上传，**并发 1**（百度有频控）。
 * 失败不抛给调用方：写进队列（tries / nextAt / lastError），按 1/2/4/8 分钟退避叫醒自己。
 * 返回 {ok, sent, skipped, failed, queued, failedCount, lastError}。
 */
async function cloudSyncOnce(opts) {
  const o = opts || {};
  const msg = o.msg || $('#cloudMsg');
  const say = (t) => { if (msg && !o.quiet) msg.textContent = t; };
  if (!nativePort()) return { ok: false, why: 'noapp', ...(await cloudQueueStats()) };
  if (cloudBusy) return { ok: false, why: 'busy', ...(await cloudQueueStats()) };
  cloudBusy = true;
  const me = currentPersonId(), ep = personEpoch;
  let sent = 0, skipped = 0, failed = 0, lastError = '';
  try {
    // 队列空就别白连一次网（回前台会频繁触发；没有待传的就不该打扰网盘）
    if (!(await cloudqAll()).length && !o.force) {
      return { ok: true, why: 'empty', sent: 0, skipped: 0, failed: 0, ...(await cloudQueueStats()) };
    }
    const st = await cloudStatus();
    if (!st || !st.configured) {
      lastError = '网盘还没授权';
      return { ok: false, why: 'nocred', sent, skipped, failed, lastError, ...(await cloudQueueStats()) };
    }
    const dir = cloudDirOf(st.rootDir);
    let remote = [];
    try {
      remote = (await nativeCall('cloud.list', { dir }, 60000)) || [];
      // 目录还不存在时百度回错误码、桥抛错：当成空清单，后面 mkdir 会建出来
    } catch { remote = []; }
    // §2：原生 cloud.list 回 {name,size,md5,fsId} 对象。用 Map<name,{size,md5}> 代替 Set<name>。
    // 兼容口径：200042 的老桥会把整表序列化成一整个字符串（不是字符串数组），Array.isArray 为假
    // → 走空清单（= 老行为，不删不丢数据）；元素级的 string 分支只是防御未来的中间形状。
    // 大小未知（老桥/缺 size）一律按同名跳过，避免把云端文件删了重传。
    const remoteMap = new Map();
    for (const x of (Array.isArray(remote) ? remote : [])) {
      // legacy = 200042 老桥的字符串条目：size/md5 都不知道，指纹也无从比 —— 继续按同名跳过
      if (typeof x === 'string') remoteMap.set(x, { size: 0, md5: '', legacy: true });
      else if (x && x.name) remoteMap.set(String(x.name), { size: Number(x.size) || 0, md5: String(x.md5 || '') });
    }
    let mkdirDone = false;
    const ensureRemoteDir = async () => {
      if (mkdirDone) return;
      await nativeCall('cloud.mkdir', { path: dir }, 60000);
      mkdirDone = true;
    };
    const queue = await cloudqAll();
    const due = queue
      .filter((it) => o.retryFailed || !it.failed)
      .filter((it) => !it.nextAt || it.nextAt <= Date.now());
    const mats = await matAll().catch(() => []);
    const byId = new Map(mats.map((m) => [m.id, m]));
    for (const it of due) {
      // 上传中最长要等 900s；这期间切了使用者，后面的 matPut/cloudqDel 会写到新人的库
      // （库名按 currentPersonId() 现取）→ 旧人的书串进新人的书架。整轮中止。
      if (currentPersonId() !== me || personEpoch !== ep) { lastError = '已切换使用者，本轮中止'; break; }
      const m = byId.get(it.id);
      if (!m) { await cloudqDel(it.id); skipped++; continue; }                 // 材料删了：队列别留着
      if (!matHasBytes(m)) { await cloudqDel(it.id); skipped++; continue; }    // 只剩元数据（tooBig）：不传
      const docId = cloudDocId(m.id);
      const fname = cloudFileName(m, docId);
      const size = matBytes(m);
      const remotePath = dir + '/' + fname;
      say(`上传 ${sent + failed + 1}/${due.length}：${m.name || ''}`);
      const remoteHit = remoteMap.get(fname);
      // §2：同名还不够 —— 大小要一致；两边都有 md5 时再比 md5。大小/md5 不一致 → 重传覆盖。
      const localMd5 = String((m.cloud && m.cloud.md5) || '');
      // 老桥（200042 的 cloud.list）只回文件名字符串，映射成 size:0 = 未知。
      // 未知时按同名跳过 —— 否则 PWA 一更新、APK 还没换，就会把云端每个文件先删再传一遍。
      const knownSize = remoteHit ? (Number(remoteHit.size) || 0) : 0;
      const sizeSame = !!remoteHit && (knownSize === 0 || knownSize === size);
      const md5Same = !!remoteHit && (!remoteHit.md5 || !localMd5 || remoteHit.md5 === localMd5);
      // §1：队列里记的是入队时的指纹；和上次写回的 cloud.fp 不一样 = 内容改了，必须重传。
      // 老队列项没有 fp（升级前排的队）或老桥字符串条目（legacy）→ 保持既有口径，不重传整目录。
      const fpOk = remoteHit && remoteHit.legacy ? true
        : (!it.fp || (m.cloud && m.cloud.fp === it.fp));
      if (remoteHit && sizeSame && md5Same && fpOk) {
        // 云端已经有同一份（大小/md5/fp 都对得上，可能另一台设备传的）：只补清单，不重传
        if (!(await matGet(m.id).catch(() => null))) { await cloudqDel(it.id); skipped++; continue; }
        await matPut({
          ...m,
          cloud: {
            provider: 'baidu', docId, path: remotePath, name: fname, origName: m.name || '', size,
            kind: m.kind || '', md5: remoteHit.md5 || localMd5,
            fp: it.fp || ((m.cloud && m.cloud.fp) || ''),
            uploadedAt: (m.cloud && m.cloud.uploadedAt) || Date.now(),
          },
        });
        await cloudqDel(it.id);
        skipped++;
        continue;
      }
      try {
        await ensureRemoteDir();
        const blob = m.blob || (m.images && m.images[0]);
        const file = await cloudStageBlob(blob, m.name || 'material');
        // 同名不同内容：百度 precreate 对已存在路径只回 errno=2、不会覆盖（实测 FINDINGS.md）。
        // 必须是「先暂存 → 再删 → 再传」：暂存失败时云端旧文件还在，窗口只剩 upload 那一段。
        if (remoteHit) await nativeCall('cloud.delete', { remote: remotePath }, 60000);
        const up = await nativeCall('cloud.upload', { file, remote: remotePath }, 900000);
        if (up && Number(up.size) > 0 && size > 0 && Number(up.size) !== Number(size)) {
          throw new Error('上传长度不符：本地 ' + size + ' / 云端 ' + up.size);
        }
        // 上传期间材料被删掉：只清队列，别把书原地复活
        if (!(await matGet(m.id).catch(() => null))) { await cloudqDel(it.id); skipped++; continue; }
        // 按「这次真正上传的本地字节」现算：排队后又被改过也能落对，不会多传一轮
        const fpNow = await matFp(m);
        await matPut({
          ...m,
          cloud: {
            provider: 'baidu', docId, path: (up && up.path) || remotePath, name: fname,
            origName: m.name || '', size: (up && up.size) || size, md5: (up && up.md5) || '',
            kind: m.kind || '', fp: fpNow,
            uploadedAt: Date.now(),
          },
        });
        remoteMap.set(fname, { size: (up && Number(up.size)) || size, md5: (up && up.md5) || '' });
        await cloudqDel(it.id);
        sent++;
      } catch (e) {
        failed++;
        lastError = errText(e);
        const tries = (Number(it.tries) || 0) + 1;
        const waitMin = CLOUD_RETRY_MIN[Math.min(tries - 1, CLOUD_RETRY_MIN.length - 1)];
        await cloudqPut({
          ...it, tries, nextAt: Date.now() + waitMin * 60000, lastError,
          failed: tries >= CLOUD_MAX_TRIES,
        });
      }
    }
    say(`云盘同步完成：上传 ${sent} · 跳过 ${skipped} · 失败 ${failed}`);
    return { ok: true, sent, skipped, failed, lastError, ...(await cloudQueueStats()) };
  } catch (e) {
    lastError = errText(e);
    say('云盘同步中断：' + lastError);
    return { ok: false, why: 'error', sent, skipped, failed, lastError, ...(await cloudQueueStats()) };
  } finally {
    cloudBusy = false;
    const stats = await cloudQueueStats();
    if (sent || skipped || failed || lastError) {
      settings.cloudStat = {
        at: Date.now(), sent, skipped, failed, lastError,
        queued: stats.queued, failedCount: stats.failed,
      };
      try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    }
    refreshCloudQueueHint();
    // 有还没到点的失败项：按最近的 nextAt 再叫醒自己（否则用户不操作就永远不再试）
    try {
      const pending = (await cloudqAll()).filter((x) => x.nextAt && x.nextAt > Date.now());
      if (pending.length) {
        const soonest = Math.min(...pending.map((x) => x.nextAt));
        cloudSchedule(soonest - Date.now() + 1000);
      }
    } catch { /* ignore */ }
  }
}

/** 设置页/材料页共用的「待上传 N / 失败 M / 上次同步」一行字。 */
function cloudStatText(stat, stats) {
  if (!nativePort()) return '自动上传需要 App（浏览器不能直连百度网盘，导入也不会自动传）';
  const s = stat || {};
  const st = stats || {};
  const parts = ['待上传 ' + (st.queued || 0)];
  if (st.failed) parts.push('失败 ' + st.failed);
  if (s.at) parts.push('上次同步 ' + fmtWhen(s.at) + (s.sent ? '（传了 ' + s.sent + '）' : ''));
  if (settings.cloudQueueError) parts.push(settings.cloudQueueError);
  if (s.lastError) parts.push('上次错误：' + s.lastError);
  return parts.join(' · ');
}

/** 把「待上传/失败」写回设置页那一行（不重绘整页，免得打断正在输入的内容）。 */
async function refreshCloudQueueHint() {
  const el = document.getElementById('cloudQueue');
  if (!el) return;
  const stats = await cloudQueueStats();
  el.textContent = cloudStatText(settings.cloudStat, stats);
}

// ── 云端书库（记录里有 cloud、本机材料库没有的）──────────────
function cloudOnlyList() {
  const raw = loadJSON(LS.cloudOnly, []);
  // §2.2：清单里哪怕还留着墓碑 id，读的时候也按墓碑 ts 摘掉（不删云端文件/不删索引）。
  // §1.4：正文行（type='text'）按 savedAt 比墓碑；超限条目没有云端字节，一律不给拉取。
  return Array.isArray(raw) ? raw.filter((x) => {
    if (!x || !x.docId) return false;
    const isText = x.type === 'text';
    if (isText ? (x.tooBig === true || !x.key) : !x.path) return false;
    const at = isText ? (Number(x.savedAt) || 0) : (Number(x.uploadedAt) || 0);
    const t = Number(matDeleted[x.docId]) || 0;
    return !(t > 0 && t > at);
  }) : [];
}

function cloudKindOf(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'epub') return 'epub';
  if (ext === 'azw3' || ext === 'azw' || ext === 'mobi') return 'kindle';
  if (ext === 'docx') return 'docx';
  if (ext === 'zip') return 'comic';
  if (/^(png|jpe?g|webp|gif|bmp)$/.test(ext)) return 'image';
  return 'text';
}

/**
 * 网盘网页链接（电脑端用这个去下，App 里才有直接下载）。
 * §3（2026-12-02）：要打开的是**所在目录**，不是那个文件 —— 以前直接把 path（云端文件名
 * `m<16hex>.pdf`）塞给百度，百度根本定位不到，点开是空白/首页。取 dirname 再编码；
 * 没有 `/` 就原样（不猜目录）。
 */
function baiduPanLink(path) {
  const p = String(path || '');
  const k = p.lastIndexOf('/');
  const dir = k < 0 ? p : (p.slice(0, k) || '/');
  return 'https://pan.baidu.com/disk/main#/index?category=all&path=' + encodeURIComponent(dir);
}

/** 云端书库一行里的大小：整数 KB/MB，别显示一串字节数。 */
function fmtSizeShort(n) {
  const b = Number(n) || 0;
  if (b >= 1048576) return (b / 1048576).toFixed(1) + 'MB';
  if (b >= 1024) return Math.round(b / 1024) + 'KB';
  return b + 'B';
}

/**
 * §5（2026-12-02）：电脑端提示照实写。
 * 以前写「下完导入即可接上阅读位置」——其实哈希文件名不改名根本接不上（真机实测）；
 * 现在导入会自动还原原名（restoreOrigName），这句才成立。顺带去掉原句末尾多出来的一个「）」。
 */
const DESKTOP_PAN_TIP = '电脑端下载网盘文件：点「网盘」打开所在目录，下载后直接在「材料 → 选择文件」导入即可'
  + '（哈希文件名会自动还原原名，位置照样接上）。';

/**
 * 「材料」页底部的云端书库表（P1-6 / P2-10）。
 * 数据来自同步记录（localStorage 里的 cloudOnly），**不为了列表再连一次网**。
 * App 里给「下载」；浏览器里只给网盘链接 —— 浏览器不能直连 xpan（没有 CORS 头）。
 */
function cloudLibHtml() {
  const list = cloudOnlyList();
  const native = !!nativePort();
  if (!list.length) {
    return '<h2>云端书库</h2><div class="hint">'
      + (native
        ? '云端没有「本机缺」的书 —— 书都在，或者还没同步过。'
        : '云端书库清单来自同步记录（在 App 里同步过才会出现）。'
          + DESKTOP_PAN_TIP)
      + '</div>';
  }
  const rows = list.map((x) => {
    const isText = x.type === 'text';
    // 正文走 GitHub 通道：App 与浏览器都能拉，不能像百度行那样只在 App 里给按钮。
    const action = isText
      ? `<button class="btn" data-text-pull="${esc(x.docId)}" style="width:auto;padding:4px 10px;font-size:12px">拉取正文</button>`
      : native
        ? `<button class="btn" data-cloud-dl="${esc(x.docId)}" style="width:auto;padding:4px 10px;font-size:12px">下载</button>`
        : `<a class="btn ghost" href="${esc(baiduPanLink(x.path))}" target="_blank" rel="noopener"`
          + ' style="width:auto;padding:4px 10px;font-size:12px">网盘</a>';
    const tag = isText ? '正文' : '网盘文件';
    const detail = isText
      ? '正文（无原文件）· ' + esc(x.kind || 'text') + ' · ' + esc(fmtSizeShort(x.size))
      : esc(fmtSizeShort(x.size)) + ' · ' + esc(fmtWhen(x.uploadedAt));
    return `<div class="it"><span>${esc(x.name || '(未命名)')}`
      + `<small> · ${tag} · ${detail}</small></span>${action}</div>`;
  }).join('');
  const tip = (native
    ? '这些书云端有、这台设备上没有：点「下载」拉回本机（还原原文件名，阅读位置自动接上）。'
    : DESKTOP_PAN_TIP)
    + ' 两类行：<b>网盘文件</b>（有原文件）与<b>正文</b>（无原文件，点「拉取正文」，App 与浏览器都能用）。';
  return `<h2>云端书库（${list.length}）</h2>`
    + `<div class="hint">${tip}</div><div class="hint" id="cloudMsg"></div><div class="list">${rows}</div>`;
}

/**
 * 从云端书库下载一本（P1-8）。两段进度分开报（原生下载 / 网页入库），异常不吞。
 * 入库名字用清单里的 origName —— 位置键是 `名字|大小`，名字错一个字位置就接不上。
 */
async function cloudDownload(docId, btn) {
  if (!nativePort()) return toast('下载要在 App 里做');
  const list = cloudOnlyList();
  const entry = list.find((x) => x.docId === docId);
  if (!entry) return toast('这条云端记录不在了，先同步一次');
  const msg = $('#cloudMsg');
  const say = (t) => { if (msg) msg.textContent = t; };
  if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
  const me = currentPersonId(), ep = personEpoch;
  let phase = '从网盘下载';
  try {
    say('① 正在从网盘下载：' + entry.name);
    const got = await nativeCall('cloud.download', { remote: entry.path, name: entry.origName || entry.name }, 900000);
    if (!got || !got.url) throw new Error('原生没给回本地地址');
    phase = '写进材料库';
    say('② 正在写进材料库：' + (got.name || entry.name));
    const res = await fetch(got.url);
    if (!res.ok) throw new Error('取回本地文件 HTTP ' + res.status);
    const blob = await res.blob();
    if (!blob.size) throw new Error('取回来的文件是空的');
    if (currentPersonId() !== me || personEpoch !== ep) throw new Error('已切换使用者，取消了入库');
    const name = entry.origName || got.name || entry.name;
    const size = blob.size;
    const zipBytes = new Uint8Array(await blob.arrayBuffer());
    const cloudMeta = {
      provider: 'baidu', docId: entry.docId, path: entry.path, name: entry.fileName || '',
      origName: name, size, md5: entry.md5 || '', kind: entry.kind || '',
      uploadedAt: entry.uploadedAt || Date.now(),
    };
    // §1（2026-12-01 尾巴）：漫画的整包 zip 要重新解包成 images，否则拉回来打不开、
    // 位置键也对不上。判据：记录里标记 kind=comic，或下载回来的文件名是 .zip。
    // 复用导入侧的 parseComicZipBytes —— 不复制第二份解析逻辑。
    // kind 正常来自云端清单；兜底：字节是 zip（0x50 0x4b 0x03 0x04 开头）且按扩展名猜不出类型 → 当漫画试
    const zipMagic = zipBytes.length > 3 && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b
      && zipBytes[2] === 0x03 && zipBytes[3] === 0x04;
    const isComic = entry.kind === 'comic' || /\.zip$/i.test(got.name || name || entry.fileName || '')
      || (zipMagic && cloudKindOf(name) === 'text');
    if (isComic) {
      const parsed = await parseComicZipBytes(zipBytes, name);
      await matPut({
        id: entry.key || (name + '|' + parsed.bytes),   // 保留记录里的原 key，位置键与上传端一致
        name: parsed.title || name, kind: 'comic',
        savedAt: Date.now(), bytes: parsed.bytes, pageUrl: parsed.pageUrl,
        images: parsed.images, blob: zipBytes, shelf: true,
        cloud: { ...cloudMeta, origName: parsed.title || name },
      });
    } else {
      await matPut({
        id: entry.key || (name + '|' + size),   // 记录里的原始 key（普通材料 = docKey(name,size)）
        name, kind: cloudKindOf(name), bytes: size, blob: zipBytes,
        shelf: true, cloud: cloudMeta,
      });
    }
    nativeCall('clearPending', {}, 3000).catch(() => { /* 清不掉也不影响入库 */ });
    saveJSON(LS.cloudOnly, list.filter((x) => x.docId !== docId));   // 本机有了，从云端书库摘掉
    say('已下载到书架：' + name);
    toast('已下载：' + name);
    render();
    return true;
  } catch (e) {
    // 两段失败分开说：卡在哪一步用户能自己判断（网盘还是本地入库）
    say(phase + '失败：' + errText(e));
    toast(phase + '失败：' + errText(e));
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '下载'; }
  }
}


/**
 * §1.3：按需拉取一份无原文件的正文（人工点，绝不做后台自动拉）。
 * 字节在 <人>/texts/<docId>.json，索引在 learner.texts —— **两端都走 GitHub**，
 * 不依赖原生桥，所以浏览器里也能点。入库 id 必须是索引里的 key，否则阅读位置接不上。
 */
async function textPull(docId, btn) {
  const entry = cloudOnlyList().find((x) => x.type === 'text' && x.docId === docId);
  if (!entry) return toast('这条正文不在云端书库了，先同步一次');
  const msg = $('#cloudMsg');
  const say = (t) => { if (msg) msg.textContent = t; };
  if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
  const me = currentPersonId(), ep = personEpoch;
  try {
    const driver = syncDriverFor();
    const path = ZSync.dirOf(me) + '/texts/' + ZSync.safeName(docId) + '.json';
    const file = await driver.get(path);
    if (!file) {
      say('云端没有这份正文，等原设备同步一次');
      toast('云端没有这份正文，等原设备同步一次');
      return false;
    }
    // §6（2026-12-02）：云端没正文时别把 `Unexpected end of JSON input` 甩给人看
    // （真机 1.1MB 那本就是这么报的：Contents 回 content:''，解析直接炸）。
    const b64 = String(file.content || '');
    if (!b64) throw new Error('云端正文为空或读取失败，稍后再试一次');
    let payload = null;
    try { payload = JSON.parse(ZSync.b64decode(b64)); }
    catch { throw new Error('云端正文读不回来（数据不完整或已损坏），稍后再试一次'); }
    if (!payload || !Array.isArray(payload.chapters) || !payload.chapters.length) {
      throw new Error('云端正文没有章节内容');
    }
    if (currentPersonId() !== me || personEpoch !== ep) throw new Error('已切换使用者，取消了入库');
    const name = payload.name || entry.name || '未命名正文';
    await matPut({
      id: entry.key || docId,          // 与记录/索引里的 key 一致：阅读位置键 name|size 才接得上
      name,
      kind: payload.kind || entry.kind || 'text',
      chapters: payload.chapters,
      savedAt: Number(payload.savedAt) || entry.savedAt || Date.now(),
      shelf: true,
    });
    // 本机有了就从云端书库摘掉；**索引保留**，别的设备还要靠它拉取。
    saveJSON(LS.cloudOnly, cloudOnlyList().filter((x) => !(x.type === 'text' && x.docId === docId)));
    say('已拉取正文：' + name);
    toast('已拉取正文：' + name);
    render();
    return true;
  } catch (e) {
    say('拉取正文失败：' + errText(e));
    toast('拉取正文失败：' + errText(e));
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '拉取正文'; }
  }
}

function renderSettings() {
  view.innerHTML = `
    <h2>AI 接口</h2>
    <label class="f">API Base</label>
    <input class="t" id="s-base" value="${esc(settings.apiBase)}" placeholder="https://api.deepseek.com/v1">
    <label class="f">模型</label>
    <input class="t" id="s-model" value="${esc(settings.model)}" placeholder="deepseek-chat">
    <label class="f">API Key（只存在本机）</label>
    <input class="t" id="s-key" type="password" value="${esc(settings.key)}" placeholder="sk-...">
    <label class="f">生词雷达目标语言</label>
    <select class="t" id="s-radar-lang">
      ${[['auto', '自动（中文材料挑中文，外语材料挑外语）'], ['en', '英文（中文技术文档里也提英文术语）'], ['ja', '日文'], ['zh', '中文（成语/搭配/术语）']]
        .map(([v, label]) => `<option value="${v}"${(settings.radarLang || 'auto') === v ? ' selected' : ''}>${label}</option>`).join('')}
    </select>
    <label class="f">视觉模型 Base（用于「看图出题」，OpenAI 兼容即可）</label>
    <input class="t" id="s-vbase" value="${esc(settings.visionBase || '')}" placeholder="https://api.siliconflow.cn/v1">
    <label class="f">视觉模型名</label>
    <input class="t" id="s-vmodel" value="${esc(settings.visionModel || '')}" placeholder="Qwen/Qwen3-VL-8B-Instruct">
    <label class="f">视觉模型 Key（只存本机）</label>
    <input class="t" id="s-vkey" type="password" value="${esc(settings.visionKey || '')}" placeholder="sk-...">
    <label class="f">搜索 API Key（博查 bochaai.com，用于「找教材」全网搜；只存本机）</label>
    <input class="t" id="s-bocha" type="password" value="${esc(settings.searchKey || '')}" placeholder="sk-...">
    <label class="f">每天新卡上限</label>
    <input class="t" id="s-new" type="number" min="0" max="100" value="${settings.dailyNew}">
    <label class="f" style="display:flex;align-items:center;gap:8px">
      <input type="checkbox" id="s-autogen" ${settings.autoGen !== false ? 'checked' : ''}>
      阅读时自动生成卡片（翻章后台跑：每章 3 张 / 每天 30 张）
    </label>
    <label class="f">AI 对话携带上下文条数（0 = 每条独立问）</label>
    <input class="t" id="s-ctx" type="number" min="0" max="40" value="${settings.ctxMsgs}">
    ${nativePort()
      ? '<label class="f">朗读语速：由 App 统一控制（长按浏览器里的喇叭图标调整）</label>'
      : '<label class="f">朗读语速（0.5 慢 – 1.2 快）</label>'
        + '<input class="t" id="s-rate" type="number" step="0.1" min="0.5" max="1.2" value="' + settings.ttsRate + '">'}
    <div class="row" style="margin-top:10px">
      <button class="btn" id="testSpeak">试听一句</button>
    </div>
    <div class="row" style="margin-top:16px"><button class="btn primary" id="saveSettings">保存</button></div>

    <h2>使用者</h2>
    <div class="hint">不同使用者各自一套数据（进度/卡片/复习/书），互不相通；书不共享。
    切换后冷启动直接进上次用的人。</div>
    <label class="f">当前使用者</label>
    <select class="t" id="s-person">
      ${(settings.people || []).map((p) => `<option value="${esc(p.id)}"${p.id === currentPersonId() ? ' selected' : ''}>${esc(p.name || p.id)}</option>`).join('')}
    </select>
    <div class="row" style="margin-top:8px">
      <button class="btn" id="personAdd">新增使用者</button>
      <button class="btn" id="personRename">重命名</button>
    </div>
    <!-- 内联输入，不用 JS 对话框：Aegis 的 WebChromeClient 没实现 onJsPrompt，
         对话框调用会静默返回空（点了没反应）。回车与「确定」等价。 -->
    <div class="row" id="personEditRow" style="display:none;margin-top:8px">
      <input class="t" id="personName" style="flex:1 1 auto;min-width:0" placeholder="显示名字（可中文）">
      <button class="btn primary" id="personOk">确定</button>
      <button class="btn ghost" id="personCancel">取消</button>
    </div>
    <div class="hint" id="personMsg"></div>
    ${settings.familyDbCopyError ? `<div class="hint" id="familyDbErr" style="color:#b00">旧数据迁移未完成：${esc(settings.familyDbCopyError)}<br>
      每次启动会自动重试；也可以点下面「重试迁移」立刻再试一次（旧库不动，失败了不会更糟）。</div>
    <div class="row" style="margin-top:8px"><button class="btn" id="familyRetry">重试迁移</button></div>` : ''}

    <h2>跨设备同步</h2>
    <div class="hint">私有仓库 ${esc(settings.syncRepo)}；本机设备号 ${esc(deviceId())}。
    每台设备只写自己的文件，打开时合并，写操作不会互相覆盖。<br>
    书和阅读位置按<b>一本书一条记录</b>合并（带删除墓碑）；卡片、生词、复习进度跟着同一份设备文件走，电脑和手机都能改。<br>
    同步目录按使用者分开：云端 <b>${esc(personSafeName(currentPersonId()))}/</b> 下才是这台设备的数据。<br>
    同步通道：GitHub（OneDrive 预留，未实现）。</div>
    <label class="f">GitHub Token（只给这个仓库 contents 读写）</label>
    <input class="t" id="s-gh" type="password" value="${esc(settings.syncToken)}" placeholder="github_pat_...">
    <label class="f">仓库</label>
    <input class="t" id="s-repo" value="${esc(settings.syncRepo)}">
    <div class="hint" id="syncAge" style="margin-top:8px"></div>
    <div class="hint" id="textsSync" style="margin-top:4px"></div>
    <div class="hint" id="bundleInfo" style="display:none"></div>
    ${settings.devicesBackfillError ? `<div class="hint" id="backfillErr" style="color:#b00">${esc(settings.devicesBackfillError)}</div>` : ''}
    <div class="row" style="margin-top:10px">
      <button class="btn primary" id="doSync">保存并立即同步</button>
    </div>

    <h2>网盘备份（大文件）</h2>
    <div class="hint">有原文件的书（PDF / 图片 / AZW3 / 漫画）会自动排队传到网盘（<b>差集</b>：云端有的不重传），
    换台设备在「书架」页底部能看到并下载回来（漫画下载后自动解包、阅读位置接上）。EPUB、DOCX 和网页长文只存章节、没有原文件字节，不自动传（阅读进度照常同步）。</div>
    <div class="hint" id="cloudStatus">正在检查…</div>
    <label class="f">百度网盘 AppKey</label>
    <input class="t" id="s-bapp" value="${esc(settings.baiduAppKey || '')}" placeholder="开放平台的应用 AppKey">
    <label class="f">百度网盘 SecretKey（只存在本机）</label>
    <input class="t" id="s-bsecret" type="password" value="${esc(settings.baiduSecret || '')}" placeholder="SecretKey">
    <div class="row" style="margin-top:8px">
      <button class="btn" id="baiduSave">保存凭据</button>
      <button class="btn" id="baiduAuth">授权</button>
      <button class="btn primary" id="cloudSync">同步云盘</button>
      <button class="btn" id="cloudRetry">重试失败项</button>
    </div>
    <div class="hint" id="cloudQueue">${esc(cloudStatText(settings.cloudStat))}</div>
    <div class="hint" id="cloudMsg"></div>
    <!-- 授权第二步：百度用 redirect_uri=oob，只把 code 显示在网页上，必须由人粘回来。
         不用 JS 对话框 —— App 的 WebChromeClient 没实现 onJsPrompt，这类调用是 no-op。 -->
    <div class="row" id="cloudCodeRow" style="display:none;margin-top:8px">
      <input class="t" id="s-cloudcode" style="flex:1 1 auto;min-width:0" placeholder="粘贴授权码 code">
      <button class="btn primary" id="cloudCodeOk">确定</button>
    </div>

    <h2>已掌握词表</h2>
    <div class="hint">共 <span id="knownCount">${Object.keys(known).length}</span> 条。复习稳（间隔≥21天且连续答对）会自动加入，答错自动移出；抓生词时会跳过这些。</div>
    <div class="row" style="margin-top:8px">
      <button class="btn ghost" id="toggleKnownList">展开已掌握列表</button>
      <button class="btn" id="clearKnown">清空词表</button>
    </div>
    <div id="knownList" style="display:none;margin-top:8px">${knownListHtml()}</div>

    <h2>进度与卡片库</h2>
    <div class="hint" id="learnerStatus">学习库迁移状态：检查中…</div>
    <div class="hint">导出含 progress / log / userCards / known / cardIndex 五项；导入先 dry-run 报新增/合并/跳过，执行前自动备份旧数据。</div>
    <div class="row" style="margin-top:8px">
      <button class="btn" id="exportProg">导出进度</button>
      <button class="btn" id="importProg">导入进度</button>
    </div>
    <input type="file" id="fileProg" accept="application/json" style="display:none">

    <h2>显示</h2>
    <div class="hint">加到主屏幕后是全屏运行（没有地址栏）。想让状态栏也收起来，用下面的全屏按钮。</div>
    <div class="row" style="margin-top:8px">
      <button class="btn" id="btnInstall">安装到主屏幕</button>
      <button class="btn" id="btnFull">全屏</button>
    </div>
    <div class="hint" id="installHint"></div>

    <h2>关于</h2>
    <div class="row" style="margin-bottom:8px"><button class="btn" id="checkUpdate">检查更新</button></div>
    <div class="row" style="margin-bottom:8px"><button class="btn" id="diagBtn">诊断（页面出问题时点这个）</button></div>
    <div class="row" style="margin-bottom:8px"><button class="btn ghost" id="ocrSelfTest">OCR 自检（原生）</button></div>
    <div class="hint" id="ocrSelfTestOut"></div>
    <div class="row" style="margin-bottom:8px">
      <button class="btn ghost" id="paddleNnapi">Paddle·NNAPI 自检</button>
      <button class="btn ghost" id="paddleXnn">Paddle·XNNPACK 自检</button>
    </div>
    <div class="hint" id="paddleSelfTestOut"></div>
    <div class="row" style="margin-bottom:8px">
      <a class="btn" href="demo.html" style="display:block;text-align:center;text-decoration:none;color:var(--text)">看「要点 → 题 → 重写」试验</a>
    </div>
    <div class="hint" id="nativeStatus">原生桥：检测中…</div>
    <div class="hint">构建 ${esc(BUILD)} · 内容包 ${esc(state.pack?.version || '-')}<br>
    共 ${state.pack?.courses?.length || 0} 门课。内容在电脑上生成后推到这里，手机刷新即更新。</div>
  `;
  $('#saveSettings').onclick = () => {
    settings.apiBase = $('#s-base').value.trim().replace(/\/$/, '');
    settings.model = $('#s-model').value.trim();
    settings.key = $('#s-key').value.trim();
    settings.radarLang = ($('#s-radar-lang') || {}).value || settings.radarLang;
    // 2026-11-27：这几项以前写成「新值 || 旧值」，把输入框删空也删不掉已存的密钥/地址。
    if ($('#s-bocha')) settings.searchKey = $('#s-bocha').value.trim();
    if ($('#s-vbase')) settings.visionBase = $('#s-vbase').value.trim() || 'https://api.siliconflow.cn/v1';
    if ($('#s-vmodel')) settings.visionModel = $('#s-vmodel').value.trim() || 'Qwen/Qwen3-VL-8B-Instruct';
    if ($('#s-vkey')) settings.visionKey = $('#s-vkey').value.trim();
    settings.syncToken = ($('#s-gh') || {}).value != null ? $('#s-gh').value.trim() : settings.syncToken;
    settings.syncRepo = (($('#s-repo') || {}).value || '').trim() || settings.syncRepo;
    // syncPerson 是旧字段（2026-11-30 起人 = people/currentPerson，id 分区），保存时不再从输入框改写
    settings.dailyNew = Math.max(0, Number($('#s-new').value) || 0);
    settings.autoGen = $('#s-autogen') ? $('#s-autogen').checked : true;
    settings.ctxMsgs = Math.max(0, Math.min(40, Number($('#s-ctx').value) || 0));
    if ($('#s-rate')) settings.ttsRate = Math.min(1.2, Math.max(0.5, Number($('#s-rate').value) || 0.9));
    saveJSON(LS.settings, settings);
    pushAiConfig();
    toast('设置已保存');
  };
  refreshNativeStatus();
  // 2026-12-03 诊断：设置页直接触发原生 OCR 零张量自检（不依赖打开 PDF/选择文件）。
  const ost = $('#ocrSelfTest');
  if (ost) ost.onclick = async () => {
    const out = $('#ocrSelfTestOut');
    const show = (s) => { if (out) out.textContent = s; console.log('selftest ' + s); };
    if (!nativePort()) { show('没有原生桥（浏览器环境）'); return; }
    ost.disabled = true;
    try {
      for (const sz of [{ w: 320, h: 320 }, { w: 1120, h: 1600 }]) {
        show('开始 ' + sz.w + 'x' + sz.h + ' …（可能要等一两分钟）');
        const t0 = Date.now();
        const r = await nativeCall('ocr.selftest', sz, 240000);
        show(sz.w + 'x' + sz.h + ' → ' + ((r && r.result) || '空') + '（' + (Date.now() - t0) + 'ms）');
      }
    } catch (e) {
      show('失败：' + ((e && e.message) || e));
    } finally {
      ost.disabled = false;
    }
  };
  // 2026-12-03（选项 1）：Paddle det 在非 CPU 后端（NNAPI/XNNPACK）上的自检。
  const paddleTest = (ep, btn) => async () => {
    const out = $('#paddleSelfTestOut');
    const show = (s) => { if (out) out.textContent = s; console.log('paddle selftest ' + s); };
    if (!nativePort()) { show('没有原生桥（浏览器环境）'); return; }
    btn.disabled = true;
    try {
      show(ep + ' 开始…（可能要等一两分钟）');
      const t0 = Date.now();
      const r = await nativeCall('ocr.paddleSelftest', { w: 1120, h: 1600, ep }, 300000);
      show(ep + ' → ' + ((r && r.result) || '空') + '（' + (Date.now() - t0) + 'ms）');
    } catch (e) {
      show(ep + ' 失败：' + ((e && e.message) || e));
    } finally {
      btn.disabled = false;
    }
  };
  const pn = $('#paddleNnapi');
  if (pn) pn.onclick = paddleTest('nnapi', pn);
  const px = $('#paddleXnn');
  if (px) px.onclick = paddleTest('xnnpack', px);
  // 同步年龄：2026-11-16 实测「同步静默停了 14 天没人知道」，所以这里必须显式写出来
  (function showSyncAge() {
    const el = $('#syncAge');
    if (!el) return;
    const last = Number(settings.syncLast) || 0;
    const ageD = last ? Math.floor((Date.now() - last) / 86400000) : -1;
    const stale = !last || ageD > 7;
    const when = last ? fmtWhen(last) : '从未成功同步';
    const ageTxt = !last ? '' : (ageD <= 0 ? '（今天）' : '（' + ageD + ' 天前）');
    // §1：书记录失败必须看得见 —— 整行红字 + 原因，不只靠一闪而过的 toast。
    // §7（2026-12-02）：整轮失败（settings.syncError）也必须变红。真机坏 token 时只有
    // 「上次失败：… 401」这行灰字，旁边还写着「上次同步 17:11（今天）」，看着像刚成功。
    const recErr = String(settings.syncRecordsError || '');
    const wholeErr = String(settings.syncError || '');
    const red = stale || !!recErr || !!wholeErr;
    el.style.color = red ? '#b00020' : '';
    // 时间行拆开：成功/失败各写一句，失败时不再让人以为「刚刚同步成功」。
    // §2（2026-12-02）：known 是「已掌握词表」，别再写成「生词 M 个」。
    el.textContent = (last ? '上次成功：' + when + ageTxt : '从未成功同步')
      + (wholeErr ? '；上次失败：' + wholeErr : '')
      + '；本机卡 ' + liveUserCards().length + ' 张 · 已掌握 ' + Object.keys(known).length + ' 条'
      + (stale ? ' —— 数据只在这台设备，换机或清缓存会丢' : '')
      + (recErr ? '；书记录同步失败：' + recErr : '');
  })();
  // §1.2 正文同步：失败原因常驻红字（别只 toast 一闪而过），成功给索引份数
  // §2：再补「还剩 M 份待上传」；先同步画出旧文案，别让异步把设置页短暂清空。
  (function showTextsSync() {
    const el = $('#textsSync');
    if (!el) return;
    const err = String(settings.textsError || '');
    const big = Object.values(texts || {}).filter((x) => x && x.tooBig === true).length;
    const paint = (remain) => {
      el.style.color = err ? '#b00020' : '';
      el.textContent = err ? ('正文同步失败：' + err)
        : '正文同步：本机索引 ' + Object.keys(texts || {}).length + ' 份'
          + (big ? '（其中 ' + big + ' 份超限未上传）' : '')
          + (remain ? '（还剩 ' + remain + ' 份待上传）' : '');
    };
    paint(0);
    textsRemaining().then(paint).catch(() => {});
  })();
  showBundleInfo();
  showLearnerStatus();
  const bi = $('#btnInstall');
  const ih = $('#installHint');
  if (bi && ih) {
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || window.matchMedia('(display-mode: fullscreen)').matches
      || navigator.standalone;
    if (standalone) {
      ih.textContent = '已经在独立窗口里运行了。';
      bi.style.display = 'none';
    } else if (installEvent) {
      ih.textContent = '点上面的按钮，浏览器会弹安装确认。';
      bi.onclick = async () => {
        const ev = installEvent;
        installEvent = null;
        ev.prompt();
        const r = await ev.userChoice;
        ih.textContent = r && r.outcome === 'accepted' ? '装好了，回桌面找「学习机」图标。' : '取消了安装。';
      };
    } else {
      bi.onclick = () => {
        ih.textContent = 'Edge：右下角「…」→ 添加到手机 → 安装。Chrome：右上角「⋮」→ 添加到主屏幕。';
      };
    }
  }
  const bf = $('#btnFull');
  if (bf) bf.onclick = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch (err) { toast('这个浏览器不支持全屏：' + err.message); }
  };

  const tst = $('#testSpeak');
  if (tst) tst.onclick = () => {
    settings.ctxMsgs = Math.max(0, Math.min(40, Number($('#s-ctx').value) || 0));
    if ($('#s-rate')) settings.ttsRate = Math.min(1.2, Math.max(0.5, Number($('#s-rate').value) || 0.9));
    speak('This is how it sounds. Tap any word to hear it again.');
  };
  const ds = $('#doSync');
  if (ds) ds.onclick = async () => {
    settings.syncToken = $('#s-gh').value.trim();
    settings.syncRepo = $('#s-repo').value.trim() || settings.syncRepo;
    saveJSON(LS.settings, settings);
    await syncNow();
    renderSettings();
  };
  const ss = $('#saveSync');
  if (ss) ss.onclick = () => {
    settings.syncToken = $('#s-gh').value.trim();
    settings.syncRepo = $('#s-repo').value.trim() || settings.syncRepo;
    saveJSON(LS.settings, settings);
    toast('已保存');
  };

  // 使用者：下拉切换 + 新增 + 重命名（P0-5，2026-11-30）
  // 切换 = switchPerson()：flush → 挡写 → 换 currentPerson → 换整套数据 → 重开库 → 重渲染
  const personSel = $('#s-person');
  if (personSel) personSel.onchange = async () => {
    const id = personSel.value;
    const ok = await switchPerson(id);
    $('#personMsg').textContent = ok
      ? '已切换到「' + ((settings.people || []).find((p) => p.id === id) || {}).name + '」'
      : '切换失败';
    if (ok) renderSettings();
  };
  // 新增/重命名：页面内联输入（不用 window.prompt —— Aegis WebView 不实现 onJsPrompt，
  // prompt() 直接返回 null，用户点了什么都发生不了。这是手机上的主路径。）
  let personEditMode = '';   // '' | 'add' | 'rename'
  const personNameEl = $('#personName');
  const personEditRow = $('#personEditRow');
  const personMsg = (t) => { const el = $('#personMsg'); if (el) el.textContent = t; };
  function closePersonEdit() {
    personEditMode = '';
    if (personEditRow) personEditRow.style.display = 'none';
    if (personNameEl) personNameEl.value = '';
  }
  function openPersonEdit(mode) {
    personEditMode = mode;
    if (!personNameEl || !personEditRow) return false;
    personNameEl.value = mode === 'rename' ? ((currentPerson() || {}).name || '') : '';
    personEditRow.style.display = '';
    personMsg(mode === 'rename'
      ? '只改显示名，id 和数据都不动；回车或点「确定」'
      : '输入显示名字（可中文）；回车或点「确定」后直接切过去');
    try { personNameEl.focus(); } catch { /* 无焦点也没关系，按钮还能点 */ }
    return true;
  }
  async function commitPersonEdit() {
    const name = String((personNameEl && personNameEl.value) || '').trim();
    if (!name) { personMsg('名字不能空着'); return false; }
    if (personEditMode === 'add') {
      const id = newPersonId(name);
      settings.people = [...(settings.people || []), { id, name }];
      try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
      const ok = await switchPerson(id);
      closePersonEdit();
      personMsg(ok ? '已创建并切换到「' + name + '」' : '创建失败');
      if (ok) renderSettings();
      return ok;
    }
    if (personEditMode === 'rename') {
      const cur = currentPerson();
      settings.people = (settings.people || []).map((p) => (p.id === cur.id ? { ...p, name } : p));
      try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
      closePersonEdit();
      renderSettings();
      toast('已改名（数据不动）');
      return true;
    }
    return false;
  }
  const personAdd = $('#personAdd');
  if (personAdd) personAdd.onclick = () => { openPersonEdit('add'); };
  const personRename = $('#personRename');
  if (personRename) personRename.onclick = () => { openPersonEdit('rename'); };
  const personOk = $('#personOk');
  if (personOk) personOk.onclick = () => { commitPersonEdit(); };
  const personCancel = $('#personCancel');
  if (personCancel) personCancel.onclick = () => { closePersonEdit(); personMsg(''); };
  if (personNameEl) personNameEl.onkeydown = (e) => {
    if (e && (e.key === 'Enter' || e.keyCode === 13)) {
      e.preventDefault();
      commitPersonEdit();
    } else if (e && e.key === 'Escape') {
      closePersonEdit();
    }
  };
  // 旧整库迁移失败后的手动重试（失败不写 familyDbCopiedAt，所以这里能真的再搬一次）
  const familyRetry = $('#familyRetry');
  if (familyRetry) familyRetry.onclick = async () => {
    familyRetry.disabled = true;
    let ok = false;
    try { ok = await migrateOldPersonDbs(); }
    catch (err) { state.learner.warn = '重试迁移失败：' + String((err && err.message) || err); }
    if (ok) { toast('旧数据已迁移完成，正在刷新…'); setTimeout(() => location.reload(), 400); }
    else { renderSettings(); toast('还是没成功，错误已显示在上方'); }
  };

  // 网盘：状态 / 凭据 / 授权 / 批量备份（批量层）
  const csEl = $('#cloudStatus');
  if (csEl) {
    if (!nativePort()) csEl.textContent = '浏览器模式：自动上传/下载要在 App 里做；这里的云端书库清单是只读的';
    else cloudStatus().then((st) => {
      // P2（2026-11-30）：App 预置了百度凭据时，本地两个输入框可以空着，直接授权/备份
      csEl.textContent = !st ? 'App 版本过旧（缺 cloud.* 桥命令）'
        : (st.configured ? '已授权 · 目录 ' + st.rootDir
          : (st.hasCredentials ? '已填凭据，还没授权'
            : (st.preset ? '已由 App 预置凭据（本地没填），可直接点「授权」或「同步云盘」'
              : '还没填 AppKey / SecretKey')));
    });
  }
  const bSave = $('#baiduSave');
  if (bSave) bSave.onclick = async () => {
    try {
      const a = $('#s-bapp').value.trim();
      const k = $('#s-bsecret').value.trim();
      if (!a || !k) return toast('AppKey 和 SecretKey 都要填');
      settings.baiduAppKey = a; settings.baiduSecret = k;
      saveJSON(LS.settings, settings);
      await coreCall('cloud.credentials', { appKey: a, secretKey: k }, 10000);
      toast('凭据已保存');
      renderSettings();
    } catch (e) { toast('保存失败：' + e.message); }
  };
  const bAuth = $('#baiduAuth');
  if (bAuth) bAuth.onclick = async () => {
    const msg = $('#cloudMsg');
    try {
      const url = await cloudAuthStart();
      const row = $('#cloudCodeRow');
      if (row) row.style.display = '';
      const codeEl = $('#s-cloudcode');
      if (msg) msg.textContent = '授权页已打开：把页面上那串 code 粘到下面，点「确定」（回车也行）。'
        + '页面打不开的话，手动打开这个链接：' + url;
      try { if (codeEl) codeEl.focus(); } catch { /* 无焦点不影响按钮 */ }
    } catch (e) {
      if (msg) msg.textContent = '取授权链接失败：' + e.message;
      toast('授权失败：' + e.message);
    }
  };
  // 授权第二步的提交：确定按钮与回车等价
  async function submitCloudCode() {
    const el = $('#s-cloudcode');
    const msg = $('#cloudMsg');
    const code = String((el && el.value) || '').trim();
    if (!code) { if (msg) msg.textContent = '先粘贴授权码，再点确定'; return null; }
    if (msg) msg.textContent = '正在用授权码换 token…';
    let r = null;
    try { r = await cloudAuthSubmit(code); }
    catch (e) { if (msg) msg.textContent = '授权失败：' + e.message; return null; }
    if (!r) { if (msg) msg.textContent = '授权没成功（App 版本过旧或缺凭据），检查后把 code 再试一次'; return null; }
    toast('授权成功');
    renderSettings();
    return r;
  }
  const cloudCodeOk = $('#cloudCodeOk');
  if (cloudCodeOk) cloudCodeOk.onclick = () => { submitCloudCode(); };
  const cloudCodeEl = $('#s-cloudcode');
  if (cloudCodeEl) cloudCodeEl.onkeydown = (e) => {
    if (e && (e.key === 'Enter' || e.keyCode === 13)) { e.preventDefault(); submitCloudCode(); }
  };
  const bBackup = $('#cloudSync');
  if (bBackup) bBackup.onclick = async () => {
    if (!nativePort()) return toast('同步云盘要在 App 里做');
    bBackup.disabled = true;
    try {
      // 先把「本机有、还没传」的材料全排进队列（差集由 worker 再算一遍），再立刻跑一轮
      const mats = await matAll();
      for (const m of mats) { try { await cloudEnqueue(m); } catch { /* 单份入队失败不拦整轮 */ } }
      await cloudSyncOnce({ msg: $('#cloudMsg') });
    } finally {
      bBackup.disabled = false;
    }
  };
  const bRetry = $('#cloudRetry');
  if (bRetry) bRetry.onclick = async () => {
    if (!nativePort()) return toast('同步云盘要在 App 里做');
    bRetry.disabled = true;
    try {
      // 手动重试：把 failed 的项放回队伍（tries 归零，否则一进来就被「已失败」挡掉）
      for (const it of await cloudqAll()) {
        if (!it.failed) continue;
        await cloudqPut({ ...it, failed: false, tries: 0, nextAt: 0 });
      }
      await cloudSyncOnce({ msg: $('#cloudMsg'), retryFailed: true });
    } finally {
      bRetry.disabled = false;
    }
  };
  refreshCloudQueueHint();
  const tkl = $('#toggleKnownList');
  if (tkl) tkl.onclick = () => {
    const box = $('#knownList');
    if (!box) return;
    const show = box.style.display === 'none';
    box.style.display = show ? '' : 'none';
    tkl.textContent = show ? '收起已掌握列表' : '展开已掌握列表';
  };
  const kl = $('#knownList');
  if (kl) kl.querySelectorAll('[data-known-remove]').forEach((b) => {
    b.onclick = () => {
      const w = b.dataset.knownRemove;
      if (!w) return;
      // unmarkKnown 已同时清本地 known + 原生 learner.unmarkKnown；不要自己重写一套。
      unmarkKnown(w);
      // 只删这一行 + 更新计数，绝不 renderSettings()（会丢设置页滚动位置）。
      const row = b.closest('[data-known-row]');
      if (row) row.remove();
      const countEl = $('#knownCount');
      if (countEl) countEl.textContent = String(Object.keys(known).length);
      const hint = $('#knownList .hint');
      if (!kl.querySelector('[data-known-row]')) kl.innerHTML = '<div class="hint">还没有标记过已掌握的词</div>';
      else if (hint && hint.textContent.indexOf('只显示') >= 0 && Object.keys(known).length <= 200) hint.remove();
      // 顶部 meta 也跟着变，但不重渲染整页
      const meta = view.querySelector('.meta span:last-child');
      if (meta && /已掌握/.test(meta.textContent)) {
        meta.textContent = '共 ' + allCards().length + ' 张 · 已掌握 ' + Object.keys(known).length;
      }
      toast('已移出「已掌握」');
    };
  });
  const ck = $('#clearKnown');
  if (ck) ck.onclick = () => {
    if (!Object.keys(known).length) return toast('本来就是空的');
    known = {}; saveJSON(LS.known, known); renderSettings(); toast('已清空');
  };
  const cu = $('#checkUpdate');
  if (cu) cu.onclick = async () => {
    try {
      // 清掉 SW 缓存 + 换一个版本参数重开：手机上「看到的是旧页面」时用这个
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      toast('已清理缓存，正在重新加载…');
      setTimeout(() => location.replace(location.pathname + '?v=' + Date.now()), 600);
    } catch (err) { toast('更新失败：' + err.message); }
  };
  const dg = $('#diagBtn');
  if (dg) dg.onclick = showDiag;
  $('#exportProg').onclick = async () => {
    let bundle;
    try { bundle = await exportBundleFull(); }
    catch (e) { bundle = exportBundle(); }   // 库打不开也至少导出内存全量
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `zenus-learner-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    // §10（2026-12-02）：**不能**点完就 revoke。App 的 DownloadHelper 是异步去 fetch 这个
    // blob URL 的（downloadBlobUrl 走 JS），立即释放 → 它取的时候 URL 已经失效，用户看到
    // 「下载链接无效」。留一分钟再放；页面可能已经跳走，所以 try 兜住。
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* 已释放 */ } }, 60000);
    // 顺带：点完得让人知道文件去哪了（WebView 的下载落在系统下载目录，桥回不了具体路径）
    toast('已导出 ' + a.download + '（已保存到系统下载目录）');
  };
  $('#importProg').onclick = () => $('#fileProg').click();
  $('#fileProg').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const plan = dryRunBundle(data);   // 先 dry-run；任何校验失败都停在导入前
      const ok = await inlineConfirm({
        title: `导入预览：新增 ${plan.added} / 合并 ${plan.merged} / 跳过 ${plan.skipped}。执行前会备份旧数据，继续？`,
        okText: '继续导入',
      });
      if (!ok) return;
      const r = await applyBundle(data, plan);
      toast(`导入完成：新增 ${r.added} / 合并 ${r.merged}；备份 ${r.backupKey}`);
      render();
    } catch (err) { toast('导入已拒绝，未改动数据：' + err.message); }
  };
}

// ── AI ────────────────────────────────────────────────
function aiReady() {
  // 原生已配置也算就绪：只在 App 弹窗里填过 key 的用户不该被网页一直拦着
  if (!settings.key && !nativeAiConfigured) { toast('先在「设置」里填 API Key'); return false; }
  return true;
}

async function streamChat(messages, onDelta) {
  const res = await fetch(`${settings.apiBase}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.key}` },
    body: JSON.stringify({ model: settings.model, messages, stream: true, temperature: 0.6 }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const payload = s.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        const j = JSON.parse(payload);
        const d = j.choices?.[0]?.delta?.content;
        if (d) onDelta(d);
      } catch { /* 半包丢弃 */ }
    }
  }
}

const SYS = '你是一位耐心的一对一老师，用简体中文回答。学生 40 多岁，在自学英语/日语/数学。'
  + '回答要短，先给结论再给一句原因；讲解题目时分 2-4 步；不要复述题目；不要客套。';

async function askAbout(card) {
  if (!aiReady() || state.busy) return;
  const q = `请讲讲这张卡：\n正面：${card.front}\n背面：${card.back}`
    + (card.explain ? `\n已有讲解：${card.explain}` : '')
    + '\n用两三句话说清楚为什么会这样，给一个能记住的诀窍。';
  state.tab = 'chat';
  render();
  await pushChat('user', q);
}

async function pushChat(role, content) {
  state.chat.push({ role, content });
  saveJSON(LS.chat, state.chat.slice(-60));
  renderChat();
  const box = $('#chatBox');
  if (box) box.scrollTop = box.scrollHeight;
  if (role === 'user') await reply();
}

async function reply() {
  if (!aiReady()) return;
  state.busy = true;
  const ctx = course()
    ? `当前课程：${course().title}。`
    : '';
  const msgs = [
    { role: 'system', content: SYS + ctx },
    ...state.chat.slice(-Math.max(0, Number(settings.ctxMsgs) || 0)).map(({ role, content }) => ({ role, content })),
  ];
  const bubble = document.createElement('div');
  bubble.className = 'msg ai';
  bubble.textContent = '…';
  $('#chatBox')?.appendChild(bubble);
  let acc = '';
  try {
    await streamChat(msgs, (d) => {
      acc += d;
      bubble.textContent = acc;
      const b = $('#chatBox'); if (b) b.scrollTop = b.scrollHeight;
    });
    state.chat.push({ role: 'assistant', content: acc });
    saveJSON(LS.chat, state.chat.slice(-60));
  } catch (err) {
    bubble.textContent = '出错了：' + err.message;
    bubble.classList.add('sys');
  } finally {
    state.busy = false;
  }
}

async function sendChat() {
  const el = $('#input');
  const text = el.value.trim();
  if (!text || state.busy) return;
  el.value = '';
  await pushChat('user', text);
}

// ── 测验：本地出题（不联网）+ AI 出题（可选）──────────
function shuffle(a) {
  const r = a.slice();
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}
function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function localQuiz(kind = 'mixed', n = 10) {
  const cards = allCards().filter((c) => c.front && c.back);
  if (cards.length < 4) return [];
  const qs = [];
  shuffle(cards).forEach((c, i) => {
    if (qs.length >= n) return;
    // 例句填空：句子来自卡片自带的 example；混合模式下约 4 成是填空
    const wantCloze = kind === 'cloze' || (kind === 'mixed' && i % 5 < 2);
    if (wantCloze && c.example && new RegExp(escRe(c.front), 'i').test(c.example)) {
      qs.push({
        type: 'cloze',
        q: c.example.replace(new RegExp(escRe(c.front), 'gi'), '____'),
        answer: c.front,
        hint: `提示：${c.back}`,
        explain: `${c.front} — ${c.back}`,
      });
      return;
    }
    if (kind === 'cloze') return;
    const toCn = i % 2 === 0;                       // 交替：看词选义 / 看义选词
    const answer = toCn ? c.back : c.front;
    const pool = shuffle(cards
      .filter((x) => x.id !== c.id)
      .map((x) => (toCn ? x.back : x.front))
      .filter((v) => v && v !== answer));
    const options = shuffle([answer, ...pool.slice(0, 3)]);
    if (options.length < 3) return;
    qs.push({
      type: 'mcq',
      q: toCn ? c.front : c.back,
      options,
      answer,
      explain: c.example ? `${c.example}${c.exampleCN ? '\n' + c.exampleCN : ''}` : '',
    });
  });
  return qs;
}

function startQuiz(qs) {
  if (!qs.length) { toast('这门课卡片太少，出不了题'); return; }
  state.quiz = { qs, idx: 0, right: 0, picked: null, revealed: false, typed: '' };
  renderQuiz();
}

function renderQuizTab() {
  if (state.quiz) return renderQuiz();
  const hasKey = !!settings.key;
  view.innerHTML = `<h2>${esc(course()?.title || '')} · ${allCards().length} 张</h2>
    ${hasKey ? `<div class="hint">AI 会按这门课的内容另编题，更贴近实际用法。</div>
    <div class="row" style="margin-top:12px"><button class="btn primary" id="qAi">✨ 让 AI 出 5 道新题</button></div>
    <h2>离线自测（不联网、不花钱）</h2>` : `<div class="hint">先在「设置」填 API Key，就能让 AI 按课程内容另编题；下面这些不联网也能用。</div>`}
    <div class="row" style="margin-top:12px"><button class="btn ${hasKey ? '' : 'primary'}" id="qMix">混合 10 题</button></div>
    <div class="row" style="margin-top:8px"><button class="btn" id="qMcq">只做选择题</button></div>
    <div class="row" style="margin-top:8px"><button class="btn" id="qCloze">只做例句填空</button></div>`;
  $('#qMix').onclick = () => startQuiz(localQuiz('mixed'));
  $('#qMcq').onclick = () => startQuiz(localQuiz('mcq'));
  $('#qCloze').onclick = () => startQuiz(localQuiz('cloze'));
  const aiBtn = $('#qAi');
  if (aiBtn) aiBtn.onclick = () => startAiQuiz();
}

async function startAiQuiz() {
  if (!aiReady() || state.busy) return;
  const cards = allCards();
  if (cards.length < 4) { toast('这门课卡片太少，先加点内容'); return; }
  state.busy = true;
  view.innerHTML = '<div class="empty">AI 正在出题…<div class="spin" style="margin:12px auto"></div></div>';
  const sample = shuffle(cards).slice(0, 15).map((c) => `- ${c.front} = ${c.back}`).join('\n');
  const prompt = `课程：${course().title}\n卡片：\n${sample}\n\n`
    + '出 5 道题，覆盖这些内容：3 道单选（4 个选项，只有 1 个正确），2 道填空（答案是词或短语）。\n'
    + '只返回 JSON，不要解释：{"questions":['
    + '{"type":"mcq","q":"题干","options":["A","B","C","D"],"answer":"正确选项原文","explain":"一句中文解释"},'
    + '{"type":"cloze","q":"含 ___ 的句子","answer":"答案","explain":"一句中文解释"}]}';
  const sys = '你是出题老师，只输出 JSON。';
  try {
    let content = await coreAsk('quiz', {
      system: sys, input: prompt, json: true, temperature: 0.8, context: { scope: 'study' },
    });
    if (!content) {
      const res = await fetch(`${settings.apiBase}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.key}` },
        body: JSON.stringify({
          model: settings.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: prompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.8,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      content = j.choices[0].message.content;
    }
    const data = JSON.parse(content);
    const qs = (data.questions || []).slice(0, 5);
    if (!qs.length) throw new Error('模型没给出题目');
    state.quiz = { qs, idx: 0, right: 0, picked: null, revealed: false, typed: '' };
    state.tab = 'quiz';
    renderQuiz();
  } catch (err) {
    toast('出题失败：' + err.message);
    state.tab = 'quiz'; state.quiz = null; render();
  } finally {
    state.busy = false;
  }
}

function renderQuiz() {
  const z = state.quiz;
  if (!z) { renderQuizTab(); return; }
  if (z.idx >= z.qs.length) {
    const pct = Math.round((z.right / z.qs.length) * 100);
    view.innerHTML = `<div class="empty">做完啦 🎉<br>
      <span class="sub">答对 ${z.right} / ${z.qs.length}（${pct}%）</span></div>
      <div class="row" style="margin-top:16px">
        <button class="btn primary" id="qAgain">再来一组</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn" id="qBack">挑别的题型</button>
      </div>`;
    $('#qAgain').onclick = () => startQuiz(localQuiz('mixed'));
    $('#qBack').onclick = () => { state.quiz = null; render(); };
    if (!z.done) {
      z.done = true;
      reviewLog.push({ id: 'quiz-' + Date.now(), r: pct >= 80 ? 'good' : 'again', ts: Date.now() });
      saveReviewLog();
    }
    return;
  }
  const q = z.qs[z.idx];
  const head = `<div class="meta"><span>第 ${z.idx + 1} / ${z.qs.length} 题</span>
    <span>答对 ${z.right}</span></div>`;
  let body = `<div class="front" style="font-size:19px">${esc(q.q)}</div>`;
  if (q.hint && !z.revealed) body += `<div class="sub">${esc(q.hint)}</div>`;

  if (q.type === 'mcq' && Array.isArray(q.options)) {
    body += `<div class="opts">${q.options.map((o, i) => {
      let cls = '';
      if (z.revealed) {
        if (o === q.answer) cls = 'right';
        else if (i === z.picked) cls = 'wrong';
      } else if (i === z.picked) cls = 'sel';
      return `<button data-i="${i}" class="${cls}">${esc(o)}</button>`;
    }).join('')}</div>`;
  } else {
    body += `<input class="t" id="clozeIn" placeholder="填答案" ${z.revealed ? 'disabled' : ''}
      value="${z.revealed ? esc(z.typed || '') : ''}">`;
  }

  if (z.revealed) {
    body += `<div class="back" style="margin-top:12px">答案：${esc(q.answer)}</div>`;
    if (q.explain) body += `<div class="explain">${esc(q.explain)}</div>`;
  }

  view.innerHTML = head + `<div class="card">${body}</div>` + (z.revealed
    ? '<div class="row" style="margin-top:12px"><button class="btn primary" id="qNext">下一题</button></div>'
    : q.type === 'cloze'
      ? '<div class="row" style="margin-top:12px"><button class="btn primary" id="qSubmit">提交</button></div>'
      : '');

  view.querySelectorAll('.opts button').forEach((b) => {
    b.onclick = () => {
      if (z.revealed) return;
      z.picked = Number(b.dataset.i);
      z.revealed = true;
      if (q.options[z.picked] === q.answer) z.right++;
      renderQuiz();
    };
  });
  const sub = $('#qSubmit');
  if (sub) {
    sub.onclick = () => {
      const v = ($('#clozeIn')?.value || '').trim();
      z.typed = v;
      z.revealed = true;
      const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9一-龥 ]/g, '').trim();
      if (norm(v) === norm(q.answer)) z.right++;
      renderQuiz();
    };
  }
  const next = $('#qNext');
  if (next) next.onclick = () => { z.idx++; z.picked = null; z.revealed = false; z.typed = ''; renderQuiz(); };
}

// ── 工具 ──────────────────────────────────────────────
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
function toast(msg) {
  const d = document.createElement('div');
  d.textContent = msg;
  d.style.cssText = 'position:fixed;left:50%;bottom:calc(72px + env(safe-area-inset-bottom,0px));'
    + 'transform:translateX(-50%);background:#2a2f3a;color:#fff;padding:10px 16px;border-radius:10px;'
    + 'font-size:14px;z-index:99;max-width:80vw;text-align:center';
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 2200);
}

// ── 通用页面内联对话框（2026-12-01，替掉 9 处 JS 对话框）──────────
// Aegis Browser 的 WebChromeClient 没 override onJsPrompt/onJsConfirm/onJsAlert：
// prompt() 回 null、confirm() 回 false、alert() 不显示 —— 手机上「点了没反应」，
// 而且不抛错、日志里也没有。所以凡是要问用户，一律走页面内联这一套。
// 挂在 document.body 而不是 #view：render()/renderSourceManager() 怎么写 innerHTML
// 都动不到它，不会留下「开着却点不动」的残影（任务单 §2.2）。
// DOM 契约（smoke 按这些 id 驱动）：#inlineDlg / #inlineDlgTitle / #inlineDlgInput
// （confirm 时不创建）/ #inlineDlgOk / #inlineDlgCancel / #inlineDlgErr。
let __inlineState = null;      // 单例：同时只准一个，开第二个把前一个按「取消」结算
let __inlineKeyHandler = null;

function __inlineTeardown() {
  if (__inlineKeyHandler) {
    document.removeEventListener('keydown', __inlineKeyHandler, true);
    __inlineKeyHandler = null;
  }
  const root = document.getElementById('inlineDlg');
  if (root) root.remove();
  const st = __inlineState;
  __inlineState = null;
  return st;
}

function __inlineOpen(opts, isAsk) {
  // 单例：前一个必须落地（否则 Promise 永远挂着），且按它自己的「取消」值结算
  if (__inlineState) {
    const prev = __inlineTeardown();
    if (prev && prev.finish) prev.finish(prev.cancelValue);
  }
  const o = opts || {};
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.id = 'inlineDlg';
    root.className = 'inline-dlg';
    root.innerHTML = '<div class="inline-card" role="dialog" aria-modal="true">'
      + '<div class="inline-title" id="inlineDlgTitle"></div>'
      + '<div class="inline-slot" id="inlineDlgSlot"></div>'
      + '<div class="hint" id="inlineDlgErr"></div>'
      + '<div class="row inline-btns">'
      + '<button class="btn ghost" id="inlineDlgCancel">取消</button>'
      + '<button class="btn primary" id="inlineDlgOk">确定</button>'
      + '</div></div>';
    document.body.appendChild(root);

    const titleEl = root.querySelector('#inlineDlgTitle');
    const errEl = root.querySelector('#inlineDlgErr');
    const okEl = root.querySelector('#inlineDlgOk');
    const cancelEl = root.querySelector('#inlineDlgCancel');
    titleEl.textContent = String(o.title || '');
    okEl.textContent = o.okText || '确定';
    cancelEl.textContent = o.cancelText || '取消';
    if (o.danger) okEl.classList.add('danger');   // 危险动作：警示色 + 默认焦点落在取消

    let input = null;
    if (isAsk) {
      input = document.createElement(o.multiline ? 'textarea' : 'input');
      input.id = 'inlineDlgInput';
      input.className = 'inline-input';
      if (!o.multiline && o.inputmode) input.setAttribute('inputmode', String(o.inputmode));
      if (o.multiline) { input.rows = 4; input.placeholder = '每行一项'; }
      input.value = o.value == null ? '' : String(o.value);
      root.querySelector('#inlineDlgSlot').appendChild(input);
    }

    const st = {
      cancelValue: isAsk ? null : false,   // 取消 ≠ 空串：书源变量清空是合法操作
      finish: null,
      multiline: !!o.multiline,
      validate: typeof o.validate === 'function' ? o.validate : null,
    };
    let done = false;
    st.finish = (v) => {
      if (done) return;
      done = true;
      __inlineTeardown();
      resolve(v);
    };
    __inlineState = st;

    const submit = () => {
      if (__inlineState !== st) return;
      const v = isAsk ? (input ? input.value : '') : true;
      if (st.validate) {
        let err = null;
        try { err = st.validate(v); } catch (e) { err = String(e && e.message || e); }
        if (err) {
          errEl.textContent = String(err);
          try { if (input) input.focus(); } catch { /* 焦点丢了也能点按钮 */ }
          return;                 // 校验失败：对话框不关，错误写在 #inlineDlgErr
        }
      }
      st.finish(v);
    };
    okEl.onclick = submit;
    cancelEl.onclick = () => st.finish(st.cancelValue);

    __inlineKeyHandler = (e) => {
      if (__inlineState !== st) return;
      if (e.key === 'Escape') { e.preventDefault(); st.finish(st.cancelValue); return; }
      if (e.key === 'Enter') {
        // 多行：普通回车换行；Ctrl/Cmd+Enter 才确定（跟聊天输入框一致）
        if (isAsk && st.multiline && !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        // 焦点在「取消」上（危险动作的默认焦点）：回车就是取消。
        // 不这么写的话，习惯性回车会把「清空书源」这类不可撤销动作直接确认掉（2026-12-01 审）。
        if (document.activeElement === cancelEl) { st.finish(st.cancelValue); return; }
        submit();
      }
    };
    document.addEventListener('keydown', __inlineKeyHandler, true);

    try {
      if (o.danger) cancelEl.focus();
      else if (input) { input.focus(); if (input.select) input.select(); }
      else okEl.focus();
    } catch { /* 无焦点也能点按钮 */ }
  });
}

/** 返回 Promise<string|null>；null = 取消，'' 是用户确定清空。 */
function inlineAsk(opts) { return __inlineOpen(opts, true); }
/** 返回 Promise<boolean>；true = 确定。 */
function inlineConfirm(opts) { return __inlineOpen(opts, false); }

// ── 跨设备同步（GitHub 私有仓，按设备分文件）──────────
// 每个设备只写 devices/<自己>.json，读取时合并 → 写操作永不冲突
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function deviceId() {
  if (!settings.syncDevice) {
    settings.syncDevice = 'dev-' + Math.random().toString(36).slice(2, 8);
    saveJSON(LS.settings, settings);
  }
  return settings.syncDevice;
}

function ghHeaders() {
  return {
    Authorization: 'Bearer ' + settings.syncToken,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function ghGet(path) {
  const apiBase = 'https://api.github.com/repos/' + settings.syncRepo;
  const r = await fetch(apiBase + '/contents/' + path,
    { headers: ghHeaders(), cache: 'no-store' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('读取失败 HTTP ' + r.status);
  const j = await r.json();
  // P3（2026-12-03）：>1MB 的文件 Contents 只回 encoding:'none' + content:''（sha 还在）。
  // 以前直接 r.json() 原样返回，回填与跨设备拉取都把空正文当「没内容」跳过 ——
  // 回填还照样写 devicesMigratedAt，从此永久不再读旧 devices/。
  if (j && !Array.isArray(j) && (j.encoding === 'none' || !j.content) && j.sha) {
    const b = await fetch(apiBase + '/git/blobs/' + j.sha,
      { headers: ghHeaders(), cache: 'no-store' });
    if (!b.ok) throw new Error('取回正文失败 HTTP ' + b.status);
    const bj = await b.json();
    if (!bj || !bj.content) throw new Error('取回正文失败：返回内容为空');
    return { ...j, content: bj.content, encoding: 'base64' };
  }
  return j;
}

async function ghPut(path, obj, sha) {
  const body = { message: 'sync ' + new Date().toISOString(), content: b64encode(JSON.stringify(obj)) };
  if (sha) body.sha = sha;
  const r = await fetch('https://api.github.com/repos/' + settings.syncRepo + '/contents/' + path, {
    method: 'PUT',
    headers: { ...ghHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('写入失败 HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return r.json();
}

async function localState() {
  // 学习者数据的本机快照（v3 起与记录同文件）。log 从 IDB 折回全量，不截断。
  return {
    progress,
    log: await idbLegacyLog(),
    known,
    knownDeleted,
    matDeleted,
    texts,                 // §1.1：正文索引随 learner 走同一份设备文件
    userCards,
    overrides: state.learner && state.learner.ready ? Object.values(state.learner.overrides || {}) : [],
    deleted: state.learner && state.learner.ready ? [...state.learner.deleted] : [],
  };
}

async function mergeState(remote) {
  let changed = 0;
  // 进度：取「复习次数更多 / 到期更晚」
  for (const [id, v] of Object.entries(remote.progress || {})) {
    const cur = progress[id];
    if (!cur || (v.reps || 0) > (cur.reps || 0) || (v.due || 0) > (cur.due || 0)) {
      progress[id] = v; changed++;
    }
  }
  // 复习流水：按 (id, ts) 求并集
  const seen = new Set(reviewLog.map((x) => x.id + '@' + x.ts));
  for (const e of remote.log || []) {
    if (!seen.has(e.id + '@' + e.ts)) { reviewLog.push(e); seen.add(e.id + '@' + e.ts); changed++; }
  }
  reviewLog.sort((a, b) => a.ts - b.ts);
  // P1b：不再截断；全量流水同步落到 IDB，导出时才不会漏
  // 已掌握：并集，取更新的时间戳
  for (const [k, v] of Object.entries(remote.known || {})) {
    const vt = Number(v && (v.ts || v.at)) || 0;          // markKnown 写 at、旧数据写 ts，两种都要认
    const kt = Number(known[k] && (known[k].ts || known[k].at)) || 0;
    if (!known[k] || vt > kt) { known[k] = v; changed++; }
  }
  // §2.1 生词删除墓碑（单调）：ts 取最大；墓碑 >= known.ts → 从 known 里删掉；
  // known.ts > 墓碑（明确更晚的重新标记）→ 丢墓碑。放在 known 合并之后，顺序有意义。
  for (const [w, ts] of Object.entries(remote.knownDeleted || {})) {
    const t = Number(ts) || 0;
    if (!knownDeleted[w] || t > Number(knownDeleted[w])) { knownDeleted[w] = t; changed++; }
  }
  for (const [w, ts] of Object.entries(knownDeleted)) {
    const t = Number(ts) || 0;
    const cur = known[w];
    const kt = Number(cur && (cur.ts || cur.at)) || 0;
    if (cur && kt > t) { delete knownDeleted[w]; changed++; }   // 重新标记胜
    else if (cur) { delete known[w]; changed++; }                // 删除胜，别复活
  }
  // §2.2 材料删除墓碑：ts 取最大，旧文件空字段冲不掉本机墓碑。
  for (const [id, ts] of Object.entries(remote.matDeleted || {})) {
    const t = Number(ts) || 0;
    if (!matDeleted[id] || t > Number(matDeleted[id])) { matDeleted[id] = t; changed++; }
  }
  // §1.1 正文索引：同一 docId 取 savedAt 新的；老设备没有 texts（缺字段）不会冲掉本机索引。
  // 过一遍 cleanTexts 把坏字段挡在外面；索引不单独存 LS，所以这里只改内存。
  const incomingTexts = (window.ZSync && typeof ZSync.cleanTexts === 'function')
    ? ZSync.cleanTexts(remote.texts) : (remote.texts || {});
  for (const [docId, e] of Object.entries(incomingTexts)) {
    const cur = texts[docId];
    if (!cur || (Number(e.savedAt) || 0) > (Number(cur.savedAt) || 0)) { texts[docId] = e; changed++; }
  }
  // 自己存的卡：交给 upsertCard 统一去重 + 字段合并（同词不同 id 会把进度并过来）
  for (const c of remote.userCards || []) {
    if (!c || !c.front) continue;
    const r = upsertCard(c);
    if (r.added) changed++;
    else if (r.reason === 'merged' && c.id && r.card) {
      if (await absorbProgress(c.id, r.card.id)) changed++;
    }
  }
  // 软删除墓碑：删过的卡在别的设备也不能复活
  // P1c：墓碑必须落 IDB cards.deletedAt，否则 loadLearnerMeta() 重建时卡会复活。
  if (state.learner && state.learner.ready && Array.isArray(remote.deleted)) {
    for (const id of remote.deleted) {
      if (!id) continue;
      if (!state.learner.deleted.has(id)) { state.learner.deleted.add(id); changed++; }
      // §1（2026-12-02）：别人删了的卡，内存里的自建卡也摘掉并计入 changed，
      // 否则最后 saveJSON(LS.userCards) 会把墓碑卡又写回去，计数继续虚高。
      const k = userCards.findIndex((c) => c && c.id === id);
      if (k >= 0) { userCards.splice(k, 1); changed++; }
      const prev = await idbGet('cards', id);
      await idbPut('cards', { ...(prev || {}), id,
                              deletedAt: prev && prev.deletedAt || Date.now(), updatedAt: Date.now() });
      delete state.learner.overrides[id];
    }
  }
  if (changed) {
    saveJSON(LS.progress, progress);
    saveReviewLog();
    saveJSON(LS.known, known);
    saveJSON(LS.knownDeleted, knownDeleted);
    saveJSON(LS.matDeleted, matDeleted);
    saveJSON(LS.userCards, userCards);
    if (state.learner && state.learner.ready) {
      persistLearnerSnapshot().catch(() => {});
      persistTextsIndex().catch(() => {});   // §1.1：正文索引跟着 learner 快照落盘
    }
    renderHeader();
  }
  return changed;
}

/**
 * 远端「改过的卡」（材料库里带 __override 的行）落回本机。
 * 只写 IDB + 内存 overrides；卡片本身的去重合并仍走 upsertCard（userCards 那条路）。
 * 墓碑单调：本机已删的卡不让远端旧数据复活。
 */
async function applyRemoteOverrides(list) {
  if (!state.learner || !state.learner.ready || !Array.isArray(list) || !list.length) return 0;
  let n = 0;
  for (const row of list) {
    if (!row || !row.id) continue;
    if (state.learner.deleted.has(row.id)) continue;
    const cur = state.learner.overrides[row.id];
    if (cur && (Number(cur.updatedAt) || 0) >= (Number(row.updatedAt) || 0)) continue;
    const prev = await idbGet('cards', row.id);
    if (prev && prev.deletedAt) continue;
    const next = { ...(prev || {}), ...row, id: row.id, __override: true };
    await idbPut('cards', next);
    state.learner.overrides[row.id] = next;
    n++;
  }
  return n;
}

// APK 里那份「断网兜底副本」的版本：老包没有 learn.bundle 命令时静默不显示。
// 它落后于线上会让断网用户悄悄用旧版 —— 设置页必须写出来（2026-11-16 实测落后 12 天）。
async function showBundleInfo() {
  const el = document.getElementById('bundleInfo');
  if (!el || !nativePort()) return;
  try {
    const b = await coreCall('learn.bundle', {}, 3000);
    if (!b || !b.build) return;
    const same = String(b.build) === String(BUILD);
    el.style.display = 'block';
    el.style.color = same ? '' : '#b00020';
    el.textContent = 'APK 内置离线副本：' + b.build
      + (b.commit ? ' @ ' + b.commit : '')
      + (same ? '（与当前线上一致）' : '（与当前 ' + BUILD + ' 不一致 —— 断网时会回到旧版）');
  } catch { /* 老包没有这个命令 */ }
}

async function syncNowImpl(opts) {
  const quiet = opts && opts.quiet;
  if (!settings.syncToken) {
    // P5：清空 token 后旧的 401 红字不能常驻（这一轮根本没发起请求）
    if (settings.syncError) {
      settings.syncError = '';
      try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    }
    if (!quiet) toast('先在设置里填 GitHub token');
    return null;
  }
  // §3：进一轮就把上一轮的防抖窗口清掉；pending 例外在 finally 里单独补排。
  clearTimeout(syncTimer); syncTimer = null; syncFirstAt = 0;
  syncApplying = true;
  try {
    if (!quiet) toast('同步中…');
    // P1（2026-11-30）：整包层目录 = <人id>/，与记录层（sync.js pathOf）同一目录。
    // 只列、只合并当前人的目录；推 '<id>/' + deviceId() + '.json'。
    const dir = personSafeName(currentPersonId()) || 'p-main';
    // 一次性回填：旧 devices/*.json（升级前的整包数据）合并进当前人目录，
    // 写 devicesMigratedAt 后不再读旧目录（旧文件留在云端不删）。
    // 只有「确实没有旧目录」（404 → null）或「整批都合并完了」才写标记；
    // 网络错误/401 抛出来 → 不写，下次同步重来（mergeState 幂等，重复合并不会错）。
    if (!settings.devicesMigratedAt) {
      let backfillOk = false;
      try {
        const old = await ghGet('devices');
        if (old === null) {
          backfillOk = true;                 // 旧目录不存在：没什么可搬，这就是「搬完了」
        } else if (Array.isArray(old)) {
          for (const f of old) {
            if (!f || !f.name || !f.name.endsWith('.json')) continue;
            const one = await ghGet('devices/' + f.name);
            // P3：取不到/空正文不再当「跳过」——以前照样写迁移标记，旧数据永久丢。
            if (!one || !one.content) throw new Error('旧文件 ' + f.name + ' 内容为空');
            await mergeState(JSON.parse(b64decode(one.content)));
          }
          backfillOk = true;
        } else {
          backfillOk = true;                 // 不是目录列表（devices 是个文件）：当没有旧目录
        }
      } catch (err) {
        settings.devicesBackfillError = '旧 devices/ 目录回填失败，下次同步会重试：' + String((err && err.message) || err);
        backfillOk = false;
      }
      if (backfillOk) {
        settings.devicesMigratedAt = Date.now();
        delete settings.devicesBackfillError;
      }
      try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    }
    // 1) 拉当前人目录下所有设备的文件并合并
    const listing = await ghGet(dir);
    let pulled = 0, files = 0;
    for (const f of (Array.isArray(listing) ? listing : [])) {
      if (!f.name.endsWith('.json') || f.name === deviceId() + '.json') continue;
      // P3：跨设备文件失败要留可见错误，别静默当成功（同步完成但数据没合并）
      try {
        const one = await ghGet(dir + '/' + f.name);
        if (!one || !one.content) throw new Error('云端文件为空');
        pulled += await mergeState(JSON.parse(b64decode(one.content)));
        files++;
      } catch (err) {
        settings.devicesBackfillError = '跨设备文件 ' + f.name + ' 拉取失败：' + errText(err);
      }
    }
    // 2) 推自己的文件 —— 只由记录层写一次（2026-12-01 v3）。
    //    这里以前还先 ghPut 一份整包 {progress,log,known,userCards}，紧接着被记录层
    //    覆盖成 {records,srs}，卡片/生词在设备间从来没活下来过。现在 learner 并进同一份。
    // 3) 记录级同步（A 批）：书 + 阅读位置 + 删除墓碑 + 学习者数据，一台设备一个文件。
    let rec = null;
    if (window.ZSync && window.ZConv) {
      try { rec = await syncRecords(); } catch (err) { rec = { error: err.message }; }
    }
    // §1.2 正文上传：紧随书记录之后，单条失败只进 textsError，不碰 rec/syncLast。
    if (window.ZSync) {
      try { await syncTexts(); }
      catch (err) {
        settings.textsError = '正文同步失败：' + errText(err);
        try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
      }
    }
    // §1（2026-12-01）：syncLast 收回注释本意 —— 只在整轮无 rec.error 时更新。
    // 旧代码无条件写它，quiet 自动同步不弹 toast，用户看到「刚刚同步」其实书记录没上去。
    const recErr = rec && rec.error ? String(rec.error) : '';
    if (!recErr) settings.syncLast = Date.now();
    settings.syncRecordsError = recErr;     // 有就写、成功就清空
    settings.syncError = '';                // 整轮失败的既有行为不动
    try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    if (!quiet) {
      toast('同步完成：合并 ' + files + ' 台设备，复习更新 ' + pulled + ' 条'
        + (!recErr ? '，书 ' + rec.books + ' 本（墓碑 ' + rec.tombstones + '）' : '')
        + (recErr ? '；书记录同步失败：' + recErr : '')
        + (settings.textsError ? '；正文上传失败：' + settings.textsError : ''));
    }
    return pulled;
  } catch (err) {
    settings.syncError = err.message || '同步失败';
    try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    if (!quiet) toast('同步失败：' + err.message);
    return null;
  } finally {
    // §1：每次跑完都记「尝试时间」，不论成败。回前台门控改看它，失败后 5 分钟内还能重试。
    settings.syncAttempt = Date.now();
    try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    syncApplying = false;
    // §3：applying 期间落下的写请求不能丢 —— 应用完远端 5 秒后补排一次。
    if (__syncPending) {
      const first = __syncPending;
      __syncPending = 0;
      syncFirstAt = first;
      clearTimeout(syncTimer);
      syncTimer = setTimeout(() => { syncTimer = null; scheduleSync(); }, 5000);
    }
  }
}

// §3（2026-12-01）：启动 / 回前台 / 手动按钮可能同时进 syncNow —— 单飞，
// 并发调用复用同一轮（同一个 Promise），别再靠 sha 兜底吃 409。
// 直接用 ZSync.singleFlight；sync.js 没加载时留个等价兜底，不让页面整体崩。
const syncNow = (window.ZSync && typeof window.ZSync.singleFlight === 'function')
  ? window.ZSync.singleFlight(syncNowImpl)
  : singleFlightFallback(syncNowImpl);
function singleFlightFallback(fn) {
  let cur = null;
  return function (...args) {
    if (cur) return cur;
    const p = Promise.resolve().then(() => fn.apply(this, args));
    cur = p;
    const clr = () => { if (cur === p) cur = null; };
    p.then(clr, clr);
    return p;
  };
}

// driver 抽象（P1 2026-11-30）：sync.js 里 githubDriver() = 原 ghTransport；
// oneDriveDriver() 未实现，调用即抛错 —— 绝不静默回落 GitHub。
function syncDriverFor() {
  if (settings.syncDriver === 'onedrive') return window.ZSync.oneDriveDriver();
  return window.ZSync.githubDriver({ token: settings.syncToken, repo: settings.syncRepo });
}

// 把本机的「书 + 位置 + 复习状态」整理成记录，交给 ZSync 合并，再把远端结果落回本机。
// 位置键 = documents 里的 key（材料 id），不是 docId —— 阅读位置一直按前者存。
async function syncRecords() {
  const docs = await ZConv.docAll();
  const records = {};
  // §2.2：墓碑只在 ts 严格新于记录的 updatedAt 时有效（更晚的重新上传能复活）。
  const tombNewer = (docId, updatedAt) => ZSync.matTombNewer(matDeleted, docId, updatedAt);
  for (const d of docs) {
    if (tombNewer(d.docId, d.updatedAt)) continue;
    const arc = await ZConv.arcCurrent(d.docId);
    const key = d.key || d.docId;
    records[d.docId] = ZSync.recordOf({ doc: d, archive: arc, position: readPositions[key], device: deviceId() });
  }
  // 云端书库（2026-11-30 P1）：有字节的材料也进记录层，带上 cloud 清单 ——
  // **不新增云端文件**，复用现有记录层，另一台设备靠它知道「这本云端有」+ 下载后该叫什么名字。
  let mats = [];
  try { mats = await matAll(); } catch { mats = []; }
  for (const m of mats) {
    if (!matHasBytes(m)) continue;
    const docId = (m.cloud && m.cloud.docId) || cloudDocId(m.id);
    const updatedAt = (m.cloud && m.cloud.uploadedAt) || m.savedAt || 0;
    if (tombNewer(docId, updatedAt)) continue;   // §2.2：删过的材料不再生成记录（不复活）
    records[docId] = ZSync.recordOf({
      doc: {
        docId, key: m.id, name: m.name || '', kind: m.kind || '',
        updatedAt: (m.cloud && m.cloud.uploadedAt) || m.savedAt || 0,
      },
      archive: null,
      position: readPositions[m.id],          // 材料的阅读位置键就是 name|大小
      device: deviceId(),
      cloud: m.cloud ? { ...m.cloud, docId, kind: m.kind || (m.cloud && m.cloud.kind) || '',
                         origName: m.cloud.origName || m.name } : null,
    });
  }
  // P1（2026-11-30）：复习状态（srs 表）纳入记录级同步。一张卡一条
  // {cardId, due, last_review, state, stability, difficulty, elapsed_days, scheduled_days,
  //  reps, lapses, learning_steps, updatedAt}；
  // drafts 不在 srs 表里，天然不同步；墓碑删掉的卡由 deletedCards 带去云端同删。
  const srsMap = {};
  const deletedIds = state.learner && state.learner.ready ? [...state.learner.deleted] : [];
  if (state.learner && state.learner.ready) {
    try {
      for (const row of await idbAll('srs')) {
        if (!row || !row.cardId) continue;
        srsMap[row.cardId] = {
          cardId: row.cardId, due: Number(row.due) || 0,
          // state / learning_steps / last_review 必须带上：否则本地没有这行的设备
          // 会拿到「半条」srs（状态退回 New、学习步丢失），到期第一天就重算。
          last_review: Number(row.last_review) || 0,
          state: Number(row.state) || 0,
          stability: Number(row.stability) || 0, difficulty: Number(row.difficulty) || 0,
          elapsed_days: Number(row.elapsed_days) || 0, scheduled_days: Number(row.scheduled_days) || 0,
          reps: Number(row.reps) || 0, lapses: Number(row.lapses) || 0,
          learning_steps: Number(row.learning_steps) || 0,
          updatedAt: Number(row.updatedAt) || 0,
        };
      }
    } catch { /* srs 读不到就只同步书 */ }
  }
  // v3（2026-12-01）：卡片/生词/进度与记录同一份文件。overrides 只带「改过的卡」，
  // pack 卡来自同一份 pack.json，不用逐张同步；墓碑一起带走。
  const learner = await localState();
  const r = await ZSync.syncNow({
    driver: syncDriverFor(),
    person: currentPersonId(),
    device: deviceId(),
    records,
    srs: srsMap,
    deletedCards: deletedIds,
    learner,
  });
  // 远端学习者数据落回本机：进度/流水/生词/自建卡/墓碑走既有 mergeState
  // （upsertCard 去重 + absorbProgress 不重复实现），改过的 pack 卡单独落 IDB。
  if (r.state && r.state.learner) {
    await mergeState(r.state.learner);
    await applyRemoteOverrides(r.state.learner.overrides);
  }
  let moved = 0;
  for (const [docId, rec] of Object.entries(r.state.records || {})) {
    if (rec.deleted) {
      await ZConv.markDocDeleted(docId);          // 墓碑：本地也标删，别下次又推上去
      continue;
    }
    const key = rec.key || docId;
    const cur = readPositions[key];
    if (rec.position && (!cur || (rec.position.at || 0) > (cur.at || 0))) {
      readPositions[key] = { ...(cur || {}), ...rec.position };
      moved++;
    }
  }
  if (moved) saveJSON(LS.readpos, readPositions);
  // 云端书库 = 记录里 cloud 有、本机材料库没有的（P1-6）。存本地清单，材料页直接渲染，
  // 不为了列表再连一次网；下载完就从清单里摘掉。
  // §2.2：墓碑 id 不进云端书库；墓碑 ts 比云端记录的 updatedAt 新才算有效。
  // 用 sync.js 的纯函数，合并在 sync-test 里按两台设备交替验证。
  // 注意别实现成「删云端文件」——这里只从本机清单里摘掉，字节和云端原件都不动。
  const cloudOnly = ZSync.cloudOnlyOf(r.state.records, mats.map((m) => m.id), matDeleted)
    // §1.3：无原文件正文也进云端书库（索引在 learner.texts，字节在 <人>/texts/）。
    // 两类行共存：百度行 type 缺省（网盘文件），正文行 type='text'。
    .concat(ZSync.textOnlyOf(texts, mats.map((m) => m.id), matDeleted));
  saveJSON(LS.cloudOnly, cloudOnly);
  // 远端 srs 落回本机：updatedAt 新者胜；卡被墓碑删掉时同删 srs。
  if (state.learner && state.learner.ready && r.state && r.state.srs) {
    const remoteDeleted = new Set(r.state.deletedCards || []);
    try {
      for (const [cardId, e] of Object.entries(r.state.srs)) {
        if (!e || remoteDeleted.has(cardId)) continue;
        const local = await idbGet('srs', cardId);
        if (local && (Number(local.updatedAt) || 0) >= (Number(e.updatedAt) || 0)) continue;
        await idbPut('srs', {
          ...(local || {}),
          cardId,
          due: Number(e.due) || 0, stability: Number(e.stability) || 0,
          difficulty: Number(e.difficulty) || 0, elapsed_days: Number(e.elapsed_days) || 0,
          scheduled_days: Number(e.scheduled_days) || 0, reps: Number(e.reps) || 0,
          lapses: Number(e.lapses) || 0, updatedAt: Number(e.updatedAt) || Date.now(),
          // 三个字段缺了就退回 New/丢学习步（建议 5）：远端没带时才用本地的，别覆盖成 0
          last_review: e.last_review != null ? (Number(e.last_review) || 0) : Number((local || {}).last_review) || 0,
          state: e.state != null ? (Number(e.state) || 0) : Number((local || {}).state) || 0,
          learning_steps: e.learning_steps != null ? (Number(e.learning_steps) || 0) : Number((local || {}).learning_steps) || 0,
          version: 'FSRS-6',
        });
      }
      for (const cardId of remoteDeleted) {
        if (await idbGet('srs', cardId)) await idbDelete('srs', cardId);
      }
    } catch (err) { state.learner.warn = '复习状态同步落库失败：' + String(err && err.message || err); }
  }
  return { books: Object.keys(r.state.records || {}).length, tombstones: (r.tombstones || []).length, moved };
}

// ── 正文同步 · 上传（2026-12-01 第二单 §1.2）──────────────────
// 无原文件的材料（EPUB/DOCX/网页长文只有 chapters）百度通道不传，换设备就看不到。
// 这里走 GitHub 通道按 docId 上传章节 JSON；**不传原始字节、不动百度队列**。
const TEXT_MAX = 2 * 1024 * 1024;   // 单份正文 JSON 串长度上限（字符）
const TEXT_UPLOAD_PER_RUN = 8;      // 2026-12-01 polish §2：每轮最多上传份数（顺序上传，书多别拖死一轮）

/** §2 设置页用：有正文、无原文件、未超限、索引 savedAt/size 不一致的份数。 */
async function textsRemaining() {
  let mats = [];
  try { mats = await matAll(); } catch { return 0; }
  if (!window.ZSync) return 0;
  let n = 0;
  for (const m of mats) {
    if (!m || m.tooBig || !Array.isArray(m.chapters) || !m.chapters.length) continue;
    if (m.blob || m.images) continue;
    const docId = (m.cloud && m.cloud.docId) || cloudDocId(m.id);
    if (!docId || ZSync.matTombNewer(matDeleted, docId, Number(m.savedAt) || 0)) continue;
    const savedAt = Number(m.savedAt) || 0;
    const payload = { docId, key: m.id, name: m.name || '', kind: m.kind || '',
                      savedAt, chapters: m.chapters };
    const size = JSON.stringify(payload).length;
    if (size > TEXT_MAX) continue;               // 超限不是「待上传」，与索引里的 tooBig 对齐
    const cur = texts[docId];
    if (!cur || Number(cur.savedAt) !== savedAt || Number(cur.size) !== size) n++;
  }
  return n;
}

async function syncTexts() {
  const me = currentPersonId(), ep = personEpoch;
  let mats = [];
  try { mats = await matAll(); }
  catch (err) {
    settings.textsError = '读本机材料失败：' + errText(err);
    try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
    return { uploaded: 0, tooBig: 0, errors: [settings.textsError] };
  }
  const driver = syncDriverFor();
  const dir = ZSync.dirOf(me);
  const errs = [];
  let uploaded = 0, tooBig = 0;
  for (const m of mats) {
    if (!m || m.tooBig || !Array.isArray(m.chapters) || !m.chapters.length) continue;
    if (m.blob || m.images) continue;                    // 带原文件/图片的材料走百度通道，不塞正文文件
    const docId = (m.cloud && m.cloud.docId) || cloudDocId(m.id);
    if (!docId) continue;
    // 删除跨设备：墓碑压住的正文不再重传（旧代码只有书记录墓碑，正文会复活）
    if (ZSync.matTombNewer(matDeleted, docId, Number(m.savedAt) || 0)) continue;
    const savedAt = Number(m.savedAt) || 0;
    const payload = { docId, key: m.id, name: m.name || '', kind: m.kind || '',
                      savedAt, chapters: m.chapters };
    const json = JSON.stringify(payload);
    const size = json.length;
    // 超限：只写索引，云端没有字节可拉 —— 不上传、也不进「拉取正文」列表
    if (size > TEXT_MAX) {
      texts[docId] = { name: payload.name, kind: payload.kind, key: m.id,
                       size, savedAt, tooBig: true };
      tooBig++;
      continue;
    }
    // 幂等：索引里 savedAt/size 都一样就不发 put（顺序上传，GitHub 有频控）
    const cur = texts[docId];
    if (cur && !cur.tooBig && Number(cur.savedAt) === savedAt && Number(cur.size) === size) continue;
    // §2：一轮最多 8 份（失败也算一次尝试，免得 50 条全错时把 GitHub 打满）。
    // 放在幂等/超限之后：没变的书不占名额；本轮已传的不回滚，下一轮从没传的继续。
    if (uploaded + errs.length >= TEXT_UPLOAD_PER_RUN) break;
    if (currentPersonId() !== me || personEpoch !== ep) break;   // 切人了：别把 A 的正文写进 B 的目录
    try {
      const path = dir + '/texts/' + ZSync.safeName(docId) + '.json';
      const old = await driver.get(path, { metaOnly: true });  // P2：只要 sha，别把 >1MB 正文拉回来
      await driver.put(path, json, old && old.sha);
      texts[docId] = { name: payload.name, kind: payload.kind, key: m.id, size, savedAt };
      uploaded++;
    } catch (err) {
      // 单条失败不拖累其他条，也不拖累书记录同步 —— 只记原因，下一轮重试
      errs.push((m.name || docId) + '：' + errText(err));   // §2：人读得懂的书名，不要 docId 前缀
    }
  }
  settings.textsError = errs.join('；');                  // 成功（含一条都不用传）即清空
  try { saveJSON(LS.settings, settings); } catch { /* ignore */ }
  await persistTextsIndex();   // 索引落 learner 快照：重启后不发同步也在，云端书库能列出来
  return { uploaded, tooBig, errors: errs };
}

let syncTimer = null;
let syncApplying = false;      // 正在把远端数据落回本机：此时不直接排（否则会推拉互踢），改成记 pending
let __syncPending = 0;         // §3：applying 期间写请求的时间戳（第一次那个）；应用完补排
let syncFirstAt = 0;           // §3：当前防抖窗口的起点
const SYNC_WAIT_MS = 60000;
const SYNC_MAX_WAIT_MS = 180000;
function scheduleSync() {
  if (!settings.syncToken) return;
  if (syncApplying) {
    // §3：不丢排 —— 只记第一次 pending 时刻，syncNow finally 里应用完 5s 补排。
    if (!__syncPending) __syncPending = Date.now();
    return;
  }
  const now = Date.now();
  if (!syncFirstAt) syncFirstAt = now;
  clearTimeout(syncTimer);
  const delay = (window.ZSync && typeof window.ZSync.debounceDelay === 'function')
    ? window.ZSync.debounceDelay(syncFirstAt, now, { wait: SYNC_WAIT_MS, maxWait: SYNC_MAX_WAIT_MS })
    : (now - syncFirstAt >= SYNC_MAX_WAIT_MS ? 0 : SYNC_WAIT_MS);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncFirstAt = 0;
    syncNow({ quiet: true });
  }, delay);
}


// ── 阅读器（pdf.js，本地解析，文件不上传）────────────
const RDR = {
  pdf: null, page: 1, total: 0, name: '', scale: 1, rendering: false,
  kind: null, book: null, ch: 0, urls: [], assets: {}, toolsVisible: false,
  paged: true, pageIdx: 0, pages: 1, pdfScroll: false, spread: false, outline: null,
};

const scriptOnce = {};
function loadScript(src) {
  if (scriptOnce[src]) return scriptOnce[src];           // 并发/重复调用共用一次加载
  scriptOnce[src] = new Promise((res, rej) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => res();
    el.onerror = () => { delete scriptOnce[src]; el.remove(); rej(new Error('加载失败 ' + src)); };
    document.head.appendChild(el);
  }).catch((e) => { delete scriptOnce[src]; throw e; });
  return scriptOnce[src];
}

// 关键：脚本「加载完了」不等于「全局变量挂上了」（缓存里存过坏响应时，
// onload 照样触发，但 window.JSZip 是 undefined —— 2026-10-29 用户手机上就报这个）。
// 所以加载后必须验全局，失败就用带版本号的 URL 再取一次（绕开坏缓存）。
async function ensureLib(url, globalName) {
  if (window[globalName]) return window[globalName];
  for (let attempt = 0; attempt < 2; attempt++) {
    const src = attempt === 0 ? url : url + '?v=' + encodeURIComponent(BUILD);
    try { await loadScript(src); } catch (err) { if (attempt === 1) throw new Error('取不到 ' + url + '（' + err.message + '）'); }
    if (window[globalName]) return window[globalName];
  }
  throw new Error(globalName + ' 没加载成功，请再点一次「选择文件」');
}

async function ensurePdfJs() {
  await ensureLib('vendor/pdf.min.js', 'pdfjsLib');
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
}

// 文件选择器：**每次点都换一个全新的 input 节点**再 click()。
// 2026-11-26 用户实测：在选择框里点过文件夹、取消之后，同一个 input 再 click() 弹不出框
// （Edge 应用窗 / 部分 WebView 都这样）。换节点等于把「出过一次框」的状态清零；
// value 也一起清掉，否则「上次选过的那份再选一次」不触发 change。
// 百度通道的远端文件名 = `m` + 16 位十六进制 + 扩展名（就是 cloudDocId，见 cloudDocId()）。
// 电脑手动从网盘下回来的就是这个哈希名，直接导入 → key 变 `m7f5d8d306fc7a460.pdf|1234`，
// 跟同步记录里的 `原名|大小` 对不上，阅读位置接不上（2026-12-02 真机）。
const HASH_FILE_RE = /^m[0-9a-f]{16}\.[A-Za-z0-9]{1,8}$/;

/**
 * §4（2026-12-02）：导入时把哈希文件名还原成原名。
 * 在本机已有的云端记录里找同名的那个（cloudOnlyList 里 `fileName` 就是 cloud.name、
 * `name` 就是 cloud.origName），命中就用原名当材料名 —— key 随之变 `原名|大小`，位置自然接上。
 * 认不出（无记录、大小不符、普通文件名）一律原样返回，行为跟以前完全一致。
 */
function restoreOrigName(f) {
  const name = String((f && f.name) || '');
  if (!HASH_FILE_RE.test(name)) return f;
  let orig = '';
  try {
    const cands = cloudOnlyList().filter((x) => x && x.fileName === name);
    // 大小也对上更稳（同名不同大小说明是另一份，别乱改名）；记录里没大小就只按名字认
    const hit = cands.find((x) => !x.size || !f.size || Number(x.size) === Number(f.size));
    orig = String((hit && hit.name) || '');
  } catch { orig = ''; }
  if (!orig || orig === name) return f;
  // File.name 只读：包一层同字节的新 File，后面所有分支（含 docKey）都按原名走
  try {
    return new File([f], orig, { type: f.type || '', lastModified: f.lastModified || Date.now() });
  } catch { return f; }
}

function bindFileInput(inp) {
  inp.onchange = (ev) => {
    const el = ev.target;
    Promise.resolve().then(() => openBookFile(ev)).finally(() => { try { el.value = ''; } catch (e) {} });
  };
}
function openFilePicker() {
  const old = document.getElementById('pdfFile');
  if (!old || !old.parentNode) return false;
  const inp = old.cloneNode(false);      // 只带属性（id/accept/style），不带 value 与已绑事件
  inp.value = '';
  bindFileInput(inp);
  old.parentNode.replaceChild(inp, old);
  inp.click();
  return true;
}

async function openBookFile(ev) {
  const raw = ev.target.files && ev.target.files[0];
  if (!raw) return;
  // §4：从网盘下回来的哈希文件名先还原成原名（认不出就原样，行为不变）
  const f = restoreOrigName(raw);
  // 2026-11-26：选到的是**文件夹**（没有扩展名、大小为 0、没有 MIME）→ 明确提示，留在选择页。
  // 以前会一路落到 openPdfFile，变成「打不开这个 PDF」且没有返回按钮，看着像「选择文件坏了」。
  if (!f.size && !f.type && !/\.[A-Za-z0-9]{1,6}$/.test(f.name || '')) {
    toast('这是文件夹，要选具体的文件（PDF / EPUB / TXT …）');
    renderReader();
    return;
  }
  const name = f.name.toLowerCase();
  // 2026-11-27 AZW3/MOBI：Kindle 书不能被 pdf.js 打开（以前落到 PDF 分支 = 错误页）
  if (/\.(azw3|azw|mobi|kf8)$/i.test(name)) return openKindleBook(f);
  if (name.endsWith('.epub')) return openEpubBook(f);
  if (name.endsWith('.docx')) return openDocxBook(f);
  if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) return openImageFile(f);
  if (name.endsWith('.txt') || name.endsWith('.md')) return openTextBook(f);
  return openPdfFile(f);
}

async function openTextBook(f) {
  resetBook();
  const txt = decodeText(await f.arrayBuffer());
  RDR.pdf = null;
  if (/\.md$/i.test(f.name)) {
    RDR.kind = 'md';
    RDR.book = { name: f.name, chapters: mdChapters(txt) };
  } else {
    RDR.kind = 'text';
    RDR.book = { name: f.name, chapters: chunkText(txt, 6000) };
  }
  RDR.key = docKey(f);
  RDR.ch = 0;
  const ratio = applyReadPos();
  renderReader();
  if (ratio) requestAnimationFrame(() => scrollToRatio(ratio));
}

// Markdown：按一级标题切章（没有 h1 退到 h1/h2，再没有就按长度切）；每章渲染成 HTML
function mdChapters(txt, size = 6000) {
  const t = String(txt).replace(/\r\n?/g, '\n');
  // 先按一级标题切（一篇笔记一章）；没有 h1 再退到 h1/h2；都没有就按长度切
  let sections = t.split(/\n(?=#[ \t])/).map((x) => x.trim()).filter(Boolean);
  if (sections.length <= 1) sections = t.split(/\n(?=#{1,2}[ \t])/).map((x) => x.trim()).filter(Boolean);
  if (sections.length <= 1) sections = chunkText(t, size).map((c) => c.text);
  const chapters = [];
  for (const sec of sections) {
    const head = /^#{1,2}[ \t]+(.+)$/m.exec(sec);
    const pieces = sec.length > size * 1.5 ? chunkText(sec, size).map((c) => c.text) : [sec];
    for (const piece of pieces) {
      const html = mdToHtml(piece);
      chapters.push({
        title: head ? head[1].trim().slice(0, 40) : ('第 ' + (chapters.length + 1) + ' 节'),
        text: htmlToText(html),
        html: html,
      });
    }
  }
  return chapters.length ? chapters
    : chunkText(t, size).map((c) => ({ title: c.title, text: c.text, html: mdToHtml(c.text) }));
}

// 只做「读得下去」所需的那一层 Markdown：标题/段落/列表/引用/代码/强调/分隔线。
// 链接和图片只留文字——离线取词场景里点不动也加载不了。
function mdToHtml(md) {
  const fences = [];
  let s = String(md).replace(/\r\n?/g, '\n').replace(/```[^\n]*\n([\s\S]*?)```/g, (m, code) => {
    fences.push(code.replace(/\n$/, ''));
    return '\u0000F' + (fences.length - 1) + '\u0000';
  });

  const inline = (t) => {
    let x = esc(t);
    x = x.replace(/`([^`]+)`/g, '<code>$1</code>');
    x = x.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)[^)]*\)/g,
      '<img src="$2" alt="$1" referrerpolicy="no-referrer" loading="lazy">');
    x = x.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    x = x.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    x = x.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    x = x.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    x = x.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<em>$2</em>');
    return x;
  };

  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push('</' + list + '>'); list = null; } };
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\u0000F(\d+)\u0000\s*$/.exec(line.trim());
    if (fence) { closeList(); out.push('<pre><code>' + esc(fences[+fence[1]]) + '</code></pre>'); continue; }
    if (!line.trim()) { closeList(); continue; }

    const h = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (h) {
      closeList();
      const n = Math.min(6, h[1].length);
      out.push('<h' + n + '>' + inline(h[2]) + '</h' + n + '>');
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeList(); out.push('<hr>'); continue; }

    if (/^\s*>/.test(line)) {
      closeList();
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      i--;
      out.push('<blockquote>' + inline(buf.join(' ')) + '</blockquote>');
      continue;
    }

    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      const want = ul ? 'ul' : 'ol';
      if (list !== want) { closeList(); out.push('<' + want + '>'); list = want; }
      out.push('<li>' + inline((ul || ol)[1]) + '</li>');
      continue;
    }

    closeList();
    out.push('<p>' + inline(line) + '</p>');   // md 一行一段（中文笔记几乎都是这么写的）
  }
  closeList();
  return out.join('\n');
}

// 纯文本解码：UTF-8 失败就按 GB18030 再试（中文 txt 小说大量是 GBK），UTF-16 靠 BOM
function decodeText(buf) {
  const b = new Uint8Array(buf);
  if (b.length > 1 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (b.length > 1 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    try { return new TextDecoder('gb18030').decode(buf); } catch { /* 老浏览器没有 */ }
    return new TextDecoder('utf-8').decode(buf);
  }
}

// 按段落把纯文本切成「章」：空行分段；没有空行的（txt 小说常见）按行分段；超长段硬切
function chunkText(txt, size) {
  const t = String(txt).replace(/\r\n?/g, '\n').replace(/ /g, ' ');
  let paras = t.split(/\n[ \t]*\n/).map((x) => x.trim()).filter(Boolean);
  if (paras.length <= 2) paras = t.split('\n').map((x) => x.trim()).filter(Boolean);

  const chapters = [];
  let cur = [];
  let len = 0;
  const flush = () => { if (cur.length) { chapters.push(cur); cur = []; len = 0; } };
  for (let p of paras) {
    while (p.length > size) {          // 一整块没有分段的超长文本
      flush();
      chapters.push([p.slice(0, size)]);
      p = p.slice(size);
    }
    if (len + p.length > size) flush();
    cur.push(p);
    len += p.length;
  }
  flush();
  return chapters.map((ps, i) => {
    const head = ps[0].split('\n')[0].trim();
    const title = head && head.length <= 30 ? head : '第 ' + (i + 1) + ' 段';
    return { title: title, text: ps.join('\n\n') };
  });
}

async function openEpubBook(f) {
  view.innerHTML = '<div class="empty">正在解析 EPUB…</div>';
  try {
    await ensureJSZip();
    resetBook();
    const zip = await JSZip.loadAsync(await f.arrayBuffer());
    const chapters = await parseEpub(zip);
    if (!chapters.length) throw new Error('没找到可读的章节');
    RDR.kind = 'epub';
    RDR.pdf = null;
    RDR.book = { name: f.name, chapters: chapters };
    RDR.key = docKey(f);
    RDR.ch = firstReadableChapter(chapters);
    const ratio = applyReadPos();
    renderReader();
    if (ratio) requestAnimationFrame(() => scrollToRatio(ratio));
  } catch (err) {
    view.innerHTML = '<div class="empty">打不开这个 EPUB<br><span class="sub">' + esc(err.message) + '</span></div>';
  }
}

// AZW3/MOBI：spine → 章节数组。TOC 项（可能嵌套）用 resolveHref 对齐 spine；
// 对不上的章用「第 N 章」兜底，绝不把目录条错位挂到别章。抽成纯函数便于 smoke 断言。
function kindleChapters(spine, toc, resolveHref, loadChapter) {
  const byId = new Map();
  const walk = (items) => (items || []).forEach((it) => {
    if (!it || !it.href) return;
    let r = null;
    try { r = resolveHref(it.href); } catch (e) { r = null; }
    if (r && r.id != null && !byId.has(String(r.id))) byId.set(String(r.id), it.label || '');
    if (it.children && it.children.length) walk(it.children);
  });
  walk(toc);
  return (spine || []).map((s, i) => {
    let c = null;
    try { c = loadChapter(s.id); } catch (e) { c = null; }
    return {
      title: byId.get(String(s.id)) || ('第 ' + (i + 1) + ' 章'),
      html: (c && c.html) || '',
    };
  });
}

// 目录条：只要顶层 10 条（样本书 getToc() 顶层 10 条，子项属于章内小节）。
// 每条用 resolveHref 对齐 spine 下标，点「版权信息」就跳到对应章。
function kindleToc(toc, resolveHref, spine) {
  return (toc || []).filter((t) => t && t.href).map((t) => {
    let r = null;
    try { r = resolveHref(t.href); } catch (e) { r = null; }
    const id = r && r.id != null ? String(r.id) : '';
    const at = (spine || []).findIndex((s) => String(s.id) === id);
    return { label: t.label || '', ch: at >= 0 ? at : 0 };
  });
}

async function openKindleBook(f) {
  view.innerHTML = '<div class="empty">正在解析 AZW3/MOBI…</div>';
  const t0 = (window.performance && performance.now) ? performance.now() : Date.now();
  let book = null;
  try {
    let mod;
    try {
      mod = await import('./vendor/mobi-parser.mjs');
    } catch (e) {
      throw new Error('读 Kindle 的组件没打进离线包：' + ((e && e.message) || e));
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    try {
      book = await mod.initKf8File(bytes);
    } catch (e1) {
      try {
        book = await mod.initMobiFile(bytes);
      } catch (e2) {
        throw new Error('不是可识别的 AZW3/MOBI：' + ((e2 && e2.message) || e2));
      }
    }
    const spine = book.getSpine() || [];
    if (!spine.length) throw new Error('没找到可读的章节');
    const tocRaw = book.getToc() || [];
    const resolve = (href) => book.resolveHref(href);
    const chapters = kindleChapters(spine, tocRaw, resolve, (id) => book.loadChapter(id));
    const toc = kindleToc(tocRaw, resolve, spine);
    if (!chapters.length || !chapters.some((c) => c.html)) throw new Error('章节里没有正文');

    resetBook();
    RDR.kind = 'kindle';
    RDR.pdf = null;
    RDR.book = { name: f.name, chapters: chapters, toc: toc };
    RDR.key = docKey(f);
    // 章节 HTML 里的图片是 blob URL：整本书的字节留一份，关书/换书时再 destroy，
    // 否则 destroy() 会 revoke 当前正文正在用的图片 URL（任务书 §2.2 的时序坑）。
    RDR.azw3Book = book;
    RDR.azw3Bytes = bytes.slice();
    book = null;                         // 交给 RDR 管，别在 finally 里销毁
    chapters.forEach((c) => {
      const urls = String(c.html || '').match(/blob:[^"'\s)]+/g) || [];
      urls.forEach((u) => RDR.urls.push(u));
    });
    RDR.ch = firstReadableChapter(chapters);
    const ms = Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t0);
    console.log('azw3 parse: ' + ms + ' ms');
    RDR.azw3ParseMs = ms;
    const ratio = applyReadPos();
    renderReader();
    if (ratio) requestAnimationFrame(() => scrollToRatio(ratio));
  } catch (err) {
    view.innerHTML = '<div class="empty">打不开这个 AZW3：<span class="sub">'
      + esc((err && err.message) || String(err)) + '</span></div>';
  } finally {
    if (book) { try { book.destroy(); } catch (e) { /* 已释放 */ } }
  }
}

// 换书 / 关书：把上一本生成的图片 blob URL 释放掉，否则内存只涨不落
// 打开时跳到第一段有正文的章（封面/扉页只有图，停在上面像打不开）
function firstReadableChapter(chapters) {
  for (let i = 0; i < chapters.length; i++) {
    if ((chapters[i].text || '').trim().length > 50) return i;
  }
  return 0;
}

function resetBook() {
  // Kindle 解析器自己会 revoke 图片 blob URL：只在关书/换书时销毁，
  // 打开过程中提前 destroy 会让正文里的图全变死链（2026-11-27）。
  if (RDR.azw3Book && typeof RDR.azw3Book.destroy === 'function') {
    try { RDR.azw3Book.destroy(); } catch (e) { /* 已释放 */ }
  }
  RDR.azw3Book = null;
  RDR.azw3Bytes = null;
  // 注意：PDF 也必须在这里清掉。之前只清 book/kind，导致「关闭这份 PDF」按钮点了没反应
  // （renderReader 看到 RDR.pdf 还在，又渲染回 PDF 视图）——2026-10-29 用户报的 bug G。
  if (RDR.pdf && typeof RDR.pdf.destroy === 'function') {
    try { RDR.pdf.destroy(); } catch { /* 已销毁 */ }
  }
  RDR.pdf = null;
  RDR.page = 1;
  RDR.total = 0;
  RDR.rendering = false;
  (RDR.urls || []).forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* 已释放 */ } });
  RDR.urls = [];
  RDR.comicUrls = [];
  RDR.assets = {};
  RDR.book = null;
  RDR.kind = null;
  RDR.fontFix = false;
  if (RDR.srcUrl) { try { URL.revokeObjectURL(RDR.srcUrl); } catch { /* 已释放 */ } }
  RDR.srcUrl = null;
  RDR.fontRisk = false;
  RDR.textLines = [];
  RDR.textMode = false;
  RDR.nativePages = null;
  RDR.outline = null;
  RDR.key = null;
  if (RDR.scrollIO) { try { RDR.scrollIO.disconnect(); } catch { /* 已断开 */ } RDR.scrollIO = null; }
  if (view) { view.onscroll = null; view.scrollTop = 0; }
  RDR.kpCache = {};
}

function scrollToRatio(ratio) {
  const max = Math.max(0, view.scrollHeight - view.clientHeight);
  view.scrollTop = Math.max(0, Math.min(1, ratio)) * max;
}

// 滚动就记位置（节流），顺手过滤掉「恢复位置时滚动自己触发的那一次」
let posTimer = null;
function onViewScroll() {
  if (RDR.restoring || !RDR.key || !(RDR.book || RDR.pdf)) return;
  clearTimeout(posTimer);
  posTimer = setTimeout(saveReadPos, 700);
}

// ── 阅读进度：同一个文件再打开，回到上次读到的地方 ────────────
let readPositions = loadJSON(LS.readpos, {});

function docKey(f) { return f.name + '|' + (f.size || 0); }

function saveReadPos() {
  if (!RDR.key || !(RDR.pdf || RDR.book)) return;
  const r = { at: Date.now() };
  if (RDR.pdf) { r.page = RDR.page; r.scale = RDR.scale; }
  if (RDR.book) {
    r.ch = RDR.ch;
    if (RDR.paged) {
      r.ratio = RDR.pages > 1 ? (RDR.pageIdx || 0) / (RDR.pages - 1) : 0;
    } else {
      const max = Math.max(1, view.scrollHeight - view.clientHeight);
      r.ratio = Math.max(0, Math.min(1, view.scrollTop / max));
    }
  }
  readPositions[RDR.key] = r;
  const keys = Object.keys(readPositions);
  if (keys.length > 50) {                       // 只留最近 50 个文件
    keys.sort((a, b) => (readPositions[a].at || 0) - (readPositions[b].at || 0));
    for (const k of keys.slice(0, keys.length - 50)) delete readPositions[k];
  }
  saveJSON(LS.readpos, readPositions);
}

// 恢复位置，返回「之前滚到的比例」（文字类才需要）
function applyReadPos() {
  const r = RDR.key ? readPositions[RDR.key] : null;
  if (!r) return 0;
  RDR.restoring = true;
  if (RDR.pdf) {
    if (r.scale) RDR.scale = r.scale;
    if (r.page && r.page > 1) RDR.page = Math.min(r.page, Math.max(1, RDR.total));
    if (RDR.page > 1) toast('回到上次读的第 ' + RDR.page + ' 页');
    setTimeout(() => { RDR.restoring = false; }, 800);
    return 0;
  }
  if (RDR.book) {
    RDR.ch = Math.max(0, Math.min(r.ch || 0, RDR.book.chapters.length - 1));
    setTimeout(() => { RDR.restoring = false; }, 800);
    RDR.pendingRatio = r.ratio || 0;
    if (RDR.ch > 0) toast('回到上次读的第 ' + (RDR.ch + 1) + ' 节');
    return r.ratio || 0;
  }
  RDR.restoring = false;
  return 0;
}

async function ensureJSZip() {
  await ensureLib('vendor/jszip.min.js', 'JSZip');
}

function htmlToText(html) {
  let h = html.replace(/<script[\s\S]*?<\/script>/gi, '')
              .replace(/<style[\s\S]*?<\/style>/gi, '')
              .replace(/<head[\s\S]*?<\/head>/gi, '');
  h = h.replace(/<(br|\/p|\/div|\/h[1-6]|\/li)\s*\/?>/gi, '\n');
  h = h.replace(/<[^>]+>/g, '');
  h = h.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
       .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  h = h.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  return h.trim();
}

function firstHeading(html) {
  const m = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(html);
  if (!m) return '';
  return htmlToText(m[1]).replace(/\s+/g, ' ').slice(0, 40);
}

async function parseEpub(zip) {
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('不是标准 EPUB（缺 container.xml）');
  const container = await containerFile.async('string');
  const opfMatch = /full-path="([^"]+)"/.exec(container);
  if (!opfMatch) throw new Error('找不到 package.opf');
  const opfPath = opfMatch[1];
  const opf = await zip.file(opfPath).async('string');
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  const manifest = {};
  const itemRe = /<item\b[^>]*>/gi;
  let m;
  while ((m = itemRe.exec(opf))) {
    const tag = m[0];
    const id = /id="([^"]+)"/.exec(tag);
    const href = /href="([^"]+)"/.exec(tag);
    const type = /media-type="([^"]+)"/.exec(tag);
    if (id && href) manifest[id[1]] = { href: href[1], type: type ? type[1] : '' };
  }

  const order = [];
  const refRe = /<itemref\b[^>]*idref="([^"]+)"/gi;
  while ((m = refRe.exec(opf))) {
    const it = manifest[m[1]];
    if (it && (!it.type || it.type.indexOf('html') >= 0)) order.push(it.href);
  }

  const chapters = [];
  for (const href of order) {
    const path = zipPath(baseDir, href);
    const f = zip.file(path);
    if (!f) continue;
    const raw = await f.async('string');
    const ch = await epubChapter(raw, zip, baseDir);
    // 只丢「彻底空的页」（封面/空白页）。原来是 <60 字就丢——会把短章节静默吞掉。
    if (!ch || (ch.text.length < 10 && !ch.imgs)) continue;
    chapters.push({
      title: firstHeading(raw) || ('第 ' + (chapters.length + 1) + ' 节'),
      text: ch.text,
      html: ch.html,
    });
  }
  return chapters;
}

// 一章 XHTML → 可渲染的干净 HTML + 纯文本
async function epubChapter(rawHtml, zip, baseDir) {
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
  const body = doc.body;
  if (!body) return null;
  body.querySelectorAll('script,style,head,title,link,meta,iframe,object,embed,form,noscript,audio,video')
    .forEach((n) => n.remove());

  // 图片：书里的相对路径去 zip 里捞，转成本地 blob URL；取不到就删掉，别留破图
  for (const img of [...body.querySelectorAll('img')]) {
    const url = await epubAsset(img.getAttribute('src'), zip, baseDir);
    if (!url) { img.remove(); continue; }
    img.setAttribute('src', url);
    if (!img.getAttribute('alt')) img.setAttribute('alt', '');
  }

  // 只留结构：去掉书自带的 class/id/style、事件属性、尺寸属性
  const drop = ['class', 'id', 'style', 'srcset', 'width', 'height', 'align', 'bgcolor', 'border', 'cellpadding', 'cellspacing'];
  for (const el of body.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      const v = String(a.value || '');
      if (drop.includes(n) || /^on[a-z]+$/.test(n)) el.removeAttribute(a.name);
      else if ((n === 'href' || n === 'src') && /^\s*(javascript|vbscript)/i.test(v)) el.removeAttribute(a.name);
    }
    if (el.tagName === 'A') { el.removeAttribute('href'); el.removeAttribute('target'); } // 站内链接点不走，留文字
    if (el.tagName === 'SVG') el.remove();
  }

  const html = body.innerHTML.trim();
  const text = htmlToText(html);
  return { html: html, text: text, imgs: body.querySelectorAll('img').length };
}

// "EPUB/Images/a b.png" 这类相对路径 → zip 内的规范路径（处理 ../ 与 %20）
function zipPath(baseDir, src) {
  const clean = String(src || '').split(/[?#]/)[0];
  if (!clean) return '';
  let p = clean;
  try { p = decodeURIComponent(clean); } catch { /* % 编码不合法，按原样找 */ }
  const out = [];
  for (const seg of (baseDir + p).split('/')) {
    if (seg === '..') out.pop();
    else if (seg && seg !== '.') out.push(seg);
  }
  return out.join('/');
}

const IMG_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
};

async function epubAsset(src, zip, baseDir) {
  if (!src) return null;
  if (/^data:/i.test(src)) return src;
  if (/^(https?:)?\/\//i.test(src)) return src;      // 远程图交给浏览器，挂了会被隐藏
  const path = zipPath(baseDir, src);
  if (!path) return null;
  if (RDR.assets[path]) return RDR.assets[path];
  const f = zip.file(path);
  if (!f) return null;
  const type = IMG_MIME[(path.split('.').pop() || '').toLowerCase()];
  if (!type) return null;                             // 只认位图，字体/CSS 一律跳过
  const u8 = await f.async('uint8array');
  const url = URL.createObjectURL(new Blob([u8], { type: type }));
  RDR.assets[path] = url;
  RDR.urls.push(url);
  return url;
}

// ── DOCX（JSZip + word/document.xml，不依赖任何转换服务）────────
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

async function openDocxBook(f) {
  view.innerHTML = '<div class="empty">正在解析 DOCX…</div>';
  try {
    await ensureJSZip();
    resetBook();
    const zip = await JSZip.loadAsync(await f.arrayBuffer());
    const chapters = await parseDocx(zip);
    if (!chapters.length) throw new Error('没找到可读的段落');
    RDR.kind = 'docx';
    RDR.pdf = null;
    RDR.book = { name: f.name, chapters: chapters };
    RDR.key = docKey(f);
    RDR.ch = firstReadableChapter(chapters);
    const ratio = applyReadPos();
    renderReader();
    if (ratio) requestAnimationFrame(() => scrollToRatio(ratio));
  } catch (err) {
    view.innerHTML = '<div class="empty">打不开这个 DOCX<br><span class="sub">' + esc(err.message) + '</span></div>';
  }
}

// styles.xml：把 Word 的「样式 ID」翻成标题级别（中文 Word 的 ID 常是数字，名字才是 heading N）
async function docxHeadingMap(zip) {
  const map = {};
  const f = zip.file('word/styles.xml');
  if (!f) return map;
  const dom = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
  for (const st of dom.getElementsByTagNameNS(W_NS, 'style')) {
    const id = st.getAttributeNS(W_NS, 'styleId') || st.getAttribute('w:styleId');
    const nameEl = st.getElementsByTagNameNS(W_NS, 'name')[0];
    const name = nameEl ? (nameEl.getAttributeNS(W_NS, 'val') || nameEl.getAttribute('w:val') || '') : '';
    if (!id) continue;
    const lv = /^(?:heading|标题)\s*([1-9])$/i.exec(name.trim()) || /^title$/i.exec(name.trim());
    if (lv) map[id] = lv[1] ? Number(lv[1]) : 1;
  }
  return map;
}

// 图片：document.xml 里只有 rId，真正的文件在 word/media/，靠 rels 对上号
async function docxRels(zip) {
  const map = {};
  const f = zip.file('word/_rels/document.xml.rels');
  if (!f) return map;
  const dom = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
  for (const rel of dom.getElementsByTagNameNS('*', 'Relationship')) {
    const id = rel.getAttribute('Id');
    const target = rel.getAttribute('Target') || '';
    if (!id || !target) continue;
    if (/^https?:/i.test(target)) { map[id] = target; continue; }
    const path = zipPath('word/', target);
    const type = IMG_MIME[(path.split('.').pop() || '').toLowerCase()];
    const file = type && zip.file(path);
    if (!file) continue;
    const u8 = await file.async('uint8array');
    const url = URL.createObjectURL(new Blob([u8], { type: type }));
    RDR.assets[path] = url;
    RDR.urls.push(url);
    map[id] = url;
  }
  return map;
}

function docxKids(el, name) { return [...el.children].filter((c) => c.localName === name); }
function docxWAttr(el, name) {
  return el.getAttributeNS(W_NS, name) || el.getAttribute('w:' + name) || '';
}

// 一段里的所有 run → HTML（粗/斜/换行/制表/图片/域代码/修订）
function docxRuns(el, imgMap) {
  let out = '';
  for (const node of [...el.childNodes]) {
    if (node.nodeType !== 1) continue;
    const ln = node.localName;
    if (ln === 'r') {
      let inner = docxRuns(node, imgMap);
      const rPr = docxKids(node, 'rPr')[0];
      if (rPr && inner) {
        const b = docxKids(rPr, 'b')[0];
        const i = docxKids(rPr, 'i')[0];
        if (b && docxWAttr(b, 'val') !== '0' && docxWAttr(b, 'val') !== 'false') inner = '<strong>' + inner + '</strong>';
        if (i && docxWAttr(i, 'val') !== '0' && docxWAttr(i, 'val') !== 'false') inner = '<em>' + inner + '</em>';
      }
      out += inner;
    } else if (ln === 't') {
      out += esc(node.textContent);
    } else if (ln === 'br' || ln === 'cr') {
      out += '<br>';
    } else if (ln === 'tab') {
      out += '&nbsp;&nbsp;&nbsp;&nbsp;';
    } else if (ln === 'drawing' || ln === 'pict') {
      out += docxImages(node, imgMap);
    } else if (ln === 'del' || ln === 'instrText' || ln === 'delText' || ln === 'footnoteReference') {
      /* 修订删除 / 域代码 / 脚注引用：不显示 */
    } else {
      out += docxRuns(node, imgMap);
    }
  }
  return out;
}

function docxImages(el, imgMap) {
  let out = '';
  for (const blip of el.getElementsByTagNameNS('*', 'blip')) {
    const rid = blip.getAttributeNS(R_NS, 'embed') || blip.getAttribute('r:embed') || '';
    if (imgMap[rid]) out += '<img src="' + imgMap[rid] + '" alt="">';
  }
  return out;
}

function docxParaBlock(p, imgMap, headingMap) {
  const pPr = docxKids(p, 'pPr')[0];
  const styleEl = pPr && docxKids(pPr, 'pStyle')[0];
  const styleId = styleEl ? docxWAttr(styleEl, 'val') : '';
  const html = docxRuns(p, imgMap).trim();
  if (!html) return null;
  const level = headingMap[styleId] || 0;
  if (level) {
    const tag = level <= 3 ? level : 3;
    return { html: '<h' + tag + '>' + html + '</h' + tag + '>', level: level };
  }
  // Word 自动编号只用来补符号：正文自带「4.1」「(1)」的，再加符号就成了双编号
  const text = htmlToText(html).trim();
  const selfNumbered = /^\s*([0-9]+([.．][0-9]+)*[.．、)]|[（(][0-9一二三四五六七八九十]+[)）]|[一二三四五六七八九十]+[、.])/.test(text);
  const numbered = !!(pPr && docxKids(pPr, 'numPr').length);
  return { html: '<p>' + (numbered && !selfNumbered ? '• ' : '') + html + '</p>', level: 0 };
}

function docxCellBlocks(tc, imgMap, headingMap) {
  const out = [];
  for (const c of [...tc.children]) {
    if (c.localName === 'p') {
      const b = docxParaBlock(c, imgMap, headingMap);
      if (b) out.push(b);
    } else if (c.localName === 'tbl') {
      out.push(...docxTableBlocks(c, imgMap, headingMap));
    } else if (c.localName === 'sdt' || c.localName === 'sdtContent' || c.localName === 'customXml') {
      out.push(...docxCellBlocks(c, imgMap, headingMap));
    }
  }
  return out;
}

// 数据表（≤4 列、每格都有内容）保留表格；版式表格（表单/边框排版）拍平成段落流——
// 手机上把「一个格子一个字」的表硬渲染成表格，是没法读的（2026-10-29 用真实控制程序验证）
function docxTableBlocks(tbl, imgMap, headingMap) {
  const rows = docxKids(tbl, 'tr').map((tr) => docxKids(tr, 'tc'));
  const cells = rows.flat();
  if (!cells.length) return [];
  const cols = Math.max(...rows.map((r) => r.length));
  const allFilled = cells.every((tc) => docxRuns(tc, imgMap).trim().length > 0);
  if (rows.length >= 2 && cols >= 2 && cols <= 4 && allFilled) {
    const body = rows.map((r) => '<tr>' + r.map((tc) => {
      const inner = docxCellBlocks(tc, imgMap, headingMap).map((b) => b.html).join('<br>');
      return '<td>' + inner + '</td>';
    }).join('') + '</tr>').join('');
    return [{ html: '<table>' + body + '</table>', level: 0 }];
  }
  return cells.flatMap((tc) => docxCellBlocks(tc, imgMap, headingMap));
}

async function parseDocx(zip) {
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new Error('不是标准 DOCX（缺 word/document.xml）');
  const headingMap = await docxHeadingMap(zip);
  const imgMap = await docxRels(zip);
  const dom = new DOMParser().parseFromString(await docFile.async('string'), 'application/xml');
  const bodyEl = dom.getElementsByTagNameNS(W_NS, 'body')[0];
  if (!bodyEl) throw new Error('DOCX 里没有正文');

  const chapters = [];
  let cur = { title: '', blocks: [] };
  const flush = () => {
    const html = cur.blocks.join('\n');
    const text = htmlToText(html);
    if (text.trim() || /<img/.test(html)) {
      chapters.push({ title: cur.title || ('第 ' + (chapters.length + 1) + ' 节'), text: text, html: html, blocks: cur.blocks.slice() });
    }
    cur = { title: '', blocks: [] };
  };
  const emit = (b, top) => {
    if (b.level && top) {          // 只让「顶层」标题切章：表内标题常被滥用（正文也用 heading 样式），切开就是碎片
      flush();
      cur.title = htmlToText(b.html).replace(/\s+/g, ' ').trim().slice(0, 40);
    }
    cur.blocks.push(b.html);
  };
  const walkTop = (container) => {
    for (const el of [...container.children]) {
      const ln = el.localName;
      if (ln === 'p') { const b = docxParaBlock(el, imgMap, headingMap); if (b) emit(b, true); }
      else if (ln === 'tbl') docxTableBlocks(el, imgMap, headingMap).forEach((b) => emit(b, false));
      else if (ln === 'sdt' || ln === 'sdtContent' || ln === 'customXml') walkTop(el);
    }
  };
  walkTop(bodyEl);
  flush();
  // 整篇没有可切章的标题（表单型文档常见）→ 按长度切，别让一章拖到 6 万字
  return chapters.length === 1 ? splitBySize(chapters[0], 12000) : chapters;
}

function splitBySize(ch, limit) {
  if (!ch.blocks || ch.text.length <= limit) return [{ title: ch.title, text: ch.text, html: ch.html }];
  const groups = [];
  let group = [];
  let len = 0;
  for (const b of ch.blocks) {
    const bl = htmlToText(b).length;
    if (len + bl > limit && group.length) { groups.push(group); group = []; len = 0; }
    group.push(b);
    len += bl;
  }
  if (group.length) groups.push(group);
  return groups.map((g, i) => {
    const html = g.join('\n');
    return { title: '第 ' + (i + 1) + ' 节', text: htmlToText(html), html: html };
  });
}

// 「字体没嵌入 + 中文 CID 编码」这两条凑齐时，浏览器没有字形可画 → 整块中文空白
// （2026-10-29 用户的全电发票：SimSun/KaiTi 全未嵌入、UniGB-UCS2-H、连 ToUnicode 都没有）
function pdfFontRisk(buf) {
  try {
    const s = new TextDecoder('latin1').decode(new Uint8Array(buf));
    if (/\/FontFile[23]?/.test(s)) return false;                 // 有嵌入字体 → 能画
    const cjk = /UniGB|UniCNS|UniJIS|UniKS|GBK-EUC|B5pc|KSCms-UHC/.test(s);
    const type0 = /\/Subtype\s*\/Type0/.test(s) || /CIDFontType2/.test(s);
    return cjk && type0;
  } catch { return false; }
}

// ── E：缺字体 PDF 的文字重建 ─────────────────────────────
// 有些 PDF 把文字直接写成 UTF-16BE（UniGB-UCS2-H 这类中文 CID 编码），但字体没嵌入：
// pdf.js 既画不出字形，也取不到文字（getTextContent 里中文是空串）。
// 这里自己解压内容流、按文本操作符还原成「行」，做成可读的文字视图（能读/能选中/能存卡）。
// 只处理顶层 stream + 常见文本操作符，够对付发票、公文这类文件；不追求版式。

async function inflateBytes(u8) {
  if (typeof DecompressionStream === 'undefined') return null;
  // endstream 前面常带换行符，留着会让解压直接失败
  let end = u8.length;
  while (end > 0 && (u8[end - 1] === 10 || u8[end - 1] === 13 || u8[end - 1] === 9 || u8[end - 1] === 32)) end--;
  const body = u8.subarray(0, end);
  for (const fmt of (body[0] === 0x78 ? ['deflate', 'deflate-raw'] : ['deflate-raw', 'deflate'])) {
    try {
      const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream(fmt));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch { /* 换一种格式再试 */ }
  }
  return null;
}

// 在原始字节里切出每个 "stream … endstream"（latin1 视角下 PDF 结构是纯 ASCII）
function pdfRawStreams(bytes) {
  const s = new TextDecoder('latin1').decode(bytes);
  const out = [];
  let pos = 0;
  while (pos < s.length) {
    const end = s.indexOf('endstream', pos);
    if (end < 0) break;
    const st = s.lastIndexOf('stream', end);
    if (st < 0) break;
    let start = st + 6;
    if (s[start] === '\r') start++;
    if (s[start] === '\n') start++;
    if (start < end) out.push(bytes.subarray(start, end));
    pos = end + 9;
  }
  return out;
}

function decodeUtf16be(u8) {
  let s = '';
  for (let i = 0; i + 1 < u8.length; i += 2) s += String.fromCharCode((u8[i] << 8) | u8[i + 1]);
  return s;
}

// 一段字节到底是 UTF-16BE 还是 GBK？用「可读字符得多少分」投票，别猜编码
function textScore(s) {
  let score = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c >= 0x4e00 && c <= 0x9fff) score += 3;
    else if (c >= 0x20 && c < 0x7f) score += 1;
    else if (ch === '�') score -= 6;
    else if (c < 0x20) score -= 3;
    else score += 0.5;
  }
  return score;
}

function bestDecode(u8) {
  if (!u8 || !u8.length) return '';
  const cands = [];
  if (u8.length % 2 === 0) cands.push(decodeUtf16be(u8));
  try { cands.push(new TextDecoder('gb18030').decode(u8)); } catch { /* 老浏览器 */ }
  cands.push(new TextDecoder('latin1').decode(u8));
  let best = '';
  let bestScore = -Infinity;
  for (const s of cands) {
    const sc = textScore(s);
    if (sc > bestScore) { bestScore = sc; best = s; }
  }
  return best;
}

// PDF 内容流 → 行数组（按 y 变化断行，按 x 间隙决定要不要补空格）
function pdfContentLines(src) {
  const lines = [];
  let cur = '';
  let x = 0;
  let y = 0;
  let curY = null;
  let fontSize = 12;
  let lastEndX = null;
  const stack = [];

  const estWidth = (t, fs) => {
    let w = 0;
    for (const ch of t) w += ch.codePointAt(0) > 0x2e80 ? fs : fs * 0.52;
    return w;
  };
  const flush = () => {
    const t = cur.replace(/[ \t]+/g, ' ').trim();
    if (t) lines.push(t);
    cur = '';
    lastEndX = null;
  };
  const maybeBreak = () => {
    if (curY === null) { curY = y; return; }
    if (Math.abs(y - curY) > Math.max(1.5, fontSize * 0.5)) { flush(); curY = y; }
  };
  const show = (u8) => {
    const t = bestDecode(u8);
    if (!t) return;
    if (lastEndX !== null && x - lastEndX > Math.max(1.2, fontSize * 0.28)) cur += ' ';
    cur += t;
    lastEndX = x + estWidth(t, fontSize);
    x = lastEndX;
  };
  const nums = () => stack.splice(0, stack.length).filter((a) => a.t === 'num').map((a) => a.v);

  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '%') { while (i < n && src[i] !== '\n') i++; continue; }
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\0') { i++; continue; }

    if (ch === '(') {
      const out = [];
      let depth = 1;
      let j = i + 1;
      while (j < n && depth > 0) {
        const c = src[j];
        if (c === '\\') {
          const nx = src[j + 1];
          if (nx === 'n') out.push(10);
          else if (nx === 'r') out.push(13);
          else if (nx === 't') out.push(9);
          else if (nx === '(' || nx === ')' || nx === '\\') out.push(nx.charCodeAt(0));
          else if (nx >= '0' && nx <= '7') {
            let oct = nx;
            let k = j + 2;
            while (k < n && oct.length < 3 && src[k] >= '0' && src[k] <= '7') { oct += src[k]; k++; }
            out.push(parseInt(oct, 8) & 0xff);
            j = k - 2;
          } else out.push(nx ? nx.charCodeAt(0) : 0);
          j += 2;
          continue;
        }
        if (c === '(') depth++;
        if (c === ')') { depth--; if (!depth) break; }
        out.push(c.charCodeAt(0) & 0xff);
        j++;
      }
      stack.push({ t: 'str', v: new Uint8Array(out) });
      i = j + 1;
      continue;
    }
    if (ch === '<' && src[i + 1] === '<') { i += 2; continue; }
    if (ch === '>' && src[i + 1] === '>') { i += 2; continue; }
    if (ch === '<') {
      const end = src.indexOf('>', i);
      if (end < 0) break;
      const hex = src.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, '');
      const b = new Uint8Array(hex.length >> 1);
      for (let k = 0; k < b.length; k++) b[k] = parseInt(hex.substr(k * 2, 2), 16);
      stack.push({ t: 'str', v: b });
      i = end + 1;
      continue;
    }
    if (ch === '[') { stack.push({ t: 'arr', v: [] }); i++; continue; }
    if (ch === ']') {
      const items = [];
      while (stack.length && stack[stack.length - 1].t !== 'arr') items.unshift(stack.pop());
      if (stack.length) stack.pop();
      stack.push({ t: 'arr', v: items });
      i++;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && !/[\s\/\[\]<>()%{}]/.test(src[j])) j++;
      stack.push({ t: 'name', v: src.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (/[0-9+\-.]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9+\-.]/.test(src[j])) j++;
      const v = parseFloat(src.slice(i, j));
      stack.push({ t: 'num', v: isFinite(v) ? v : 0 });
      i = j;
      continue;
    }

    let j = i;
    while (j < n && /[A-Za-z'"*]/.test(src[j])) j++;
    if (j === i) { i++; continue; }
    const op = src.slice(i, j);
    i = j;

    if (op === 'BT') { x = 0; y = 0; curY = null; flush(); }
    else if (op === 'Tf') {
      const a = nums();
      const size = a.length ? Math.abs(a[a.length - 1]) : 0;
      if (size > 0) fontSize = size;
    } else if (op === 'Td' || op === 'TD') {
      const a = nums();
      x += a[0] || 0;
      y += a[1] || 0;
      maybeBreak();
    } else if (op === 'Tm') {
      const a = nums();
      x = a[4] || 0;
      y = a[5] || 0;
      maybeBreak();
    } else if (op === 'T*') {
      flush();
      curY = null;
    } else if (op === 'Tj' || op === "'" || op === '"') {
      if (op !== 'Tj') { flush(); curY = null; }
      const args = stack.splice(0, stack.length);
      const s = args.filter((a) => a.t === 'str').pop();
      if (s) show(s.v);
    } else if (op === 'TJ') {
      const args = stack.splice(0, stack.length);
      const arr = args.filter((a) => a.t === 'arr').pop();
      if (arr) {
        for (const item of arr.v) {
          if (item.t === 'str') show(item.v);
          else if (item.t === 'num' && item.v < -180) { if (cur && !cur.endsWith(' ')) cur += ' '; }
        }
      }
    } else {
      stack.length = 0;
    }
  }
  flush();
  return lines;
}

async function extractPdfText(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes.length > 60 * 1024 * 1024) return [];       // 太大会卡，直接放弃
  const out = [];
  for (const raw of pdfRawStreams(bytes)) {
    let src = null;
    const inflated = await inflateBytes(raw);
    if (inflated) src = new TextDecoder('latin1').decode(inflated);
    else src = new TextDecoder('latin1').decode(raw);
    if (src.indexOf('BT') < 0) continue;                // 不是内容流（图片/字体/元数据）
    const lines = pdfContentLines(src);
    // 图像等二进制里也偶有 "BT"：解出来的行如果几乎不可读，就当噪声丢掉
    // 过滤：乱码（CJK 扩展区 A 多半是解错了编码）和几乎不可读的行
    const good = lines.filter((l) => {
      if (textScore(l) <= l.length * 0.6) return false;
      let weird = 0;
      for (const ch of l) { const c = ch.codePointAt(0); if (c >= 0x3400 && c <= 0x4dbf) weird++; }
      return weird * 2 <= l.length;
    });
    if (good.length) out.push(...good);
  }
  return mergeFragments(out);
}

// 印章/日期/金额这类文字在原文件里是一个字一个定位，按 y 解出来就成了「一列单字」。
// 连着几个短行就拼回一行，读起来才像话（宁可挤，也不能一个字一行占满屏幕）。
function mergeFragments(lines) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push(buf); buf = ''; } };
  for (const line of lines) {
    if (line.length <= 2) {                    // 只有「单字/两字」这种碎片才拼
      if (buf.length + line.length > 16) flush();
      buf += line;
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out;
}

// PDF 自动建档：只转前 6 页（够判断抽没抽到），同一份一天只自动跑一次。
function schedulePdfArchive(bytes, name, key) {
  if (!bytes || !window.ZConv || !key) return;
  const flagKey = 'zenus.arcauto.' + key;
  const last = Number(loadJSON(flagKey, 0)) || 0;
  if (last && Date.now() - last < 24 * 3600 * 1000) return;
  setTimeout(() => {
    ZConv.convert({ bytes, name }, { maxPages: 6 })
      .then(() => saveJSON(flagKey, Date.now()))
      .catch(() => { /* 自动建档失败不打扰阅读，材料页还能手动转 */ });
  }, 1500);
}

async function openPdfFile(f) {
  view.innerHTML = '<div class="empty">正在打开 PDF…</div>';
  try {
    // 先看 File.size，超 30MB 绝不读进内存；只落一条 tooBig 元数据
    if ((f.size || 0) > MAT_MAX_BYTES) {
      await matStoreTooBig(f, 'pdf');
      view.innerHTML = '<div class="empty">太大 · 未保存内容<br><span class="sub">《'
        + esc(f.name || '这份 PDF') + '》超过 30MB，没法存进材料。请重新选择小一点的文件。</span>'
        + '<div class="row" style="margin-top:14px"><button class="btn primary" id="tooBigBack">返回</button></div></div>';
      const back = document.getElementById('tooBigBack');
      if (back) back.onclick = () => renderReader();
      return;
    }
    await ensurePdfJs();
    resetBook();
    const buf = await f.arrayBuffer();
    // pdf.js 会把 buf 接管（detach）掉：建档一份、落库 blob 一份，都是独立拷贝
    let archBytes = null;
    try { archBytes = new Uint8Array(buf).slice(); } catch { archBytes = null; }
    let matBlob = null;
    try { matBlob = new Uint8Array(buf).slice(); } catch { matBlob = null; }
    RDR.name = f.name;
    RDR.key = docKey(f);
    if (matBlob) {
      await matPut({ id: RDR.key, name: f.name, kind: 'pdf', bytes: matBlob.byteLength, blob: matBlob });
      await matTrim();
    }
    RDR.fontRisk = pdfFontRisk(buf);
    RDR.srcUrl = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
    RDR.textLines = [];
    RDR.textMode = false;
    if (RDR.fontRisk) {
      // 字体没嵌入时 pdf.js 取不到字，但我们能从内容流里自己解（见 extractPdfText）
      try { RDR.textLines = await extractPdfText(buf); } catch { RDR.textLines = []; }
      RDR.textMode = RDR.textLines.length > 0;
    }
    // App 里：pdf.js 画不出来（没字形）就交给系统内核 PdfRenderer 渲染成图片
    if (RDR.fontRisk && nativePort()) {
      const shown = await tryNativePdfRender();
      if (shown) return;
    }
    // cMaps + 标准字体必须给：中文/日文 PDF 常用 CID 字体（GBK-EUC-H / Identity-H），
    // 没有 cMaps 时这类字体整块渲染成空白——2026-10-29 用户报「发票有的字不显示」。
    RDR.pdf = await pdfjsLib.getDocument({
      data: buf,
      cMapUrl: 'vendor/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'vendor/standard_fonts/',
    }).promise;
    RDR.total = RDR.pdf.numPages;
    RDR.page = 1;
    RDR.name = f.name;
    RDR.scale = 1;
    RDR.key = docKey(f);
    applyReadPos();
    renderReader();
    // A 批遗留：打开 PDF 就顺手建档案（只转前 6 页，抽不到就如实标红）。
    // 同一份一天只自动转一次，免得每次翻书都烧一遍 CPU。
    schedulePdfArchive(archBytes, f.name, RDR.key);
  } catch (err) {
    if (nativePort() && await tryNativePdfRender()) return;
    // 出错页必须能给一条回去的路：以前非原生环境只有一个错误文案，用户只能切走 tab 再回来
    view.innerHTML = '<div class="empty">打不开这个文件<br><span class="sub">' + esc(err.message) + '</span>'
      + '<div class="row" style="margin-top:16px"><button class="btn primary" id="pickAgain">重新选择文件</button></div>'
      + (nativePort() ? '<div class="row" style="margin-top:8px"><button class="btn ghost" id="pdfSys">用其他应用打开</button></div>' : '')
      + '</div>';
    const again = document.getElementById('pickAgain');
    if (again) again.onclick = () => { renderReader(); openFilePicker(); };
    if (nativePort()) {
      document.getElementById('pdfSys').onclick = () => openWithSystemApp();
    }
  }
}

// ── A：翻页手势（左右点击 / 横滑翻页，中间点击呼出工具条）────────
// 只在「没选中文字、没点在按钮上」时生效，免得和取词、点按钮打架。
const FLIP_HINT = 'zenus.tip.flip';

function bindFlipGestures(container, handlers) {
  RDR.handle = handlers;                     // 每次渲染只换处理函数，监听器永远只绑一次
  if (container.dataset.flipBound) return;   // 否则一次点击会把整章/整页翻好几次
  container.dataset.flipBound = '1';
  let sx = 0, sy = 0, st = 0, down = false;
  const isInteractive = (target) => !!(target && target.closest
    && target.closest('button, a, input, select, textarea, #selTools'));

  const onDown = (x, y) => { sx = x; sy = y; st = Date.now(); down = true; };
  const onUp = (x, y, target) => {
    if (!down) return;
    down = false;
    const h = RDR.handle;                    // 用当前这次渲染的处理函数
    if (!h) return;
    if (Date.now() - st > 700) return;                       // 长按（选字）不翻页
    if (isInteractive(target)) return;
    const sel = window.getSelection();
    if (sel && String(sel).trim()) return;                    // 有选区 → 这是取词，不翻页
    const dx = x - sx;
    const dy = y - sy;

    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.4) {   // 横滑
      if (dx < 0) h.next(); else h.prev();
      return;
    }
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {                   // 轻点
      const x0 = sx + dx;
      const x = x0 / window.innerWidth;
      if (x < 0.28) h.prev();
      else if (x > 0.72) h.next();
      else h.middle();
    }
  };

  // 触屏：pointer 事件在可滚动容器里会被浏览器 cancel 掉（横滑永远判不出来），改用 touch
  if ('ontouchstart' in window) {
    container.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { down = false; return; }
      onDown(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });
    container.addEventListener('touchend', (e) => {
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) { down = false; return; }
      onUp(t.clientX, t.clientY, e.target);
    }, { passive: true });
    container.addEventListener('touchcancel', () => { down = false; }, { passive: true });
  } else {
    container.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      onDown(e.clientX, e.clientY);
    }, { passive: true });
    container.addEventListener('pointerup', (e) => onUp(e.clientX, e.clientY, e.target), { passive: true });
    container.addEventListener('pointercancel', () => { down = false; }, { passive: true });
  }
}

function flipHintOnce() {
  if (loadJSON(FLIP_HINT, false)) return;
  saveJSON(FLIP_HINT, true);
  toast('点屏幕左右两边翻页，点中间显示工具条');
}

let toolsTimer = null;
function syncTools() {
  document.querySelectorAll('.floating').forEach((el) => el.classList.toggle('show', !!RDR.toolsVisible));
}
function hideTools() {
  RDR.toolsVisible = false;
  syncTools();
  clearTimeout(toolsTimer);
}
function scheduleHideTools() {
  clearTimeout(toolsTimer);
  toolsTimer = setTimeout(hideTools, 3500);      // 弹出来不点就自己收，别赖在屏幕上
}
function toggleTools() {
  RDR.toolsVisible = !RDR.toolsVisible;
  syncTools();
  if (RDR.toolsVisible) scheduleHideTools();
  else clearTimeout(toolsTimer);
}

// 文字视图：字体缺失时把内容流里解出来的文字排成可读的一段段
function renderPdfText() {
  const lines = RDR.textLines || [];
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name) + '</span><span>文字视图</span></div>'
    + '<div class="notice" id="pdfFontWarn">这份 PDF 的字体没嵌入，原样渲染是空白。下面是直接从文件里解出来的文字：'
    + '能读、能选中、能存卡，但版式（表格线、盖章位置）会丢。'
    + '<div class="row" style="margin-top:8px">'
    + '<button class="btn ghost" id="showCanvas" style="padding:7px 10px;font-size:13px">看原图</button>'
    + '<button class="btn ghost" id="openSys" style="padding:7px 10px;font-size:13px">用系统阅读器打开</button>'
    + '</div></div>'
    + '<div class="bookText plain" id="pdfTextBox">' + lines.map((l) => '<p>' + esc(l) + '</p>').join('') + '</div>'
    + '<div class="row" style="margin-top:4px"><button class="btn ghost" id="closePdf">关闭这份 PDF</button></div>';
  document.getElementById('showCanvas').onclick = () => { RDR.textMode = false; renderReader(); };
  document.getElementById('closePdf').onclick = () => leaveReader();
  const sys = document.getElementById('openSys');
  if (sys) sys.onclick = () => openWithSystemReader();
  view.scrollTop = 0;
  bindFlipGestures(view, {
    prev: () => { const r = RDR.pdf; if (r && RDR.page > 1) gotoPage(RDR.page - 1); },
    next: () => { if (RDR.pdf) gotoPage(RDR.page + 1); },
    middle: toggleTools,
  });
}

function openWithSystemReader() {
  if (!RDR.srcUrl) return;
  const a = document.createElement('a');
  a.href = RDR.srcUrl;
  a.target = '_blank';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function renderReader() {
  syncReadingChrome();
  // 默认不接管长按；只有图片/PDF 图视图会把它设成 'image'/'pdfpage'
  window.__zenusMenuMode = '';
  if (RDR.kind === 'nativepdf') return renderNativePdf();
  if (RDR.kind === 'image') return renderImage();
  if (RDR.kind === 'epub' || RDR.kind === 'kindle' || RDR.kind === 'text' || RDR.kind === 'md' || RDR.kind === 'docx') return renderTextBook();
  if (RDR.kind === 'comic') return renderComic();
  if (RDR.textMode && RDR.textLines && RDR.textLines.length) return renderPdfText();
  if (RDR.pdf && RDR.pdfScroll) return renderPdfScroll();
  if (!RDR.pdf && !RDR.book) {
    view.innerHTML = '<div class="empty">选一份材料，直接在页面里读。<br>'
      + '<span class="sub">小说/电子书/书源抓来的书也在这里；PDF / DOCX / MD / 图片 / 漫画都行。'
      + '选中任意文字 → 朗读 / 存卡 / 问 AI，文件不上传。</span>'
      + '<div class="row" style="margin-top:16px"><button class="btn primary" id="pickPdf">选择文件</button></div>'
      + '<div class="row" style="margin-top:8px"><button class="btn" id="shelfBtn">书架</button>'
      + '<button class="btn" id="findBooks">找教材</button><button class="btn" id="lookupBtn">查词</button></div>'
      + '<div class="row" style="margin-top:8px"><button class="btn" id="srcBtn">书源（' + sources.length + '）</button>'
      + '<button class="btn" id="pasteBtn">粘贴 / 分享导入</button></div>'
      + '<div class="sub" style="margin-top:10px">支持 PDF · DOCX · TXT · Markdown · EPUB · AZW3/MOBI · 图片 · 漫画</div>'
      + '<div id="recentMats" style="margin-top:14px;text-align:left"></div></div>'
      // 2026-11-26：不能再用 display:none —— Windows 的 Edge 应用窗和部分 WebView 里，
      // 隐藏得太彻底的 input 选过一次（尤其在里面点过文件夹/取消）后，再 click() 弹不出选择框。
      // 放到屏幕外、保持可聚焦可点击，是各家都认的写法。
      + '<input type="file" id="pdfFile" style="position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0" accept=".pdf,.epub,.docx,.txt,.md,.png,.jpg,.jpeg,.webp,image/*,application/pdf,application/epub+zip,'
      + 'application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,'
      + '.azw3,.azw,.mobi,.kf8,application/vnd.amazon.ebook" style="display:none">';
    bindFileInput(document.getElementById('pdfFile'));
    document.getElementById('pickPdf').onclick = () => openFilePicker();
    // 2026-11-15 修：这里不能调 go()——go 是 renderToday() 里的局部函数（见上面 const go），
    // 拿到外面就是 ReferenceError: go is not defined（用户点「书架」直接报错）。
    document.getElementById('shelfBtn').onclick = () => { state.tab = 'shelf'; render(); };
    document.getElementById('srcBtn').onclick = () => renderSourceManager();
    document.getElementById('findBooks').onclick = () => renderFind();
    document.getElementById('lookupBtn').onclick = () => renderLookup();
    document.getElementById('pasteBtn').onclick = () => pasteFromClipboard();
    fillRecentMaterials();
    return;
  }
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name) + '</span><span id="pgLabel">' + RDR.page + ' / ' + RDR.total + '</span></div>'
    + (RDR.fontRisk ? '<div class="notice" id="pdfFontWarn">这份 PDF 没嵌入字体，浏览器画不出其中一些字。'
      + '可改用手机自带的阅读器打开（能正常显示，但不能取词）。'
      + '<div class="row" style="margin-top:8px">'
      + (nativePort()
          ? '<button class="btn ghost" id="openSys2" style="padding:7px 10px;font-size:13px">用其他应用打开</button>'
          : '<button class="btn ghost" id="openSys" style="padding:7px 10px;font-size:13px">用系统阅读器打开</button>')
      + '<button class="btn ghost" id="dismissWarn" style="padding:7px 10px;font-size:13px">知道了</button></div></div>' : '')
    + '<div id="readerWrap"><canvas id="pdfCanvas"></canvas><div class="textLayer" id="textLayer"></div></div>'
    + '<div class="floating pager' + (RDR.toolsVisible ? ' show' : '') + '" id="pdfTools">'
    + '<button id="prevPage">◀</button><button id="zoomOut">－</button><button id="zoomIn">＋</button><button id="nextPage">▶</button>'
    + '<button id="tocBtn" class="t-close">目录</button>'
    + '<button id="spreadBtn" class="t-close">' + (RDR.spread ? '单页' : '双页') + '</button>'
    + '<button id="ocrBtn" class="t-close">识别文字</button>'
    + '<button id="ocrAll" class="t-close">全转</button>'
    + '<button id="kpBtn" class="t-close">知识点</button>'
    + '<button id="radarBtn" class="t-close">生词</button>'
    + '<button id="vizBtn" class="t-close">看图出题</button>'
    + '<button id="toggleScroll" class="t-close">滚动</button>'
    + '<button id="closePdf" class="t-close">关闭</button>'
    + (RDR.textLines && RDR.textLines.length ? '<button id="showText" class="t-close">文字视图</button>' : '')
    + '</div>';
  const st = document.getElementById('showText');
  if (st) st.onclick = () => { RDR.textMode = true; renderReader(); };
  document.getElementById('prevPage').onclick = () => gotoPage(RDR.page - 1);
  document.getElementById('nextPage').onclick = () => gotoPage(RDR.page + 1);
  document.getElementById('zoomIn').onclick = () => { RDR.scale = Math.min(3, RDR.scale * 1.2); drawPage(); saveReadPos(); };
  document.getElementById('zoomOut').onclick = () => { RDR.scale = Math.max(0.5, RDR.scale / 1.2); drawPage(); saveReadPos(); };
  document.getElementById('closePdf').onclick = () => leaveReader();
  const sysBtn = document.getElementById('openSys');
  if (sysBtn) sysBtn.onclick = openWithSystemReader;
  const sysBtn2 = document.getElementById('openSys2');
  if (sysBtn2) sysBtn2.onclick = openWithSystemApp;
  const ocrb = document.getElementById('ocrBtn');
  if (ocrb) ocrb.onclick = () => { hideTools(); ocrCurrentPage(); };
  const ocrAllBtn = document.getElementById('ocrAll');
  if (ocrAllBtn) ocrAllBtn.onclick = () => { hideTools(); ocrAllPages(); };
  const ts = document.getElementById('toggleScroll');
  if (ts) ts.onclick = () => { RDR.pdfScroll = true; renderReader(); };
  const tb = document.getElementById('tocBtn');
  if (tb) tb.onclick = () => showOutline();
  const sb = document.getElementById('spreadBtn');
  if (sb) sb.onclick = toggleSpread;
  const kpb2 = document.getElementById('kpBtn');
  if (kpb2) kpb2.onclick = () => { hideTools(); showPoints(); };
  const rdb2 = document.getElementById('radarBtn');
  if (rdb2) rdb2.onclick = () => { hideTools(); radarWords(); };
  const viz = document.getElementById('vizBtn');
  if (viz) viz.onclick = () => { hideTools(); visionFromPdfPage(); };
  const dis = document.getElementById('dismissWarn');
  if (dis) dis.onclick = () => { const w = document.getElementById('pdfFontWarn'); if (w) w.remove(); };
  drawPage();
  bindFlipGestures(view, {
    prev: () => gotoPage(RDR.page - 1),
    next: () => gotoPage(RDR.page + 1),
    middle: toggleTools,
  });
  flipHintOnce();
}

// EPUB / MD 走「结构渲染」；TXT 走「段落 + 保留换行」
function plainToHtml(text) {
  return String(text || '').split(/\n{2,}/).map((p) => '<p>' + esc(p.replace(/\n+$/, '')) + '</p>').join('');
}

// ── F：扫描件 OCR（Tesseract.js，全部自托管，离线可用）──────────
// 只认「画面上有字但没有文字层」的 PDF（扫描件）。字体没嵌入那种画面本来就是空白，
// OCR 也认不出东西——那种走文字重建（extractPdfText）。

let ocrBusy = false;

async function ensureTesseract() {
  await ensureLib('vendor/ocr/tesseract.min.js', 'Tesseract');
  return window.Tesseract;
}

function ocrStatus(text) {
  let el = document.getElementById('ocrStatus');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ocrStatus';
    el.className = 'notice';
    el.style.marginTop = '10px';
    const wrap = document.getElementById('readerWrap');
    if (wrap && wrap.parentNode) wrap.parentNode.insertBefore(el, wrap.nextSibling);
    else return;
  }
  el.textContent = text;
}

// 渲染一张约 1800px 宽的高清页给 OCR（屏幕画布只有 ~700px，认字太糊）
async function renderHiResPageCanvas(pageNo) {
  console.log('hiRes enter page=' + pageNo);
  await nativeLog('hiRes enter page=' + pageNo);
  const page = await RDR.pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.max(1.5, Math.min(4, 1800 / base.width));
  const vp = page.getViewport({ scale: scale });
  const hi = document.createElement('canvas');
  hi.width = Math.floor(vp.width);
  hi.height = Math.floor(vp.height);
  await nativeLog('hiRes canvas ' + hi.width + 'x' + hi.height);
  await page.render({ canvasContext: hi.getContext('2d'), viewport: vp }).promise;
  await nativeLog('hiRes rendered');
  return hi;
}

// 手机上的原生 OCR（A3）：走桥 ocr.image（PP-OCRv5 + ONNX Runtime）。
// 浏览器里没有原生桥，返回 null → 调用方退回 Tesseract（SPEC §4：电脑 = 网页 WASM 兜底）。
// §11（2026-12-02）：调用方能区分「这页真的没字」（null）和「桥报错了」（strict 时抛异常）。
// 以前一律吞成 null，手机上于是「原生失败 → 静默退 Tesseract → 转圈到底」，还看不出原因。
async function ocrCanvasNative(canvas, opts) {
  const strict = !!(opts && opts.strict);
  if (!nativePort()) return null;
  try {
    // JPEG 而不是 PNG：1800×2500 的文字页 PNG 常有几 MB，过桥还要 base64 (+33%)；
    // JPEG 0.92 对 OCR 没有可测差别，传输体积小一个量级（2026-11-16 改）。
    console.log('canvasNative in ' + canvas.width + 'x' + canvas.height + ' strict=' + strict);
    await nativeLog('canvasNative in ' + canvas.width + 'x' + canvas.height + ' strict=' + strict);
    const b64 = String(canvas.toDataURL('image/jpeg', 0.92)).replace(/^data:image\/jpeg;base64,/, '');
    console.log('toDataURL ok b64=' + b64.length);
    await nativeLog('toDataURL ok b64=' + b64.length);
    const t0 = Date.now();
    // P1（2026-12-03）：coreCall 把所有失败吞成 null，strict 根本接不到异常 ——
    // 真机 ok:false / 90s 超时都被当成「这页没字」，全转要等 3 页才停。
    // strict 直接走 nativeCall（ok:false / 超时都会 reject）；非 strict 保留原来的吞错语义。
    const args = { base64: b64, lang: 'zh' };
    const r = await (strict ? nativeCall('ocr.image', args, 90000) : coreCall('ocr.image', args, 90000));
    if (!r || typeof r.text !== 'string' || !r.text.trim()) return null;
    const lines = r.text.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return null;
    return { lines, ms: Number(r.ms) || (Date.now() - t0), boxes: Number(r.boxes) || 0, lowRes: !!r.lowRes };
  } catch (e) {
    if (strict) throw new Error('原生 OCR 失败：' + errText(e));
    return null;
  }
}

// §11：1800px 的画布在手机上就是几十 MB（RGBA 1800×2500 ≈ 18MB）。连转十页不放就是 OOM 退出，
// 所以每页用完立刻把尺寸归零 —— 这是给 GC 一个明确的「这块可以收了」信号。
function releaseCanvas(c) {
  if (!c) return;
  try { c.width = 0; c.height = 0; } catch { /* 已释放 */ }
}

// 识别结果落档（§3 第 3 级：每段标 ocr、覆盖率可见、同页重转是替换）
async function saveOcrPage(lines, ms, page, lowRes) {
  if (!window.ZConv || !RDR.key) return null;
  try {
    return await ZConv.upsertPageText({
      key: RDR.key,
      name: RDR.name || RDR.book?.name || '未命名材料',
      kind: 'pdf',
      page: page || RDR.page,
      lines,
      ms,
      total: RDR.total || 0,
      lowRes: !!lowRes,
      lang: 'zh',
    });
  } catch { return null; }
}

// 「全转」：从当前页开始连着 OCR 若干页（默认最多 10 页），每页并进同一份档案。
// 为什么要它：扫描件「覆盖了多少页、坏在哪几页」只有整段转完才说得清，单页转完看不出来。
async function ocrAllPages() {
  if (ocrBusy || !RDR.pdf) return;
  const from = RDR.page;
  const last = Math.min(RDR.total, from + 9);
  if (last > from && !(await inlineConfirm({
    title: '从第 ' + from + ' 页开始，连转 ' + (last - from + 1) + ' 页？\n每页几秒；抽不完整会如实标红。',
    okText: '开始连转',
  }))) return;
  // 全转是 WebView 里的长任务：息屏/切后台会被冻结，转一半就停。先申请屏幕常亮，
  // 并在结束时释放。浏览器不支持就照常转，只是别锁屏。
  let wake = null;
  try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch { /* ignore */ }
  ocrBusy = true;
  let done = 0;
  let failed = 0;
  let streak = 0;
  let lastReport = null;
  let stopped = '';
  try {
    for (let n = from; n <= last; n++) {
      ocrStatus('转第 ' + n + ' / ' + last + ' 页…（成功 ' + done + '，失败 ' + failed + '）');
      const hi = await renderHiResPageCanvas(n).catch(() => null);
      try {
        // §11（2026-12-02）：strict —— 原生报错（真机上崩机前兆）第一页就停，
        // 不再等「连续 3 页」，那种情况下根本没有第三页。空页（没认出字）仍按连续计数。
        const native = hi ? await ocrCanvasNative(hi, { strict: true }) : null;
        if (native && native.lines.length) {
          const saved = await saveOcrPage(native.lines, native.ms, n, native.lowRes);
          if (saved) lastReport = saved.archive.coverage;
          done++;
          streak = 0;
        } else {
          failed++;
          streak++;
          if (streak >= 3) break;          // 连着三页抽不到，别把电耗在这
        }
      } catch (e) {
        failed++;
        stopped = errText(e);              // 原生报错：带原因停下（别静默退 Tesseract）
        break;
      } finally {
        releaseCanvas(hi);                 // 每页 1800px 画布必须立刻放掉，不然连转十页就 OOM
      }
      // 让主线程喘口气：不插这个 await，十页渲染会连着占满，WebView 直接「无响应」
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    ocrBusy = false;
    try { if (wake) await wake.release(); } catch { /* ignore */ }
    const st = document.getElementById('ocrStatus');
    if (st) st.remove();
    RDR.textMode = false;
    if (done) renderReader();
    const cov = lastReport
      ? '；整份 ' + lastReport.pagesOk + '/' + lastReport.docPages + ' 页，失败 ' + lastReport.pagesFail + ' 页'
      : '';
    toast((stopped ? '全转中止：' + stopped + '；' : '全转结束：')
      + '成功 ' + done + ' 页，失败 ' + failed + ' 页' + cov);
  }
}

async function ocrCurrentPage() {
  if (ocrBusy) return;
  const canvas = document.getElementById('pdfCanvas');
  if (!canvas || !canvas.width) return toast('先把这一页渲染出来');
  ocrBusy = true;
  console.log('ocrCurrentPage enter page=' + RDR.page + ' canvas=' + canvas.width + 'x' + canvas.height);
  await nativeLog('ocrCurrentPage enter page=' + RDR.page + ' canvas=' + canvas.width + 'x' + canvas.height);
  // 2026-12-03 诊断：零张量 selftest 两档尺寸 —— 小图先过（证明 ORT 基本可用），再上真实尺寸。
  // 两档之间崩 = 与尺寸/内存相关；第一档就崩 = 纯 ORT/模型问题。
  for (const size of [{ w: 320, h: 320 }, { w: 1120, h: 1600 }]) {
    try {
      console.log('selftest start ' + size.w + 'x' + size.h);
      const st = await nativeCall('ocr.selftest', size, 180000);
      console.log('selftest ' + size.w + 'x' + size.h + ' ' + (st && st.result));
      await nativeLog('selftest ' + size.w + 'x' + size.h + ' ' + (st && st.result));
    } catch (e) {
      console.log('selftest err ' + size.w + 'x' + size.h + ' ' + (e && e.message));
      await nativeLog('selftest err ' + size.w + 'x' + size.h + ' ' + (e && e.message));
    }
  }
  try {
    // ① 手机：先试原生 PaddleOCR（准、快、离线）
    ocrStatus('正在用原生 OCR 识别…');
    let hi = null;
    try { hi = await renderHiResPageCanvas(RDR.page); } catch (e) { await nativeLog('hiRes FAIL ' + (e && e.message || e)); hi = null; }
    await nativeLog('hiRes result ' + (hi ? hi.width + 'x' + hi.height : 'null'));
    const native = hi ? await ocrCanvasNative(hi) : null;
    await nativeLog('native result ' + (native ? 'lines=' + native.lines.length : 'null'));
    if (native) {
      RDR.textLines = native.lines;
      RDR.textMode = true;
      const saved = await saveOcrPage(native.lines, native.ms, RDR.page, native.lowRes);
      const st = document.getElementById('ocrStatus');
      if (st) st.remove();
      renderReader();
      toast('识别完成：' + native.lines.length + ' 行 · ' + (native.ms / 1000).toFixed(1) + 's'
        + (saved ? '（已存进档案，可听）' : ''));
      return;
    }

    // ② 电脑/浏览器：退回 Tesseract（WASM，自托管）
    ocrStatus('正在准备识别引擎（首次约 9MB，之后走缓存）…');
    const T = await ensureTesseract();
    const worker = await T.createWorker(['chi_sim', 'eng'], 1, {
      workerPath: 'vendor/ocr/worker.min.js',
      corePath: 'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
      langPath: 'vendor/ocr/',
      logger: (m) => {
        if (m.status === 'recognizing text') ocrStatus('识别中… ' + Math.round((m.progress || 0) * 100) + '%');
        else if (m.status) ocrStatus(m.status + '…');
      },
    });
    try {
      ocrStatus('渲染高清页…');
      const hi2 = hi || await renderHiResPageCanvas(RDR.page);
      ocrStatus('识别中…');
      const { data } = await worker.recognize(hi2);
      const lines = String(data.text || '').split('\n').map((s) => s.trim()).filter(Boolean);
      if (!lines.length) throw new Error('这一页没认出文字');
      RDR.textLines = lines;
      RDR.textMode = true;
      const saved = await saveOcrPage(lines, 0, RDR.page, false);
      const st = document.getElementById('ocrStatus');
      if (st) st.remove();
      renderReader();
      toast('识别完成：' + lines.length + ' 行' + (saved ? '（已存进档案）' : ''));
    } finally {
      try { await worker.terminate(); } catch { /* 已结束 */ }
    }
  } catch (err) {
    ocrStatus('识别失败：' + err.message);
    toast('OCR 失败：' + err.message);
  } finally {
    ocrBusy = false;
  }
}

// ── 抓正文：多通道逐级降级 ────────────────────────────────
// 浏览器能不能读到跨域正文，取决于对方有没有开 CORS（跟翻不翻墙是两回事）。
// 所以按「最可能成功」的顺序挨个试，并在界面上标出这条材料是走哪条通道拿到的：
//   ① 维基类 → 官方 API 加 origin=*（维基显式允许跨域）
//   ② jina 阅读代理 → 把任意网页转成 markdown，响应放开了 CORS
//   ③ 直连 → GitHub raw、RFC、博查这类本身开了 CORS 的站
// 全失败就返回 null：那条材料只能当「仅摘要」，不许冒充正文。

const FULLTEXT_MIN = 400;      // 少于这个字数当没抓到

function wikiApiUrl(url) {
  try {
    const u = new URL(url);
    const m = /^\/wiki\/(.+)$/.exec(u.pathname);
    if (!m) return null;
    const title = decodeURIComponent(m[1]);
    const host = u.hostname;
    if (/wikipedia\.org$/.test(host)) {
      return host.replace(/^[a-z-]+\./, 'zh.') === host
        ? 'https://' + host + '/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1&format=json&origin=*&titles=' + encodeURIComponent(title)
        : null;
    }
    if (/wikisource\.org$/.test(host)) {
      return 'https://' + host + '/w/api.php?action=parse&prop=text&format=json&origin=*&page=' + encodeURIComponent(title);
    }
  } catch { /* 不是合法 URL */ }
  return null;
}

function absolutize(src, base) {
  try { return new URL(src, base).href; } catch { return ''; }
}

function htmlToReadableText(html, baseUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,nav,header,footer,aside,form,iframe,noscript,svg').forEach((n) => n.remove());
  // 图片：换成 markdown 占位，不然"思维导图"这类材料抓完只剩空壳
  doc.querySelectorAll('img').forEach((img) => {
    const raw = img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-original') || '';
    const abs = raw ? absolutize(raw, baseUrl || doc.baseURI) : '';
    const holder = doc.createElement('span');
    holder.textContent = abs && /^https?:/i.test(abs) ? String.fromCharCode(10, 10) + '![](' + abs + ')' + String.fromCharCode(10, 10) : '';
    img.replaceWith(holder);
  });
  // 粗暴正文提取：取文字最多的那个块（比整页 innerText 干净得多）
  let best = doc.body;
  let bestLen = 0;
  doc.querySelectorAll('article, main, #content, .content, #main, .post, .article').forEach((el) => {
    const len = (el.textContent || '').length;
    if (len > bestLen) { bestLen = len; best = el; }
  });
  const text = (best ? best.textContent : doc.body ? doc.body.textContent : '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n');
  return text.trim();
}

async function fetchWindow(url, timeoutMs, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, Object.assign({ signal: ctrl.signal }, opts || {}));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(timer); }
}

async function tryWikiApi(url) {
  const api = wikiApiUrl(url);
  if (!api) return null;
  const raw = await fetchWindow(api, 12000);
  const j = JSON.parse(raw);
  if (j.query && j.query.pages) {
    const p = Object.values(j.query.pages)[0];
    if (p && p.extract && p.extract.length > FULLTEXT_MIN) return { text: p.extract, via: '维基 API' };
    return null;
  }
  if (j.parse && j.parse.text && j.parse.text['*']) {
    const t = htmlToReadableText(j.parse.text['*'], url);
    if (t.length > FULLTEXT_MIN) return { text: t, via: '维基文库 API', imgs: 0 };
  }
  return null;
}

async function tryJina(url) {
  const raw = await fetchWindow('https://r.jina.ai/' + url, 12000);
  // jina 会在开头加 Title / URL Source / Markdown Content 几行
  const t = raw.replace(/^(Title|URL Source|Published Time|Markdown Content):[^\n]*\n/gm, '').trim();
  const imgs = (t.match(/!\[[^\]]*\]\(https?:/g) || []).length;
  if (t.length > FULLTEXT_MIN || imgs >= 2) return { text: t, via: '阅读代理', imgs: imgs };
  return null;
}

async function tryDirect(url) {
  const raw = await fetchWindow(url, 9000);
  const isHtml = /<\/html>|<\/body>/i.test(raw.slice(0, 4000));
  const t = isHtml ? htmlToReadableText(raw, url) : raw.trim();
  const imgs = (t.match(/!\[[^\]]*\]\(https?:/g) || []).length;
  if (t.length > FULLTEXT_MIN || imgs >= 2) return { text: t, via: '直连', imgs: imgs };
  return null;
}

async function fetchFullText(url) {
  // 顺序讲成本：直连最快（CORS 没开就立刻失败），阅读代理最慢（要绕一圈转发）
  const channels = [
    ['维基 API', () => tryWikiApi(url)],
    ['直连', () => tryDirect(url)],
    ['阅读代理', () => tryJina(url)],
  ];
  for (const [name, run] of channels) {
    try {
      const r = await run();
      if (r) return r;
    } catch { /* 换下一条通道 */ }
  }
  return null;
}

// ── 离线查词（ECDICT 英汉 / JMdict 日英，都是开放许可）──────────
// 词典以 gzip 存在 vendor/dict/，首次查词才下载（之后走 SW 缓存），浏览器本地解压解析。

const DICT = { en: null, ja: null, loading: {} };

async function loadDict(lang) {
  if (DICT[lang]) return DICT[lang];
  if (DICT.loading[lang]) return DICT.loading[lang];
  DICT.loading[lang] = (async () => {
    const res = await fetch('vendor/dict/' + lang + '.json.gz');
    if (!res.ok) throw new Error('词典下载失败 HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if (typeof DecompressionStream === 'undefined') throw new Error('这个浏览器不支持解压（需要较新的 Chrome/Edge）');
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    DICT[lang] = JSON.parse(text);
    return DICT[lang];
  })();
  try { return await DICT.loading[lang]; } finally { DICT.loading[lang] = null; }
}

const hasKanaOrKanji = (s) => /[぀-ヿ一-鿿]/.test(s);

function lookupIn(dict, q) {
  const key = String(q || '').trim();
  if (!key) return [];
  const out = [];
  if (dict[key]) out.push({ head: key, entry: dict[key], exact: true });
  if (out.length) return out;
  const lower = key.toLowerCase();
  // 英文：大小写不敏感 + 词形还原的粗匹配（去掉 s/ed/ing）
  const bases = [lower, lower.replace(/ies$/, 'y'), lower.replace(/es$/, ''), lower.replace(/s$/, ''),
    lower.replace(/ed$/, ''), lower.replace(/ing$/, ''), lower.replace(/ing$/, 'e')];
  for (const k of bases) {
    const hit = Object.keys(dict).find((w) => w.toLowerCase() === k);
    if (hit) { out.push({ head: hit, entry: dict[hit], exact: false }); break; }
  }
  return out;
}

function renderLookupResult(list, q, lang) {
  if (!list.length) {
    return '<div class="empty">没查到「' + esc(q) + '」。'
      + (lang === 'ja' ? '日语词典是常用词（3.8 万条），生僻词可能没有。' : '英汉词典收 6 万常用词，生僻词可能没有。')
      + '</div>';
  }
  return '<div class="list">' + list.map((r) => {
    const isJa = lang === 'ja';
    const phon = isJa ? (r.entry[0] || '') : (r.entry[0] || '');
    const tr = isJa ? (r.entry[2] || '') : (r.entry[1] || '');
    const pos = isJa ? (r.entry[1] || '') : (r.entry[2] || '');
    const tag = isJa ? '' : (r.entry[3] || '');
    const src = isJa ? '' : (r.entry[5] || '');
    return '<div class="it" style="align-items:flex-start;flex-direction:column;gap:6px">'
      + '<div style="width:100%"><b style="font-size:17px">' + esc(r.head) + '</b>'
      + (isJa && phon ? ' <span class="sub">' + esc(phon) + '</span>' : '')
      + (!isJa && phon ? ' <span class="sub">/' + esc(phon) + '/</span>' : '')
      + (pos ? ' <span class="tag">' + esc(pos) + '</span>' : '')
      + (tag ? ' <span class="tag">' + esc(tag) + '</span>' : '')
      + (src === 'ecdict' ? ' <span class="tag">释义:ECDICT</span>' : '')
      + '</div>'
      + '<div style="width:100%;font-size:14px;line-height:1.6">'
      + (isJa ? '<span class="sub">英文释义：</span>' : '') + esc(tr) + '</div>'
      + '<div class="row" style="width:100%;margin-top:4px">'
      + '<button class="btn ghost" data-add="' + esc(r.head) + '" style="width:auto;padding:6px 10px;font-size:12px">＋生词</button>'
      + '<button class="btn ghost" data-say="' + esc(r.head) + '" style="width:auto;padding:6px 10px;font-size:12px">🔊</button>'
      + '<button class="btn ghost" data-ask="' + esc(r.head) + '" style="width:auto;padding:6px 10px;font-size:12px">问 AI</button>'
      + '</div></div>';
  }).join('') + '</div>';
}

async function doLookup() {
  const q = (document.getElementById('lkQ') || {}).value || '';
  const box = document.getElementById('lkResult');
  const word = q.trim();
  if (!word) return;
  box.innerHTML = '<div class="empty"><span class="spin"></span> 正在查…</div>';
  try {
    const lang = hasKanaOrKanji(word) ? 'ja' : 'en';
    const dict = await loadDict(lang);
    const list = lookupIn(dict, word);
    box.innerHTML = renderLookupResult(list, word, lang);
    box.querySelectorAll('[data-add]').forEach((b) => {
      b.onclick = () => { if (addCardFromSelection(b.dataset.add)) { b.textContent = '已加入'; b.disabled = true; } };
    });
    box.querySelectorAll('[data-say]').forEach((b) => {
      b.onclick = () => speak(b.dataset.say, lang === 'ja' ? 'ja-JP' : 'en-US');
    });
    box.querySelectorAll('[data-ask]').forEach((b) => {
      b.onclick = () => askFromSelection(b.dataset.ask);
    });
  } catch (err) {
    box.innerHTML = '<div class="empty">查词失败：' + esc(err.message) + '</div>';
  }
}

function renderLookup(prefill) {
  view.innerHTML =
    '<div class="meta"><span>查词</span><span>离线词典</span></div>'
    + '<div class="row" style="margin:6px 0"><input class="t" id="lkQ" placeholder="英文单词 或 日语假名/汉字" value="' + esc(prefill || '') + '">'
    + '<button class="btn primary" id="lkGo" style="width:80px">查</button></div>'
    + '<div class="hint">英汉 12 万词（ECDICT，MIT）· 日英 3.8 万条（JMdict，CC-BY-SA）。首次查词下载约 3MB，之后离线可用。'
    + ' 要看权威释义（牛津/柯林斯）点<a href="https://dict.eudic.net/dicts/en/" target="_blank" rel="noopener" style="color:var(--acc)">欧路词典</a>。</div>'
    + '<div id="lkResult" style="margin-top:10px"></div>'
    + '<div class="row" style="margin-top:14px"><button class="btn ghost" id="lkBack">← 回阅读</button></div>';
  const go = () => doLookup();
  document.getElementById('lkGo').onclick = go;
  document.getElementById('lkQ').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  document.getElementById('lkBack').onclick = () => renderReader();
  if (prefill) doLookup();
  else document.getElementById('lkQ').focus();
}

// ── 网页/文字 → 学习材料（粘贴 & 分享进来）──────────────────
// 纯前端做不了"内嵌浏览器划词"（同源策略），但可以做到：
//   · 粘贴一条链接 → 抓正文 → 进阅读器
//   · 粘贴一段文字 → 直接成材料
//   · 从别的 App「分享」进来 → 走同一套导入

function looksLikeUrl(t) {
  return /^https?:\/\/\S+$/i.test(String(t || '').trim());
}

async function importFromText(raw, title) {
  const t = String(raw || '').trim();
  if (!t) return toast('没有内容');
  if (looksLikeUrl(t)) {
    toast('正在抓取网页正文…');
    let got = null;
    try { got = await fetchFullText(t); } catch { got = null; }
    if (!got) {
      renderPaste(t, '抓不到这个网页的正文（站点没开跨域、或需要登录）。可以把正文复制出来粘进去。');
      return;
    }
    importAsText([{ name: title || t.replace(/^https?:\/\//, '').slice(0, 40), url: t, full: got.text, via: got.via }],
      title || '网页', 1, '网页');
    return;
  }
  importAsText([{ name: title || '粘贴的内容', url: 'paste://', full: t, via: '粘贴' }], title || '粘贴', 1, '粘贴');
}

function renderPaste(prefill, note) {
  view.innerHTML =
    '<div class="meta"><span>粘贴 / 分享导入</span><span>链接或文字</span></div>'
    + '<div class="hint">粘一条网页链接（会抓正文；抓不到就把正文复制进来），或者直接粘一段文字。'
    + '导入后能分页阅读、选中存卡、生成知识点和自测题。</div>'
    + (note ? '<div class="notice">' + esc(note) + '</div>' : '')
    + '<textarea class="t" id="pasteBox" rows="8" style="height:auto;min-height:150px;font-size:14px;line-height:1.6"'
    + ' placeholder="https://… 或 一整段文字">' + esc(prefill || '') + '</textarea>'
    + '<div class="row" style="margin-top:10px"><button class="btn primary" id="pasteGo">导入</button>'
    + '<button class="btn" id="pasteClip">从剪贴板读</button></div>'
    + '<div class="row" style="margin-top:10px"><button class="btn ghost" id="pasteBack">← 回阅读</button></div>';
  document.getElementById('pasteBack').onclick = () => renderReader();
  document.getElementById('pasteGo').onclick = () => {
    const v = document.getElementById('pasteBox').value;
    importFromText(v);
  };
  document.getElementById('pasteClip').onclick = async () => {
    try {
      const t = await readClipText();
      document.getElementById('pasteBox').value = t;
      toast('已读入剪贴板内容');
    } catch (e) {
      toast('读不到剪贴板，长按输入框手动粘贴吧');
    }
  };
  view.scrollTop = 0;
}

let lastClipCheck = 0;
let lastImportedUrl = '';

// 从别的 App 切回来时，若剪贴板里有链接，给一条可点的提示（读不到就静默，不打扰）
async function checkClipboardHint() {
  if (Date.now() - lastClipCheck < 60000) return;
  if (!nativePort() && (!navigator.clipboard || !navigator.clipboard.readText)) return;
  try {
    const t = (await readClipText() || '').trim();
    if (!looksLikeUrl(t) || t === lastImportedUrl) return;
    lastClipCheck = Date.now();
    if (document.getElementById('clipBar')) return;
    const bar = document.createElement('div');
    bar.id = 'clipBar';
    bar.className = 'notice';
    bar.innerHTML = '剪贴板里有链接：' + esc(t.slice(0, 48)) + (t.length > 48 ? '…' : '')
      + '<div class="row" style="margin-top:8px">'
      + '<button class="btn ghost" id="clipGo" style="padding:7px 10px;font-size:13px">导入这篇</button>'
      + '<button class="btn ghost" id="clipNo" style="padding:7px 10px;font-size:13px">忽略</button></div>';
    view.insertBefore(bar, view.firstChild);
    document.getElementById('clipGo').onclick = () => { lastImportedUrl = t; bar.remove(); importFromText(t); };
    document.getElementById('clipNo').onclick = () => bar.remove();
  } catch { /* 没权限或需要手势：静默 */ }
}

async function pasteFromClipboard() {
  if (nativePort() || (navigator.clipboard && navigator.clipboard.readText)) {
    try {
      const t = await readClipText();
      if (t && t.trim()) { lastImportedUrl = t.trim(); return importFromText(t); }
    } catch { /* 需要用户手势或权限，退到手动粘贴 */ }
  }
  renderPaste('', '');
}

// App 里：pdf.js 画不出字时，让系统内核（PdfRenderer/pdfium）把每页渲染成图片
async function tryNativePdfRender() {
  if (!nativePort()) return false;
  toast('正在用系统内核渲染…');
  try {
    const r = await nativeCall('renderPdf', {}, 60000);
    if (!r || !r.pages || !r.pages.length) return false;
    RDR.nativePages = r.pages;
    RDR.kind = 'nativepdf';
    RDR.name = RDR.name || 'PDF（系统内核渲染）';
    renderReader();
    return true;
  } catch (e) {
    return false;
  }
}

// 全屏图片查看器：双指缩放 / 放大后单指拖动 / 双击 1x↔2x。
// 之前那版在页面里的小框内缩放，看起来像"框里裁着看"，不符合看图习惯；
// 现在整屏铺开，缩放和拖动都是针对整张图。
let ivState = null;

function openImageViewer(list, index = 0) {
  const pages = Array.isArray(list) ? list.filter(Boolean) : [list].filter(Boolean);
  if (!pages.length) return;
  closeImageViewer();
  let idx = Math.max(0, Math.min(pages.length - 1, index));
  let scale = 1, tx = 0, ty = 0;
  let startDist = 0, startScale = 1, startX = 0, startY = 0, startTx = 0, startTy = 0;
  let dragging = false, lastX = 0, lastY = 0, lastTap = 0;

  const box = document.createElement('div');
  box.id = 'imgViewer';
  box.style.cssText = 'position:fixed;inset:0;z-index:999;background:#000;display:flex;flex-direction:column';
  box.innerHTML =
    '<div style="display:flex;align-items:center;gap:10px;padding:10px 12px;color:#fff;font-size:13px">'
    + '<span id="ivLabel" style="flex:1">' + (idx + 1) + ' / ' + pages.length + '</span>'
    + '<span style="opacity:.6">双指缩放</span>'
    + '<button id="ivClose" style="background:#333;color:#fff;border:0;border-radius:6px;padding:6px 12px">关闭</button></div>'
    + '<div id="ivStage" style="flex:1;overflow:hidden;position:relative;touch-action:none">'
    + '<img id="ivImg" src="" alt="" style="position:absolute;left:50%;top:50%;max-width:100%;max-height:100%;transform:translate(-50%,-50%);will-change:transform">'
    + '</div>'
    + (pages.length > 1
      ? '<div style="display:flex;justify-content:space-between;padding:10px 16px">'
        + '<button id="ivPrev" style="background:#333;color:#fff;border:0;border-radius:6px;padding:8px 16px">‹ 上一页</button>'
        + '<button id="ivNext" style="background:#333;color:#fff;border:0;border-radius:6px;padding:8px 16px">下一页 ›</button></div>'
      : '');
  document.body.appendChild(box);
  document.body.style.overflow = 'hidden';

  const stage = box.querySelector('#ivStage');
  const img = box.querySelector('#ivImg');
  bindImageActions(img, { kind: 'image', src: pages[idx], name: RDR.name || 'image', pages, index: idx });
  ivState = { box: box };

  const apply = () => {
    img.style.transform = 'translate(calc(-50% + ' + tx + 'px), calc(-50% + ' + ty + 'px)) scale(' + scale + ')';
  };
  const fit = () => {
    img.src = pages[idx];
    scale = 1; tx = 0; ty = 0; apply();
    const label = box.querySelector('#ivLabel');
    if (label) label.textContent = (idx + 1) + ' / ' + pages.length;
  };
  fit();

  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      startDist = dist(e.touches) || 1;
      startScale = scale;
      startX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      startY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      startTx = tx; startTy = ty;
      dragging = false;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        scale = scale > 1 ? 1 : 2;
        tx = 0; ty = 0;
        apply();
        lastTap = 0;
        return;
      }
      lastTap = now;
      dragging = true;
      lastX = e.touches[0].clientX;
      lastY = e.touches[0].clientY;
    }
  }, { passive: true });

  stage.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2) {
      e.preventDefault();
      scale = Math.min(5, Math.max(1, startScale * (dist(e.touches) / startDist)));
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      tx = startTx + (cx - startX);
      ty = startTy + (cy - startY);
      apply();
    } else if (e.touches.length === 1 && dragging && scale > 1) {
      e.preventDefault();
      const t = e.touches[0];
      tx += t.clientX - lastX;
      ty += t.clientY - lastY;
      lastX = t.clientX; lastY = t.clientY;
      apply();
    }
  }, { passive: false });

  stage.addEventListener('touchend', (e) => {
    if (e.touches.length === 0) { dragging = false; startDist = 0; }
  }, { passive: true });

  box.querySelector('#ivClose').onclick = () => closeImageViewer();
  const prev = box.querySelector('#ivPrev');
  const next = box.querySelector('#ivNext');
  if (prev) prev.onclick = () => { idx = (idx - 1 + pages.length) % pages.length; fit(); };
  if (next) next.onclick = () => { idx = (idx + 1) % pages.length; fit(); };
}

function closeImageViewer() {
  if (ivState && ivState.box) ivState.box.remove();
  document.body.style.overflow = '';
  ivState = null;
}

// 就地双指缩放：直接放大图片本身，放大后单指平移。
// 容器不裁剪（overflow visible），所以不会出现"框里裁着看"的观感。
function attachZoomPan(wrap, img) {
  let scale = 1, tx = 0, ty = 0;
  let startDist = 0, startScale = 1, startX = 0, startY = 0, startTx = 0, startTy = 0;
  let dragging = false, lastX = 0, lastY = 0;

  const apply = () => {
    img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    img.style.transformOrigin = 'center center';
  };
  const reset = () => { scale = 1; tx = 0; ty = 0; apply(); };
  wrap.__zoomReset = reset;

  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  wrap.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      startDist = dist(e.touches) || 1;
      startScale = scale;
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      startX = cx; startY = cy; startTx = tx; startTy = ty;
      dragging = false;
    } else if (e.touches.length === 1) {
      dragging = true;
      lastX = e.touches[0].clientX;
      lastY = e.touches[0].clientY;
    }
  }, { passive: true });

  wrap.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2) {
      e.preventDefault();
      scale = Math.min(4, Math.max(1, startScale * (dist(e.touches) / startDist)));
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      tx = startTx + (cx - startX);
      ty = startTy + (cy - startY);
      apply();
    } else if (e.touches.length === 1 && dragging && scale > 1) {
      e.preventDefault();
      const t = e.touches[0];
      tx += t.clientX - lastX;
      ty += t.clientY - lastY;
      lastX = t.clientX; lastY = t.clientY;
      apply();
    }
  }, { passive: false });

  wrap.addEventListener('touchend', (e) => {
    if (e.touches.length === 0) { dragging = false; startDist = 0; }
  }, { passive: true });
}

// Markdown 里「单换行」渲染出来是空格 —— 思源会把整段压成一行。
// 所以送出去之前，每个换行都升格成空行（段落分隔），多余的合并。
function paragraphize(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n+/g, '\n')
    .replace(/\n/g, '\n\n')
    .trim();
}

// 原生长按菜单调用这里的动作（网页右侧浮栏已撤掉，动作都在长按菜单里）
// 壳的「存入思源」会问这个：当前在读什么？（没有可存的内容就返回 null）
window.__zenusCurrentDoc = function () {
  try {
    if (RDR.book && RDR.book.chapters && RDR.book.chapters[RDR.ch]) {
      const ch = RDR.book.chapters[RDR.ch];
      const text = ch.text || (ch.html ? ch.html.replace(/<[^>]+>/g, '') : '');
      return JSON.stringify({
        title: RDR.book.name + ' · ' + (ch.title || ('第 ' + (RDR.ch + 1) + ' 节')),
        markdown: paragraphize(text),
      });
    }
    if (RDR.kind === 'nativepdf' && RDR.textLines && RDR.textLines.length) {
      return JSON.stringify({ title: RDR.name || 'PDF', markdown: paragraphize(RDR.textLines.join('\n')) });
    }
    if (RDR.textMode && RDR.textLines && RDR.textLines.length) {
      return JSON.stringify({ title: RDR.name || 'PDF', markdown: paragraphize(RDR.textLines.join('\n')) });
    }
    if (RDR.kind === 'image' && RDR.textLines && RDR.textLines.length) {
      return JSON.stringify({ title: (RDR.name || '图片') + '（识别文字）', markdown: paragraphize(RDR.textLines.join('\n')) });
    }
    return null;
  } catch (e) { return null; }
};

window.__zenusMenu = function (which) {
  try {
    if (which === 'full') openImageViewer(RDR.nativePages || [RDR.srcUrl], RDR.npIndex || 0);
    else if (which === 'ocr') ocrImage();
    else if (which === 'viz') (RDR.pdf ? visionFromPdfPage() : visionFromImage());
    else if (which === 'kp') showPoints();
    else if (which === 'save') saveImageAs(RDR.srcUrl || (RDR.nativePages || [])[RDR.npIndex || 0], RDR.name);
    else if (which === 'close') {
      if (nativePort()) nativeCall('clearPending', {}, 3000).catch(() => {});
      RDR.nativePages = null; resetBook(); renderReader();
    }
    return true;
  } catch (e) { return false; }
};

// 图片的「长按菜单」：浏览器默认弹的是自己的上下文菜单（blob: 链接、另存为…），
// 在 App 里那些动作大多是死的。这里接管成长按弹出我们自己的动作面板。
function showImageActions(ctx) {
  closeImageActions();
  const panel = document.createElement('div');
  panel.id = 'imgActions';
  panel.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.45);display:flex;align-items:flex-end';
  const btn = (id, label) =>
    '<button id="' + id + '" style="flex:1;min-width:30%;background:#2b313b;color:#eee;border:0;'
    + 'border-radius:10px;padding:12px 8px;font-size:14px;margin:4px">' + label + '</button>';
  panel.innerHTML =
    '<div style="width:100%;background:#1b1f26;border-radius:16px 16px 0 0;padding:14px">'
    + '<div style="color:#bbb;font-size:12px;margin:0 4px 8px">图片操作</div>'
    + '<div style="display:flex;flex-wrap:wrap">'
    + btn('iaFull', '全屏看')
    + btn('iaSave', '另存为')
    + (ctx.kind === 'image' ? btn('iaOcr', '识别文字') + btn('iaViz', '看图出题') + btn('iaKp', '知识点') : '')
    + btn('iaShare', '分享')
    + btn('iaClose', '取消')
    + '</div></div>';
  document.body.appendChild(panel);
  panel.onclick = (e) => { if (e.target === panel) closeImageActions(); };
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = () => { closeImageActions(); fn(); }; };
  on('iaFull', () => openImageViewer(ctx.pages || [ctx.src], ctx.index || 0));
  on('iaSave', () => saveImageAs(ctx.src, ctx.name));
  on('iaOcr', () => ocrImage());
  on('iaViz', () => visionFromImage());
  on('iaKp', () => showPoints());
  on('iaShare', () => {
    if (navigator.share) navigator.share({ url: ctx.src }).catch(() => {});
    else toast('这个环境不支持分享');
  });
  on('iaClose', () => {});
}

function closeImageActions() {
  const el = document.getElementById('imgActions');
  if (el) el.remove();
}

// 另存为：把图片落成文件（App 里 WebView 的 blob 下载钩子会接住）
function saveImageAs(src, name) {
  if (!src) return;
  try {
    const a = document.createElement('a');
    a.href = src;
    a.download = (name || 'image') + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('已保存到下载目录');
  } catch (e) {
    toast('保存失败：' + e.message);
  }
}

// 让图片长按走我们自己的面板，而不是浏览器的 blob 菜单
function bindImageActions(img, ctx) {
  if (!img || img.dataset.actBound) return;
  img.dataset.actBound = '1';
  img.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showImageActions(ctx);
  });
}

// ── 书架 ─────────────────────────────────────────────
// 统一入口：本地文件、网页材料、以后的书源书籍都往这里放。
// 数据源就是材料库（IndexedDB），不另建一份，避免"两处各记一套"。
let sources = loadJSON(LS.sources, []);

// ── 书源存储：localStorage 装不下上千个（一个源约 19KB，5MB 就到顶）──
// 以 IndexedDB 为准，localStorage 只做小体量镜像（兼容旧版本/冒烟测试）。
const SRC_DB = 'zenus_sources';
const SRC_STORE = 'kv';
function srcDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SRC_DB, 1);
    // 同 idbOpen：坏掉的 IndexedDB 会让 open() 永不回调，书源页就永远「加载中」
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB 打开超时（' + SRC_DB + '）'));
    }, 8000);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SRC_STORE)) db.createObjectStore(SRC_STORE);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (settled) { try { req.result.close(); } catch (e) { /* 忽略 */ } return; }
      settled = true;
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(req.error);
    };
    req.onblocked = () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB 被占用（' + SRC_DB + '）'));
    };
  });
}
async function srcSave() {
  let saved = 0;
  try {
    const db = await srcDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SRC_STORE, 'readwrite');
      const store = tx.objectStore(SRC_STORE);
      store.clear();                    // 一条一个记录：坏一条不连累整份
      sources.forEach((x, i) => {
        store.put(x, (x && x.url) ? ('u:' + x.url) : ('i:' + i));
        saved++;
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    });
    state.srcErr = '';
  } catch (e) {
    state.srcErr = (e && e.message) || String(e);
  }
  if (sources.length <= 300) {
    try { saveJSON(LS.sources, sources); } catch (e) { /* 配额：大合集本来就不写本地 */ }
  }
  return saved;
}

async function srcLoad() {
  try {
    const db = await srcDb();
    const all = await new Promise((resolve, reject) => {
      const tx = db.transaction(SRC_STORE, 'readonly');
      const req = tx.objectStore(SRC_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    // 旧版本把整份数组塞在一个记录里：读回来时摊平，别让老用户丢数据
    const flat = [];
    all.forEach((x) => {
      if (Array.isArray(x)) x.forEach((y) => flat.push(y));
      else if (x) flat.push(x);
    });
    const list = flat.filter((x) => x && (x.url || x.name));
    if (list.length) { sources = list; return; }
  } catch (e) {
    state.srcErr = (e && e.message) || String(e);
  }
  sources = loadJSON(LS.sources, []);
}

async function srcClearAll() {
  sources = [];
  try {
    const db = await srcDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SRC_STORE, 'readwrite');
      tx.objectStore(SRC_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* 清不掉也把内存清了 */ }
  try { localStorage.removeItem(LS.sources); } catch (e) { /* ignore */ }
  state.srcErr = '';
}

// ── 体检结果落盘（独立 IndexedDB；不能塞进 zenus_sources：srcSave() 会 clear() 主库）──
// 164 个源串行跑要 1.5–2.5 小时，WebView 切后台/息屏就 reload，不落盘等于永远跑不完。
const TEST_DB = 'zenus_src_test';
const TEST_STORE = 'kv';

function testDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TEST_DB, 1);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('IndexedDB 打开超时（' + TEST_DB + '）'));
    }, 8000);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TEST_STORE)) db.createObjectStore(TEST_STORE);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (settled) { try { req.result.close(); } catch (e) { /* 忽略 */ } return; }
      settled = true;
      resolve(req.result);
    };
    req.onerror = () => { clearTimeout(timer); if (!settled) { settled = true; reject(req.error); } };
    req.onblocked = () => { clearTimeout(timer); if (!settled) { settled = true; reject(new Error('IndexedDB 被占用')); } };
  });
}

async function srcTestPut(url, rec) {
  if (!url) return;
  try {
    const db = await testDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(TEST_STORE, 'readwrite');
      tx.objectStore(TEST_STORE).put(rec, 't:' + url);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    });
  } catch (e) { /* 落盘失败不影响本轮测试；导出时再提示 */ }
}

async function srcTestLoad() {
  let loaded = 0;
  try {
    const db = await testDb();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(TEST_STORE, 'readonly');
      const req = tx.objectStore(TEST_STORE).openCursor();
      const out = [];
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve(out);
        out.push([String(cur.key), cur.value]);
        cur.continue();
      };
      req.onerror = () => reject(req.error);
    });
    rows.forEach(([key, value]) => {
      if (key.startsWith('t:') && value) { SRC_TEST[key.slice(2)] = value; loaded++; }
      if (key === 'meta:round' && value) setTestRoundStart(value.startedAt || '', false);
    });
  } catch (e) { /* 读不到就当没测过 */ }
  // 老数据没有 meta：用最早一条 at 兜底，别让 STARTED_AT 是空的
  if (!SRC_TEST_META.startedAt) {
    const times = Object.keys(SRC_TEST).map((k) => SRC_TEST[k] && SRC_TEST[k].at).filter(Boolean);
    if (times.length) setTestRoundStart(isoStamp(new Date(Math.min.apply(null, times))), false);
  }
  return loaded;
}

// 本轮开跑时间：落盘，跨 reload 保持；「重置体检」会清掉
function isoStamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const tz = (off >= 0 ? '+' : '-') + p(Math.floor(Math.abs(off) / 60)) + ':' + p(Math.abs(off) % 60);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T'
    + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + tz;
}

function setTestRoundStart(iso, persist) {
  SRC_TEST_META.startedAt = iso || '';
  if (persist) srcTestMetaPut().catch(() => {});
}

async function srcTestMetaPut() {
  try {
    const db = await testDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(TEST_STORE, 'readwrite');
      tx.objectStore(TEST_STORE).put({ startedAt: SRC_TEST_META.startedAt, build: BUILD }, 'meta:round');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignore */ }
}

async function srcTestClear() {
  Object.keys(SRC_TEST).forEach((k) => { delete SRC_TEST[k]; });
  try {
    const db = await testDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(TEST_STORE, 'readwrite');
      tx.objectStore(TEST_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignore */ }
  setTestRoundStart('', false);
}

// 2026-11-15：材料书架已并入底部「书架」（renderShelfTab），不再单独渲染一套列表。
// 保留这个名字给内部调用（书源管理返回、重抓/删除后重绘），避免十几处调用点全改。
async function renderShelf() { return renderShelfTab(); }

// 旧版抓取的材料是「整章压成一行」（v46 之前 text() 把段落拼平了）。
// 这类材料没法事后补分段——正文里本来就没有换行信息，只能按书源重抓一遍。
function flatWarn(r) {
  if (!r || !r.chapters || !r.chapters.length) return false;
  const t = String(r.chapters[0].text || '');
  return t.length > 400 && t.indexOf('\n') < 0;
}

async function refetchMaterial(id, btn) {
  if (!nativePort()) { toast('重抓要在 App 里用'); return; }
  let all = [];
  try { all = await matAll(); } catch { return; }
  const rec = all.find((x) => x.id === id);
  if (!rec || !rec.origin) { toast('这份材料没有书源信息，重抓不了'); return; }
  // 老材料只存了书源名字，没存规则；按名字回到书源列表里找
  let raw = rec.origin.raw || null;
  if (!raw) {
    const byName = sources.find((s) => s.name === rec.origin.source && s.raw);
    raw = byName ? byName.raw : null;
  }
  if (!raw) { toast('找不到对应书源，请先在「书源管理」里导入，再重抓'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '重抓中…'; }
  try {
    const info = await nativeCall('bookInfo', { source: raw, url: rec.origin.bookUrl }, 40000);
    const tocUrl = (info && info.tocUrl) || rec.origin.tocUrl || rec.origin.bookUrl;
    const toc = await nativeCall('bookToc', { source: raw, url: tocUrl }, 40000);
    if (!toc || !toc.length) throw new Error('目录是空的');
    const want = Math.min(BOOK_BATCH, toc.length);
    const urls = toc.slice(0, want).map((c) => c.url).filter(Boolean);
    const got = await nativeCall('bookChapters', { source: raw, urls, limit: want }, 120000);
    const chapters = [];
    (got || []).forEach((g, i) => {
      if (!g || !g.text) return;
      const t = (toc[i] && toc[i].title) || ('第 ' + (i + 1) + ' 章');
      chapters.push({ title: ((rec.name || '') + ' · ' + t).trim(), text: g.text, url: g.url || (toc[i] && toc[i].url) || '' });
    });
    if (!chapters.length) throw new Error('没抓到正文');
    const payload = JSON.stringify(chapters);
    await matPut({
      ...rec,
      chapters,
      bytes: payload.length,
      savedAt: Date.now(),
      origin: { ...rec.origin, tocUrl },
    });
    toast('已重抓 ' + chapters.length + ' 章（带分段）');
    renderShelf();
  } catch (e) {
    toast('重抓失败：' + (e.message || e));
    if (btn) { btn.disabled = false; btn.textContent = '重抓'; }
  }
}

// 书源管理：导入 / 测试连通性 / 按规则搜一本书放进书架。
// 规则解析在原生侧（ZenusBookSource.kt）——网页 fetch 别人的站会被 CORS 挡死，只能走桥。
const SRC_TEST = {};   // url -> { ok, search, toc, content, stage, error, at }：落盘见 srcTestPut
const SRC_TEST_META = { startedAt: '' };  // 本轮第一个源开跑的时间（ISO），随结果一起落盘

// 测试进行中的状态：renderSourceManager() 会整块重建页面，循环**不能**再持有旧节点引用。
// 进度/禁用态全部从这里渲染，循环只改状态 → 重建多少次进度都不会停，也不会被点出第二个循环。
const SRC_TESTING = { running: false, done: 0, total: 0, ok: 0, bad: 0, tested: 0, all: 0, finishedAt: 0 };

function testButtonLabel() {
  return SRC_TESTING.running ? ('测试中 ' + SRC_TESTING.done + '/' + SRC_TESTING.total) : '测试全部';
}

function testProgressText() {
  if (SRC_TESTING.running) {
    return SRC_TESTING.done + '/' + SRC_TESTING.total + ' · 可用 ' + SRC_TESTING.ok
      + ' / 不可用 ' + SRC_TESTING.bad + ' · 已测 ' + SRC_TESTING.tested + '/' + SRC_TESTING.all;
  }
  if (SRC_TESTING.finishedAt) {
    return '上一轮：可用 ' + SRC_TESTING.ok + ' / 不可用 ' + SRC_TESTING.bad
      + ' · 已测 ' + SRC_TESTING.tested + '/' + SRC_TESTING.all;
  }
  const n = Object.keys(SRC_TEST).length;
  return n ? ('已测 ' + n + ' 个，继续点「测试全部」接着跑') : '';
}

function syncTestUi() {
  const btn = document.getElementById('srcTestAll');
  if (btn) { btn.disabled = SRC_TESTING.running; btn.textContent = testButtonLabel(); }
  const msg = document.getElementById('srcTestMsg');
  if (msg) msg.textContent = testProgressText();
}

function renderSourceManager() {
  window.__zenusMenuBoxMode = '';
  const badge = (s) => {
    const st = SRC_TEST[s.url];
    if (!st) return '';
    return st.ok
      ? ' <span class="sub" style="color:#2a7">✅ ' + esc(st.msg) + '</span>'
      : ' <span class="sub" style="color:#c33" title="' + esc(st.msg) + '">❌ 不可用</span>';
  };
  const rows = sources
    .map((src, i) => ({ src: src, i: i }))
    .filter((x) => !state.onlyFreeSources || !needLogin(x.src))
    .map((x) => {
      const src = x.src;
      const i = x.i;
      return '<div class="it" style="display:flex;align-items:center;gap:8px">'
    + '<div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
    + esc(src.name || '未命名书源')
    + ' <span class="sub">[' + sourceTypeLabel(src.type) + ']</span>'
    + (needLogin(src) ? ' <span class="sub" style="color:#c60">🔑</span>' : '')
    + badge(src)
    + (Number(src.type) === 2 ? ' <span class="sub" style="color:#c60">（漫画源暂不支持正文）</span>' : '')
    + (src.raw ? '' : ' <span class="sub">（旧版只存了名字，请重新导入）</span>') + '</div>'
    + '<div class="sub">' + esc(src.url || '') + '</div></div>'
    + (needLogin(src)
      ? '<button class="btn ghost" data-slogin="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">登录</button>'
      : '')
    + (src.raw && src.raw.exploreUrl
      ? '<button class="btn ghost" data-sexp="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">发现</button>'
      : '')
    + '<button class="btn ghost" data-svars="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">变量</button>'
    + '<button class="btn ghost" data-sopen="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">源站</button>'
    + '<button class="btn ghost" data-stest="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">测试</button>'
    + '<button class="btn ghost" data-sdel="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">删除</button></div>';
    })
    .join('');
  const pickOptions = sources.length
    ? sources.map((s, i) => '<option value="' + i + '">' + esc(s.name || ('书源 ' + (i + 1))) + '</option>').join('')
    : '<option value="-1">（先导入书源）</option>';
  view.innerHTML =
    '<div class="meta"><span>书源管理</span><span>' + sources.length + ' 个'
    + (state.srcErr ? ' · 存储异常' : '') + '</span></div>'
    + '<div class="hint">粘贴 Legado 书源 JSON（数组 / 单个对象 / {"sourceUrls":[…] } 合集都行），'
    + '也可以直接粘一条 <b>http 合集地址</b>（在 App 里用原生拉，网页 fetch 会被跨域挡住）。'
    + '导入后点「测试」看连通性；下面选一个源、输入书名即可搜索，把书加入书架。</div>'
    + '<textarea class="t" id="srcBox" rows="6" style="height:auto;min-height:120px;font-size:12px"'
    + ' placeholder="粘贴书源 JSON 数组，或一条 http(s) 合集地址"></textarea>'
    + '<div class="row" style="margin-top:8px"><button class="btn primary" id="srcAdd">导入书源</button>'
    + '<button class="btn" id="srcCat">源仓库</button>'
    + '<button class="btn" id="srcFile">从文件导入</button>'
    + '<button class="btn ghost" id="srcOnlyFree" style="width:auto;padding:0 10px">'
    + (state.onlyFreeSources ? '显示全部' : '只看免登录') + '</button>'
    + '<button class="btn ghost" id="srcReset">清空</button>'
    + '<button class="btn ghost" id="srcBack">← 回书架</button></div>'
    + '<input type="file" id="srcFileInput" accept=".json,.txt,application/json,text/plain" style="display:none">'
    + '<div class="row" style="margin-top:8px;flex-wrap:wrap;gap:8px">'
    + '<button class="btn ghost" id="srcTestAll" style="width:auto;padding:0 12px"'
    + (SRC_TESTING.running ? ' disabled' : '') + '>' + esc(testButtonLabel()) + '</button>'
    + '<button class="btn ghost" id="srcDelBad" style="width:auto;padding:0 12px">删不可用</button>'
    + '<button class="btn ghost" id="srcExport" style="width:auto;padding:0 12px">导出体检结果</button>'
    + '<button class="btn ghost" id="srcTestReset" style="width:auto;padding:0 12px">重置体检</button>'
    + '<span class="sub" id="srcTestMsg" style="align-self:center;flex:1">' + esc(testProgressText()) + '</span></div>'
    + '<div class="row" style="margin-top:12px;gap:8px;flex-wrap:nowrap">'
    + '<select class="t" id="srcPick" style="flex:1;height:36px;min-height:36px;padding:4px 8px;font-size:12px">'
    + pickOptions + '</select>'
    + '<input class="t" id="srcKey" placeholder="书名或作者" style="flex:1.2;height:36px;min-height:36px;padding:6px 10px">'
    + '<button class="btn primary" id="srcSearch" style="width:auto;padding:0 14px">搜索</button>'
    + '<button class="btn ghost" id="srcScope" style="width:auto;padding:0 10px;white-space:nowrap">范围：当前源</button></div>'
    + '<div id="srcResults"></div>'
    + (rows || '<div class="empty" style="margin-top:14px">还没有书源</div>');
  document.getElementById('srcBack').onclick = () => renderShelf();
  document.getElementById('srcOnlyFree').onclick = () => {
    state.onlyFreeSources = !state.onlyFreeSources;
    renderSourceManager();
  };
  document.getElementById('srcReset').onclick = async () => {
    if (!(await inlineConfirm({ title: '清空全部书源？不可撤销。', okText: '清空', danger: true }))) return;
    await srcClearAll();
    toast('已清空');
    renderSourceManager();
  };
  document.getElementById('srcCat').onclick = () => { CAT.page = 1; loadCatalogPage(true); };
  document.getElementById('srcTestAll').onclick = () => testAllSources();
  document.getElementById('srcDelBad').onclick = () => deleteBadSources();
  document.getElementById('srcExport').onclick = () => exportSourceMatrix();
  document.getElementById('srcTestReset').onclick = async () => {
    if (!(await inlineConfirm({
      title: '清空全部体检记录？下次「测试全部」会从第一个源重跑。',
      okText: '清空',
      danger: true,
    }))) return;
    await srcTestClear();
    toast('体检记录已清空');
    renderSourceManager();
  };
  // 从文件导入：电脑上整理好的大合集（几百上千个源）不用再贴到文本框里
  document.getElementById('srcFile').onclick = () => document.getElementById('srcFileInput').click();
  document.getElementById('srcFileInput').onchange = async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) return;
    toast('读取 ' + f.name + '…');
    try {
      const text = await f.text();
      const r = await importSources(text);
      if (r.error) toast(r.error);
      else toast('从文件导入：新增 ' + r.added + ' 个' + (r.upgraded ? '（升级 2.0 老格式 ' + r.upgraded + ' 个）' : ''));
      renderSourceManager();
    } catch (e) {
      toast('读取失败：' + (e.message || e));
    }
  };
  document.getElementById('srcAdd').onclick = async () => {
    const raw = document.getElementById('srcBox').value.trim();
    if (!raw) return toast('先粘贴书源 JSON 或合集地址');
    const btn = document.getElementById('srcAdd');
    btn.disabled = true;
    try {
      const r = await importSources(raw);
      if (r.error) return toast(r.error);
      toast('导入 ' + r.added + ' 个书源' + (r.collections ? '（展开 ' + r.collections + ' 个合集）' : ''));
      renderSourceManager();
    } finally {
      btn.disabled = false;
    }
  };
  view.querySelectorAll('[data-stest]').forEach((el) => {
    el.onclick = () => testSource(Number(el.dataset.stest));
  });
  view.querySelectorAll('[data-sexp]').forEach((el) => {
    el.onclick = () => openExplore(Number(el.dataset.sexp));
  });
  view.querySelectorAll('[data-svars]').forEach((el) => {
    el.onclick = () => editSourceVars(Number(el.dataset.svars));
  });
  view.querySelectorAll('[data-slogin]').forEach((el) => {
    el.onclick = () => openSourceLogin(Number(el.dataset.slogin));
  });
  view.querySelectorAll('[data-sopen]').forEach((el) => {
    el.onclick = () => {
      const s = sources[Number(el.dataset.sopen)];
      // 很多源的 bookSourceUrl 只是**接口地址**（比如 cyj.vv9v.cn，根路径直接回 {"code":-1,"msg":"Cannot GET /"}），
      // 不是能读的网页。先提醒一句，免得以为是 App 坏了。
      if (/^https?:\/\/[^/]+\/?$/i.test(String(s.url || ''))) {
        toast('这是源站地址。若打开是 JSON 或报错，说明它只是接口；读正文请用「搜索 → 浏览器打开」');
      }
      openInBrowser(s.url);
    };
  });
  view.querySelectorAll('[data-sdel]').forEach((el) => {
    el.onclick = async () => {
      sources.splice(Number(el.dataset.sdel), 1);
      renderSourceManager();
      await srcSave();
      if (state.srcErr) toast('保存失败：' + state.srcErr);
      else toast('已删除，剩 ' + sources.length + ' 个');
    };
  });
  document.getElementById('srcSearch').onclick = async () => {
    const pickEl = document.getElementById('srcPick');
    const idx = Number(pickEl ? pickEl.value : -1);
    const picked = sources[idx];
    if (picked && needLogin(picked) && nativePort()) {
      try {
        const v = await nativeCall('loginVars', { url: picked.url }, 4000);
        if (!v || !v.has) toast('这个源要登录：先点「登录」，否则多半 401');
      } catch { /* 忽略 */ }
    }
    const pick = document.getElementById('srcPick');
    const key = (document.getElementById('srcKey').value || '').trim() || '斗破苍穹';
    // 范围开关：一个源 / 全部源（2026-11-12 补，Legado 的默认行为是搜全部）
    if (SEARCH_SCOPE === 'all') { searchAllSources(key); return; }
    searchInSource(Number(pick ? pick.value : -1), key);
  };
  const scopeBtn = document.getElementById('srcScope');
  if (scopeBtn) {
    scopeBtn.textContent = SEARCH_SCOPE === 'all' ? '范围：全部源' : '范围：当前源';
    scopeBtn.className = 'btn ' + (SEARCH_SCOPE === 'all' ? 'primary' : 'ghost');
    scopeBtn.onclick = () => {
      SEARCH_SCOPE = SEARCH_SCOPE === 'all' ? 'one' : 'all';
      scopeBtn.textContent = SEARCH_SCOPE === 'all' ? '范围：全部源' : '范围：当前源';
      scopeBtn.className = 'btn ' + (SEARCH_SCOPE === 'all' ? 'primary' : 'ghost');
    };
  }
  view.scrollTop = 0;
}

// ── 书源库 / 一键导入 ────────────────────────────────
// 对齐 Legado 的三种导入形态（见 legado-E 的 ImportBookSourceViewModel）：
//   1) 单个书源对象  2) 书源数组  3) {"sourceUrls": ["https://…"]}  —— 合集/订阅清单
// 合集里还可能套合集，这里用队列展开（上限 800，防止误导入把页面撑死）。

function normalizeSourcePayload(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data.filter(Boolean);
  if (typeof data === 'object') {
    if (Array.isArray(data.sourceUrls)) {
      return data.sourceUrls.filter(Boolean).map((u) => ({ __collectionUrl: String(u) }));
    }
    if (data.bookSourceUrl || data.bookSourceName) return [data];
  }
  return [];
}

// 阅读 2.0 的老格式：规则是**扁平字段**（ruleSearchList / ruleSearchName / ruleBookContent…）；
// 3.0 改成 ruleSearch / ruleBookInfo / ruleToc / ruleContent 四个对象。
// 实测：老格式源在 3.x 里打不开，就是差这次改名。这里做等价映射（选择器语法两边一样）。
function upgradeV2Source(s) {
  if (!s || typeof s !== 'object') return s;
  if (s.ruleSearch && (s.ruleSearch.bookList || s.ruleSearch.name)) return s;   // 已经 3.0
  if (!s.ruleSearchList && !s.ruleBookContent && !s.ruleChapterList) return s;  // 不像 2.0
  const g = (k) => (typeof s[k] === 'string' ? s[k] : '');
  s.ruleSearch = {
    bookList: g('ruleSearchList'),
    name: g('ruleSearchName'),
    author: g('ruleSearchAuthor'),
    kind: g('ruleSearchKind'),
    lastChapter: g('ruleSearchLastChapter'),
    intro: g('ruleSearchIntroduce'),
    coverUrl: g('ruleSearchCoverUrl'),
    bookUrl: g('ruleSearchNoteUrl'),
  };
  s.ruleBookInfo = {
    name: g('ruleBookName'),
    author: g('ruleBookAuthor'),
    intro: g('ruleIntroduce'),
    coverUrl: g('ruleCoverUrl'),
    tocUrl: g('ruleChapterUrl'),
  };
  s.ruleToc = {
    chapterList: g('ruleChapterList'),
    chapterName: g('ruleChapterName'),
    chapterUrl: g('ruleContentUrl'),
  };
  s.ruleContent = { content: g('ruleBookContent') };
  s.__upgradedFromV2 = true;
  return s;
}

function sourceTypeLabel(type) {
  switch (Number(type || 0)) {
    case 1: return '音频';
    case 2: return '漫画';
    case 3: return '下载';
    case 4: return '视频';
    default: return '文本';
  }
}

async function importSources(raw) {
  const text = String(raw || '').trim();
  let payloadText = text;
  // 粘的是一条地址 → 用原生去拉（网页 fetch 会被 CORS 挡死）
  if (/^https?:\/\//i.test(text)) {
    if (!nativePort()) return { error: '从网址导入要在 App 里用（浏览器会被跨域挡住）' };
    try {
      payloadText = await nativeCall('sourceFetch', { url: text }, 60000);
    } catch (e) {
      return { error: '拉取合集失败：' + (e.message || e) };
    }
  }

  let data;
  try { data = JSON.parse(payloadText); } catch (e) { return { error: 'JSON 解析失败：' + e.message }; }

  const queue = normalizeSourcePayload(data);
  let added = 0;
  let collections = 0;
  let upgraded = 0;
  let seen = 0;
  for (let i = 0; i < queue.length && seen < 8000; i++) {
    const it = queue[i];
    if (it && it.__collectionUrl) {
      collections++;
      if (!nativePort()) continue;
      try {
        const subText = await nativeCall('sourceFetch', { url: it.__collectionUrl }, 60000);
        normalizeSourcePayload(JSON.parse(subText)).forEach((s) => { if (s) queue.push(s); });
      } catch { /* 单个合集失败不影响其它 */ }
      continue;
    }
    seen++;
    const src = upgradeV2Source(it);
    const name = src.bookSourceName || src.name;
    const url = src.bookSourceUrl || src.url;
    if (!name || !url) continue;
    if (sources.some((x) => x.url === url)) continue;
    if (src.__upgradedFromV2) upgraded++;
    sources.push({
      name,
      url,
      group: src.bookSourceGroup || '',
      enabled: src.enabled !== false,
      type: Number(src.bookSourceType || 0),
      raw: src,
    });
    added++;
  }
  await srcSave();
  return { added, collections, upgraded };
}

// ── 源仓库（yckceo）：目录浏览 + 一键导入 ────────────────
// 站点结构（2026-10-31 实测）：
//   单个书源：列表 /yuedu/shuyuan/index.html?page=N（约 59 页 × 100）、数据 /yuedu/shuyuan/json/id/<id>.json
//   书源合集：列表 /yuedu/shuyuans/index.html?page=N（约 9 页 × 100）、数据 /yuedu/shuyuans/json/id/<id>.json
// 详情页里的「3.x一键导入」是 yuedu://booksource/importonline?src=<json>，App 已注册这个 scheme，
// 点它就会进 [pullSourceImports] 那条链路。这里做的是「不点网页也能在 App 里翻目录」。
const YCK = {
  singleList: (p) => 'https://www.yckceo.com/yuedu/shuyuan/index.html?page=' + p,
  collectionList: (p) => 'https://www.yckceo.com/yuedu/shuyuans/index.html?page=' + p,
  singleJson: (id) => 'https://www.yckceo.com/yuedu/shuyuan/json/id/' + id + '.json',
  collectionJson: (id) => 'https://www.yckceo.com/yuedu/shuyuans/json/id/' + id + '.json',
  maxPage: { single: 59, collection: 9 },
};

const CAT = { kind: 'single', page: 1, items: [], loading: false, error: '' };

function parseCatalogHtml(html, kind) {
  const re = /href="[^"]*content\/id\/(\d+)\.html"[^>]*>([\s\S]{0,600}?)<\/a>/g;
  const seen = new Map();
  let m;
  while ((m = re.exec(String(html || '')))) {
    const id = m[1];
    if (seen.has(id)) continue;
    let title = m[2].replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!title) title = (kind === 'collection' ? '合集 ' : '书源 ') + id;
    seen.set(id, title.slice(0, 80));
  }
  return [...seen.entries()].map(([id, title]) => ({ id, title }));
}

async function loadCatalogPage(reset) {
  if (!nativePort()) { CAT.error = '源仓库要在 App 里用（浏览器会被跨域挡住）'; renderSourceCatalog(); return; }
  if (CAT.loading) return;
  CAT.loading = true;
  CAT.error = '';
  if (reset) CAT.items = [];
  renderSourceCatalog();
  try {
    const url = CAT.kind === 'single' ? YCK.singleList(CAT.page) : YCK.collectionList(CAT.page);
    const html = await nativeCall('sourceFetch', { url }, 60000);
    CAT.items = parseCatalogHtml(html, CAT.kind);
    if (!CAT.items.length) CAT.error = '这一页没解析出条目（站点可能改版了）';
  } catch (e) {
    CAT.error = '拉取目录失败：' + (e.message || e) + '\n（这个站可能要走代理；也可以直接在浏览器里打开它，点「一键导入」）';
  } finally {
    CAT.loading = false;
    renderSourceCatalog();
  }
}

function renderSourceCatalog() {
  window.__zenusMenuBoxMode = '';
  const rows = CAT.items.map((it, i) =>
    '<div class="it" style="display:flex;align-items:center;gap:8px">'
    + '<div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
    + esc(it.title || ('#' + it.id)) + '</div>'
    + '<div class="sub">id ' + esc(it.id) + '</div></div>'
    + '<button class="btn ghost" data-cat="' + i + '" style="width:auto;padding:6px 10px;font-size:12px">导入</button></div>'
  ).join('');

  view.innerHTML =
    '<div class="meta"><span>源仓库</span><span>第 ' + CAT.page + ' / ' + YCK.maxPage[CAT.kind] + ' 页</span></div>'
    + '<div class="hint">yckceo 源仓库。单源约 5900 个、合集约 900 个；导入只存你选中的，'
    + '同一个书源地址不会重复入库。</div>'
    + '<div class="row" style="margin:8px 0;flex-wrap:wrap">'
    + '<button class="btn ' + (CAT.kind === 'single' ? 'primary' : 'ghost') + '" id="catSingle">单个书源</button>'
    + '<button class="btn ' + (CAT.kind === 'collection' ? 'primary' : 'ghost') + '" id="catColl">书源合集</button>'
    + '<button class="btn ghost" id="catBack">← 回书源管理</button></div>'
    + '<div class="row" style="margin:8px 0;flex-wrap:nowrap;gap:8px">'
    + '<button class="btn ghost" id="catPrev" style="width:auto;padding:0 12px">‹ 上页</button>'
    + '<button class="btn ghost" id="catNext" style="width:auto;padding:0 12px">下页 ›</button>'
    + '<button class="btn primary" id="catAll" style="flex:1">导入本页全部（' + CAT.items.length + '）</button></div>'
    + '<div id="catMsg" class="sub" style="margin:6px 0">' + esc(CAT.loading ? '加载中…' : (CAT.error || '')) + '</div>'
    + (rows || (CAT.loading ? '' : '<div class="empty">这一页没有条目</div>'));

  document.getElementById('catBack').onclick = () => renderSourceManager();
  document.getElementById('catSingle').onclick = () => { CAT.kind = 'single'; CAT.page = 1; loadCatalogPage(true); };
  document.getElementById('catColl').onclick = () => { CAT.kind = 'collection'; CAT.page = 1; loadCatalogPage(true); };
  document.getElementById('catPrev').onclick = () => {
    if (CAT.page <= 1) return toast('已经是第一页');
    CAT.page--; loadCatalogPage(true);
  };
  document.getElementById('catNext').onclick = () => {
    if (CAT.page >= YCK.maxPage[CAT.kind]) return toast('已经是最后一页');
    CAT.page++; loadCatalogPage(true);
  };
  document.getElementById('catAll').onclick = () => importCatalogAll();
  view.querySelectorAll('[data-cat]').forEach((el) => {
    el.onclick = async () => {
      const it = CAT.items[Number(el.dataset.cat)];
      if (!it) return;
      el.disabled = true;
      try {
        const n = await importCatalogItem(it.id);
        el.textContent = n > 0 ? '已导入 ' + n : '已存在';
      } catch (e) {
        toast('导入失败：' + (e.message || e));
      } finally {
        el.disabled = false;
      }
    };
  });
  view.scrollTop = 0;
}

async function importCatalogItem(id, kind) {
  const k = kind || CAT.kind;
  const url = k === 'single' ? YCK.singleJson(id) : YCK.collectionJson(id);
  const r = await importSources(url);
  if (r.error) throw new Error(r.error);
  return r.added;
}

async function importCatalogAll() {
  const list = CAT.items.slice();
  if (!list.length) return toast('这一页没有可导入的');
  const msg = document.getElementById('catMsg');
  let added = 0, done = 0, failed = 0;
  for (const it of list) {
    try {
      added += await importCatalogItem(it.id);
    } catch { failed++; }
    done++;
    if (msg) msg.textContent = '导入中 ' + done + '/' + list.length + '（新增 ' + added + '，失败 ' + failed + '）';
  }
  toast('本页导入完成：新增 ' + added + ' 个书源' + (failed ? '，失败 ' + failed : ''));
  renderSourceCatalog();
}

// yuedu:// 一键导入：App 收到链接后把 src 存进收件箱，学习机起来时取走
async function pullSourceImports() {
  if (!nativePort()) return;
  let list = [];
  try {
    const raw = await nativeCall('sourcePending', {}, 6000);
    list = JSON.parse(raw || '[]');
  } catch { return; }
  if (!Array.isArray(list) || !list.length) return;
  let added = 0, failed = 0;
  for (const u of list) {
    try {
      const r = await importSources(String(u));
      if (r.error) failed++;
      else added += r.added || 0;
    } catch { failed++; }
  }
  toast('一键导入：新增 ' + added + ' 个书源' + (failed ? '，失败 ' + failed : ''));
  if (document.getElementById('srcBox')) renderSourceManager();
}


function sourceReady(src) {
  if (!nativePort()) { toast('书源抓取只能在 App 里用（浏览器会被跨域挡住）'); return false; }
  if (!src) { toast('先选一个书源'); return false; }
  if (!src.raw) { toast('这个书源只存了名字，请重新粘贴导入一次'); return false; }
  return true;
}

// 分级体检结果 → 一句话（搜索/目录/正文三段各走没走通）
function stageText(r) {
  if (!r) return '无返回';
  const s = r.stage || '?';
  if (s === 'ok') return '搜索 ' + (r.search || 0) + ' · 目录 ' + (r.toc || 0) + ' 章 · 正文 ' + (r.content || 0) + ' 字';
  if (s === 'search-empty') return '搜索无结果';
  if (s === 'toc-empty') return '目录为空';
  const name = { search: '搜索', toc: '目录', content: '正文' }[s] || s;
  return '卡在' + name + '：' + (r.error || '未知');
}

// 登录源判定：带 loginUrl / loginUi / cookie 开关的，基本都要先登录
function needLogin(src) {
  const raw = src && src.raw;
  if (!raw) return false;
  return !!(raw.loginUrl || raw.loginUi || raw.enabledCookieJar);
}

// 发现页：书源的 exploreUrl 列出的分类/榜单（次元姬这类源不登录也能用）
const EXP = { idx: -1, entries: [], books: [] };

async function openExplore(i) {
  const src = sources[i];
  if (!src || !src.raw) return toast('这个书源没有发现页');
  if (!nativePort()) return toast('发现页要在 App 里用');
  toast('加载发现页…');
  try {
    const list = (await nativeCall('bookExplore', { source: src.raw }, 90000)) || [];
    EXP.idx = i; EXP.entries = list; EXP.books = [];
    renderExplore();
  } catch (e) {
    toast('发现页失败：' + (e.message || e));
  }
}

function renderExplore() {
  const src = sources[EXP.idx] || {};
  const chips = EXP.entries.map((e, k) => {
    const hasUrl = !!(e.url && String(e.url).trim());
    return '<button class="btn ghost" data-exp="' + k + '"'
      + (hasUrl ? '' : ' disabled')
      + ' style="width:auto;padding:6px 10px;font-size:12px' + (hasUrl ? '' : ';opacity:.45') + '">'
      + esc(e.title || e.url || ('入口 ' + (k + 1))) + '</button>';
  }).join(' ');
  const noUrl = EXP.entries.filter((e) => !(e.url && String(e.url).trim())).length;
  const tip = noUrl === EXP.entries.length && EXP.entries.length
    ? '<div class="hint" style="margin-top:10px">这些是书源的「发现设置」按钮，不是分类。'
      + '真正的分类列表要登录后才会返回（这个源的接口会回「请先于【登录页】登录账号」）。</div>'
    : '';
  const books = EXP.books.map((b, k) =>
    '<div class="it" style="display:flex;align-items:center;gap:8px">'
    + '<div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
    + esc(b.name || '未命名') + '</div><div class="sub">' + esc(b.author || '') + '</div></div>'
    + '<button class="btn ghost" data-expopen="' + k + '" style="width:auto;padding:6px 10px;font-size:12px">浏览器打开</button>'
    + '<button class="btn primary" data-expadd="' + k + '" style="width:auto;padding:6px 10px;font-size:12px">读进阅读器</button></div>'
  ).join('');
  view.innerHTML =
    '<div class="meta"><span>发现 · ' + esc(src.name || '') + '</span><span>' + EXP.entries.length + ' 个入口</span></div>'
    + '<div class="row" style="margin:8px 0"><button class="btn ghost" id="expBack">← 回书源</button></div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:8px">' + (chips || '<div class="empty">这个源没有发现入口</div>') + '</div>'
    + tip
    + '<div id="expBooks" style="margin-top:12px">' + (books || '') + '</div>';
  document.getElementById('expBack').onclick = () => renderSourceManager();
  view.querySelectorAll('[data-exp]').forEach((el) => {
    el.onclick = () => loadExploreEntry(Number(el.dataset.exp));
  });
  view.querySelectorAll('[data-expopen]').forEach((el) => {
    el.onclick = () => openInBrowser((EXP.books[Number(el.dataset.expopen)] || {}).bookUrl);
  });
  view.querySelectorAll('[data-expadd]').forEach((el) => {
    el.onclick = () => addBookToShelf(sources[EXP.idx], EXP.books[Number(el.dataset.expadd)], el);
  });
  view.scrollTop = 0;
}

async function loadExploreEntry(k) {
  const e = EXP.entries[k];
  if (!e) return;
  const src = sources[EXP.idx];
  toast('加载「' + (e.title || '') + '」…');
  try {
    const books = (await nativeCall('bookExploreList', { source: src.raw, url: e.url || '' }, 90000)) || [];
    EXP.books = books;
    if (!books.length) toast('这一类没解析出书');
    renderExplore();
  } catch (err) {
    toast('列表失败：' + (err.message || err));
  }
}

// 书源变量：登录源（loginUi 面板）常常需要一个 JWT/token，允许手动填进来
async function editSourceVars(i) {
  const src = sources[i];
  if (!src) return;
  if (!nativePort()) return toast('只能在 App 里改书源变量');
  let cur = '';
  try {
    const r = await nativeCall('loginVars', { url: src.url }, 6000);
    cur = (r && r.vars) || '';
  } catch { /* 没登录过就是空 */ }
  // 多行内联：取消 = 什么都不做；空串确定 = 清空变量。
  // §8（2026-12-02）：原生侧现在才真的支持清空 —— 以前 sourceVarsSet 收到空串是 no-op
  // （「保存了但其实没删」），所以旧注释写的是「原逻辑如此，保留」。这句现在是事实。
  const v = await inlineAsk({
    title: '书源变量：每行 key=value；只有一串 JWT/token 就直接粘（整串当变量）',
    value: cur,
    multiline: true,
    okText: '保存',
  });
  if (v === null) return;
  try {
    const n = await nativeCall('sourceVarsSet', { url: src.url, vars: v }, 8000);
    // 空串是「清空」这条指令，不是「保存了 0 个」——后者听着像什么都没做成
    toast(String(v).trim() ? ('已保存 ' + (n || 0) + ' 个变量') : '已清空变量');
  } catch (e) {
    toast('保存失败：' + (e.message || e));
  }
}

// ── 登录面板：把书源 loginUi 里的按钮画出来，点了调它 loginUrl 里的同名函数 ──
const LOGIN = { idx: -1, items: [], busy: false, pendingAction: null };

async function openLoginPanel(i) {
  const src = sources[i];
  if (!src || !src.raw) return;
  toast('加载登录面板…');
  try {
    const items = (await nativeCall('bookLoginUi', { source: src.raw }, 60000)) || [];
    LOGIN.idx = i; LOGIN.items = items;
    renderLoginPanel();
  } catch (e) {
    toast('登录面板失败：' + (e.message || e));
  }
}

function renderLoginPanel() {
  const src = sources[LOGIN.idx] || {};
  const rows = LOGIN.items.map((it, k) => {
    if (it.type === 'button') {
      return '<button class="btn ghost" data-lbtn="' + k + '" style="width:100%;margin:4px 0;padding:10px;font-size:13px">'
        + esc(it.name || '按钮') + '</button>';
    }
    if (it.type === 'text') {
      return '<div class="row" style="margin:6px 0;gap:8px"><span class="sub" style="min-width:76px">'
        + esc(it.name || '') + '</span><input class="t" data-ltext="' + k + '" value="' + esc(it.value || '') + '"'
        + ' style="flex:1;height:34px;min-height:34px;padding:4px 8px;font-size:13px"></div>';
    }
    return '<div class="sub" style="margin:6px 0">' + esc((it.type || '') + ' · ' + (it.name || '')) + '</div>';
  }).join('');
  view.innerHTML =
    '<div class="meta"><span>登录 · ' + esc(src.name || '') + '</span><span>' + LOGIN.items.length + ' 项</span></div>'
    + '<div class="row" style="margin:8px 0"><button class="btn ghost" id="loginBack">← 回书源</button>'
    + '<button class="btn ghost" id="loginVars">查看变量</button></div>'
    + (rows || '<div class="empty">这个源没有登录面板</div>')
    + '<div class="hint" style="margin-top:10px">点「登录同步」会打开它的登录页；登录完成后回来再点一次，JWT 会自动写进变量。</div>';
  document.getElementById('loginBack').onclick = () => renderSourceManager();
  document.getElementById('loginVars').onclick = () => editSourceVars(LOGIN.idx);
  view.querySelectorAll('[data-lbtn]').forEach((el) => {
    el.onclick = () => runLoginAction(Number(el.dataset.lbtn));
  });
  view.scrollTop = 0;
}

async function runLoginAction(k) {
  const it = LOGIN.items[k];
  if (!it || LOGIN.busy) return;
  if (!it.action) return toast('这个项没有动作');
  LOGIN.busy = true;
  toast('执行：' + (it.name || ''));
  // 记住这次登录动作拿到什么：登录不上时，「没弹窗」和「弹窗白屏」是两种完全不同的病，
  // 只有把 open 地址/脚本报错摊出来才分得清。
  const rec = { at: Date.now(), action: it.action, name: it.name || '', open: '', vars: '', error: '' };
  try {
    const r = await nativeCall('bookLoginAction', { source: sources[LOGIN.idx].raw, action: it.action }, 90000);
    const open = (r && r.open) || '';
    const vars = (r && r.vars) || '';
    rec.open = open; rec.vars = vars; rec.error = (r && r.error) || '';
    LOGIN.last = rec;
    if (open) {
      // 把源和动作名一起交给原生：登录窗关掉后，原生会自己再跑一次这个动作
      // （那时 cookie 已经落盘，syncLogin 就能读到 CYJapiToken 并写进源变量）。
      // 以前只传 url，回来还得用户手动再点一次，而且会多弹一次登录窗。
      await nativeCall('openLogin', {
        url: open,
        name: (sources[LOGIN.idx].name || ''),
        script: '',
        source: JSON.stringify(sources[LOGIN.idx].raw || {}),
        action: it.action,
      }, 8000);
      LOGIN.pendingAction = it.action;
      toast('打开登录页：' + open.slice(0, 48) + ' —— 登录完关掉窗口会自动同步');
    } else if (vars) {
      toast('已拿到变量：' + vars.slice(0, 60));
    } else if (rec.error) {
      toast('脚本报错：' + rec.error);
    } else {
      // 没地址、没变量、没报错 = 这个源的登录脚本在我们的 JS 引擎里没走到开窗那一步
      toast('这个源没返回登录地址（不是网络问题，是登录脚本没跑出窗口）');
      showLoginDiag(rec);
    }
  } catch (e) {
    rec.error = (e && e.message) || String(e);
    LOGIN.last = rec;
    toast('执行失败：' + rec.error);
  } finally {
    LOGIN.busy = false;
  }
}

// 登录没弹窗时把「脚本到底返回了什么」摊开，别让用户去猜是网络还是规则
function showLoginDiag(rec) {
  const o = document.createElement('div');
  o.className = 'kpsheet';
  o.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(6,8,12,.95);color:#e8eaf0;'
    + 'font:12px/1.6 ui-monospace,Consolas,monospace;padding:14px;overflow:auto;white-space:pre-wrap;word-break:break-all';
  o.textContent = '登录动作结果\n'
    + '动作：' + (rec.name || '-') + ' / ' + rec.action + '\n'
    + '登录地址：' + (rec.open || '（空——脚本没开窗）') + '\n'
    + '脚本报错：' + (rec.error || '（无）') + '\n'
    + '返回变量：' + (rec.vars || '（空）') + '\n\n'
    + '「登录地址」为空 = 这个源的登录脚本没调到浏览器开窗；\n'
    + '有地址但窗口白屏 = 那个网址本身打不开（网络/站点）。\n\n'
    + '（点空白处关闭，截图发我）';
  o.onclick = (e) => { if (e.target === o) o.remove(); };
  document.body.appendChild(o);
}

let pendingLoginUrl = null;

async function openSourceLogin(i) {
  const src = sources[i];
  if (!src || !src.raw) return toast('这个书源没有登录配置');
  // 有 loginUi 的源：直接开它自己的登录面板（Sigma 里那个界面）
  if (src.raw.loginUi) return openLoginPanel(i);
  const raw = src.raw;
  const loginUrl = String(raw.loginUrl || '');
  const isUrl = /^https?:\/\//i.test(loginUrl);
  const script = isUrl ? '' : loginUrl;   // loginUrl 是 JS 时，登录完成后跑它取 token
  try {
    await nativeCall('openLogin', {
      url: isUrl ? loginUrl : (src.url || raw.bookSourceUrl || ''),
      name: src.name || '',
      script,
    }, 8000);
    pendingLoginUrl = src.url;
    toast('登录完成后点「完成登录」，回来会自动重测');
  } catch (e) {
    toast('打开登录页失败：' + (e.message || e));
  }
}

async function testSource(i) {
  const src = sources[i];
  if (!sourceReady(src)) return;
  toast('测试中（要跑搜索→目录→正文，稍等）…');
  try {
    const r = await nativeCall('bookProbeFull', { source: src.raw, key: '' }, 120000);
    const ok = !!(r && r.stage === 'ok');
    SRC_TEST[src.url] = { ok, engine: ok ? 'reader' : 'html', msg: stageText(r) };
    toast(ok ? '可用：' + stageText(r) : '不可用：' + stageText(r));
  } catch (e) {
    SRC_TEST[src.url] = { ok: false, msg: String((e && e.message) || e) };
    toast('测试失败：' + ((e && e.message) || e));
  }
  const st = view.scrollTop;
  renderSourceManager();
  view.scrollTop = st;
}

// 批量测试：几百个源时手动一个个点不现实。结果只存本次会话（不落盘），
// 「删不可用」只删确定失败的，没测过的不动。
async function testAllSources(force) {
  if (!sources.length) return toast('还没有书源');
  if (!nativePort()) return toast('测试要在 App 里用');
  // 已经有一轮在跑：直接拒绝（旧实现里重渲染后按钮没禁用，能点出第二个循环，引擎会串味）
  if (SRC_TESTING.running) return toast('正在测试中，等这一轮跑完（进度在按钮右边）');
  await srcTestLoad();                    // 续跑：先把上次落盘的结果装回来
  const list = sources.slice();
  const todo = force ? list : list.filter((s) => s.raw && !SRC_TEST[s.url]);
  if (!todo.length) return toast('全部源都测过了；要重跑点「重置体检」');
  // 本轮开跑时间：只在第一源真正开跑时定一次；续跑沿用（落盘，reload 也不变）
  if (!SRC_TEST_META.startedAt) setTestRoundStart(isoStamp(new Date()), true);
  let ok = 0, bad = 0, skip = 0;
  SRC_TESTING.running = true;
  SRC_TESTING.done = 0;
  SRC_TESTING.total = todo.length;
  SRC_TESTING.ok = 0;
  SRC_TESTING.bad = 0;
  SRC_TESTING.tested = Object.keys(SRC_TEST).length;
  SRC_TESTING.all = list.length;
  SRC_TESTING.finishedAt = 0;
  syncTestUi();
  for (let i = 0; i < todo.length; i++) {
    const s = todo[i];
    if (!s.raw) { skip++; continue; }
    try {
      const r = await nativeCall('bookProbeFull', { source: s.raw, key: '' }, 120000);
      const pass = !!(r && r.stage === 'ok');
      // 三段数字都留下来：导出体检矩阵要用（搜索/目录/正文分别几）
      SRC_TEST[s.url] = {
        ok: pass,
        engine: pass ? 'reader' : 'html',
        search: Number((r && r.search) || 0),
        toc: Number((r && r.toc) || 0),
        content: Number((r && r.content) || 0),
        stage: (r && r.stage) || '?',
        error: (r && r.error) || '',
        // 诊断：失败那一阶段的最终请求（URL / HTTP / 字节 / HTML 头 200 字）
        ...(function () {
          const st = (r && r.stage) || '';
          const k = (st === 'toc' || st === 'toc-empty') ? 'toc' : (st === 'content' ? 'content' : 'search');
          return {
            diagUrl: (r && r[k + 'Url']) || '',
            diagHttp: Number((r && r[k + 'Http']) || 0),
            diagBytes: Number((r && r[k + 'Bytes']) || 0),
            diagHead: (r && r[k + 'Head']) || '',
          };
        })(),
        msg: stageText(r),
        at: Date.now(),
      };
      if (pass) ok++; else bad++;
    } catch (e) {
      SRC_TEST[s.url] = {
        ok: false, stage: 'throw', error: String((e && e.message) || e),
        search: 0, toc: 0, content: 0, msg: String((e && e.message) || e), at: Date.now(),
      };
      bad++;
    }
    // 每源跑完立刻落盘：息屏/切后台 reload 也不丢，下次点「测试全部」从这里接着跑
    try { await srcTestPut(s.url, SRC_TEST[s.url]); } catch (e) { /* ignore */ }
    // 只改状态，再由 syncTestUi() 找**当前**节点刷新（页面可能已被重建）
    SRC_TESTING.done = i + 1;
    SRC_TESTING.ok = ok;
    SRC_TESTING.bad = bad;
    SRC_TESTING.tested = Object.keys(SRC_TEST).length;
    syncTestUi();
    if (i % 10 === 9) { const st = view.scrollTop; renderSourceManager(); view.scrollTop = st; }
  }
  SRC_TESTING.running = false;
  SRC_TESTING.finishedAt = Date.now();
  SRC_TESTING.tested = Object.keys(SRC_TEST).length;
  syncTestUi();
  toast('测试完成：可用 ' + ok + ' / 不可用 ' + bad + (skip ? ' / 跳过(旧版) ' + skip : ''));
  const st = view.scrollTop;
  renderSourceManager();
  view.scrollTop = st;
}

async function deleteBadSources() {
  const bad = sources.filter((s) => SRC_TEST[s.url] && SRC_TEST[s.url].ok === false);
  if (!bad.length) return toast('没有标记为不可用的书源（先点「测试全部」）');
  if (!(await inlineConfirm({
    title: '删除 ' + bad.length + ' 个不可用书源？不可撤销。',
    okText: '删除',
    danger: true,
  }))) return;
  sources = sources.filter((s) => !(SRC_TEST[s.url] && SRC_TEST[s.url].ok === false));
  srcSave();
  renderSourceManager();
  toast('已删除 ' + bad.length + ' 个');
}

// ── 导出体检矩阵 ─────────────────────────────────────────
// 每源一行五列：源名 | 搜索 | 目录 | 正文 | 失败阶段+失败文案。
// 头部带 BUILD / 时间戳 / APK 版本 + commit，供「改造前 / 改造后」同一 Gate 对照。
function matrixText(env, iso) {
  env = env || {};
  const tested = sources.filter((s) => SRC_TEST[s.url]);
  const lines = [];
  lines.push('# aegis-source-matrix v1');
  lines.push('BUILD=' + BUILD);
  lines.push('TIME=' + (iso || new Date().toISOString()));
  lines.push('STARTED_AT=' + (SRC_TEST_META.startedAt || '?'));
  lines.push('APK=' + (env.appVersion || '?') + ' (' + (env.appVersionCode || '?') + ')');
  lines.push('APK_COMMIT=' + (settings.apkCommit || '?'));
  lines.push('WEBVIEW=' + (env.webViewPkg || '?') + ' ' + (env.webViewVersion || ''));
  lines.push('SDK=' + (env.sdk || '?'));
  lines.push('SOURCES=' + sources.length + ' TESTED=' + tested.length);
  lines.push('# columns: 源名 | 搜索 | 目录 | 正文 | 失败阶段+失败文案');
  // 一行一源：任何换行/竖线都必须转义成字面量，否则整份矩阵会被打断
  const cell = (v) => String(v == null ? '' : v)
    .replace(/\r\n?/g, '\\n')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, ' ')
    .replace(/\|/g, '\\|');
  sources.forEach((s) => {
    const t = SRC_TEST[s.url];
    const name = cell(s.name || '未命名').replace(/\s+/g, ' ').slice(0, 120);
    if (!t) { lines.push([name, '-', '-', '-', '未测'].join(' | ')); return; }
    let fail = t.ok ? '-'
      : cell((t.stage || '?') + (t.error ? ': ' + t.error : (t.msg ? ': ' + t.msg : '')))
        .slice(0, 300);
    // 只给失败行补诊断：最终请求 URL / HTTP / 字节 / HTML 头 200 字
    if (!t.ok) {
      fail += ' ; url=' + cell(t.diagUrl || '?')
        + ' ; http=' + (t.diagHttp || 0)
        + ' ; bytes=' + (t.diagBytes || 0)
        + ' ; head=' + cell(t.diagHead || '').slice(0, 200);
    }
    lines.push([name, String(t.search || 0), String(t.toc || 0), String(t.content || 0), fail].join(' | '));
  });
  const cnt = (k) => tested.filter((s) => Number((SRC_TEST[s.url] || {})[k] || 0) > 0).length;
  lines.push('# summary tested=' + tested.length + ' search_ok=' + cnt('search') + ' toc_ok=' + cnt('toc')
    + ' content_ok=' + cnt('content') + ' pass=' + tested.filter((s) => SRC_TEST[s.url].ok).length);
  return lines.join('\n') + '\n';
}

async function exportSourceMatrix() {
  await srcTestLoad();                    // reload 后内存是空的，导出前先从 IndexedDB 装回来
  const tested = sources.filter((s) => SRC_TEST[s.url]);
  if (!tested.length) return toast('先点「测试全部」，再导出');
  let env = {};
  try { env = (await nativeCall('diag.env', {}, 5000)) || {}; } catch (e) { env = {}; }
  // 基线固定跑 75808f17（引擎没动过的那个包）；别让人手填，手填就会混版本
  if (!settings.apkCommit) {
    settings.apkCommit = '6c0d45bc';
    try { saveJSON(LS.settings, settings); } catch (e) { /* ignore */ }
  }
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const off = -now.getTimezoneOffset();
  const tz = (off >= 0 ? '+' : '-') + p(Math.floor(Math.abs(off) / 60)) + ':' + p(Math.abs(off) % 60);
  const iso = now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate()) + 'T'
    + p(now.getHours()) + ':' + p(now.getMinutes()) + ':' + p(now.getSeconds()) + tz;
  const text = matrixText(env, iso);
  const fname = 'aegis-source-matrix-' + iso.replace(/[-:T+]/g, '').slice(0, 14) + '.txt';
  // 桥里的 `clipboard` 是**只读**（读系统剪贴板），写不了；WebView 的 blob 下载也不落盘。
  // 所以导出改成「弹一个全选好的文本框 + 一键复制」，复制失败还能长按自己复制。
  showMatrixSheet(text, fname);
}

function showMatrixSheet(text, fname) {
  const old = document.getElementById('matrixOverlay');
  if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'matrixOverlay';
  ov.style.cssText = 'position:fixed;inset:0;z-index:1002;background:rgba(0,0,0,.62);display:flex;flex-direction:column;padding:12px;gap:8px';
  ov.innerHTML = '<div style="color:#eee;font-size:13px;line-height:1.5">体检矩阵 · ' + text.split('\n').length
    + ' 行<br><span style="color:#aaa;font-size:12px">点「复制」后粘成 ' + fname
    + '；不行就长按文本框 → 全选 → 复制</span></div>'
    + '<textarea id="matrixBox" readonly style="flex:1;min-height:0;width:100%;background:#111;color:#ddd;border:1px solid #333;border-radius:8px;font:11px/1.45 monospace;padding:8px"></textarea>'
    + '<div style="display:flex;gap:8px"><button class="btn primary" id="matrixCopy" style="flex:1">复制</button>'
    + '<button class="btn" id="matrixClose" style="flex:1">关闭</button></div>';
  document.body.appendChild(ov);
  const box = document.getElementById('matrixBox');
  box.value = text;
  const selectAll = () => {
    try { box.focus(); box.setSelectionRange(0, box.value.length); box.select(); } catch (e) { /* ignore */ }
  };
  selectAll();
  // 顺序很重要：execCommand('copy') 必须**同步**执行（还在点击手势里）。
  // 先 await 一次失败再调它，手势已经过期，execCommand 恒返回 false —— 上一版就这么空的。
  const copyNow = () => {
    const n = text.split('\n').length;
    selectAll();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    if (ok) { toast('已复制（' + n + ' 行），去粘贴成 txt'); return; }
    // 同步路径失败：异步 API 也在同一个任务里发起（promise 立刻创建，不破坏手势）
    const fallback = () => toast('自动复制被拒：长按文本框 → 全选 → 复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast('已复制（' + n + ' 行），去粘贴成 txt'),
        fallback,
      );
    } else {
      fallback();
    }
  };
  document.getElementById('matrixCopy').onclick = copyNow;
  document.getElementById('matrixClose').onclick = () => ov.remove();
  copyNow();   // 打开即试一次（还在点击手势里）
}

// 书源只负责「找」；真正的「读」交给浏览器（真内核：JS/登录/广告拦截/阅读模式都在那边）。
// 阅读器这边只吃已经落下来的本地材料 —— 两边分工，别指望规则引擎当浏览器用。
//
// 例外：接口源的书页/章节地址是**引擎专用伪地址** ——「真地址 + 逗号 + 请求头 JSON」，
// 那串头里就带着 Authorization。浏览器既发不出这个头（服务端回 {"code":-1,"msg":"Unauthorized"}），
// 还会把 token 写进地址栏和浏览历史。所以这类地址一律不许交给浏览器。
// 2026-10-31 实机踩到：次元姬 API 源搜到书 → 点「浏览器打开」→ 就是这个报错。
function isSourceSpecUrl(url) {
  const u = String(url || '');
  const i = u.indexOf(',{');
  if (i <= 0) return false;
  try {
    const opt = JSON.parse(u.slice(i + 1));
    return !!(opt && (opt.headers || opt.method || opt.webView));
  } catch (e) {
    return false;   // 逗号后面不是 JSON：普通网址，放行
  }
}

function openInBrowser(url, reader = false) {
  const u = String(url || '').trim();
  if (!/^https?:/i.test(u)) { toast('这个书源没给可打开的地址'); return; }
  if (isSourceSpecUrl(u)) {
    toast('这是接口地址（书源伪地址），浏览器打不开；请点「读进阅读器」');
    return;
  }
  if (!nativePort()) { window.open(u, '_blank'); return; }
  nativeCall('openUrl', { url: u, reader: !!reader })
    .catch((e) => toast('打开失败：' + (e.message || e)));
}

async function searchInSource(i, key) {
  const src = sources[i];
  if (!sourceReady(src)) return;
  const box = document.getElementById('srcResults');
  if (box) box.innerHTML = '<div class="hint">正在搜索「' + esc(key) + '」…</div>';
  try {
    const list = await nativeCall('bookSearch', { source: src.raw, key }, 40000);
    if (!list || !list.length) {
      if (box) box.innerHTML = '<div class="empty">没有搜到，换个关键词试试</div>';
      return;
    }
    if (box) {
      // 打开方式按源的类型自动选：
      // HTML 源 → 浏览器（真内核，排版/广告/登录都在那边）；JSON/JS 源 → 阅读器（规则引擎出正文）
      const eng = (SRC_TEST[src.url] && SRC_TEST[src.url].engine) || 'html';
      const readerFirst = eng !== 'html';
      box.innerHTML =
        '<div class="meta" style="margin-top:12px"><span>搜索结果</span><span>' + list.length + ' 条 · '
        + (readerFirst ? '阅读器打开' : '浏览器打开') + '</span></div>'
        + list.map((b, k) =>
          '<div class="it" style="display:flex;align-items:center;gap:8px">'
          + '<div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
          + esc(b.name || '未命名') + '</div><div class="sub">' + esc(b.author || '') + '</div></div>'
          // 接口源（或是伪地址的书）不摆「浏览器打开」：那个按钮只会把带 token 的地址丢给浏览器
          + (isSourceSpecUrl(b.bookUrl) ? ''
            : '<button class="btn ' + (readerFirst ? 'ghost' : 'primary') + '" data-openbook="' + k + '" style="width:auto;padding:6px 10px;font-size:12px">浏览器打开</button>'
              + '<button class="btn ghost" data-openreader="' + k + '" style="width:auto;padding:6px 10px;font-size:12px">阅读模式</button>')
          + '<button class="btn ' + (readerFirst ? 'primary' : 'ghost') + '" data-addbook="' + k + '" style="width:auto;padding:6px 10px;font-size:12px">'
          + (readerFirst ? '读进阅读器' : '加入书架') + '</button></div>'
        ).join('');
      box.querySelectorAll('[data-addbook]').forEach((el) => {
        el.onclick = () => addBookToShelf(src, list[Number(el.dataset.addbook)], el);
      });
      box.querySelectorAll('[data-openbook]').forEach((el) => {
        el.onclick = () => openInBrowser(list[Number(el.dataset.openbook)].bookUrl);
      });
      box.querySelectorAll('[data-openreader]').forEach((el) => {
        el.onclick = () => openInBrowser(list[Number(el.dataset.openreader)].bookUrl, true);
      });
    }
  } catch (e) {
    if (box) box.innerHTML = '<div class="empty">搜索失败：' + esc(e.message || String(e)) + '</div>';
  }
}

// ── 跨源搜索：一个书名，同时问所有书源 ─────────────────────
// Legado 的搜索默认就是「搜全部源」；我们之前只有一个源一个源点，这里补上。
// 并发 6 个源，单个源 25 秒上限；结果按「书名+作者」聚合，同一个源只留一条。
let SEARCH_SCOPE = 'one';
let SEARCH_ALL = { running: false, abort: false, key: '', done: 0, total: 0, failed: 0, groups: [] };

function normBookKey(b) {
  return String(b.name || '').trim() + '\u0001' + String(b.author || '').trim();
}

/** 并发搜索所有（可用）书源；返回按「书名+作者」聚合的分组。 */
async function searchEverySource(key, opts) {
  opts = opts || {};
  const perSourceMs = opts.perSourceMs || 25000;
  const exclude = opts.excludeSource || '';
  const abort = opts.abort || (() => false);
  const list = sources.map((s, i) => ({ s, i }))
    .filter((x) => x.s && x.s.raw && x.s.enabled !== false && String(x.s.name || '') !== exclude);
  const byKey = new Map();
  let cursor = 0, done = 0, failed = 0;
  const CONC = Math.min(6, list.length || 1);
  async function worker() {
    while (!abort()) {
      const n = cursor++;
      if (n >= list.length) return;
      const { s, i } = list[n];
      try {
        const r = await nativeCall('bookSearch', { source: s.raw, key, page: 1 }, perSourceMs);
        (r || []).forEach((b) => {
          if (!b || !b.bookUrl) return;
          const k = normBookKey(b);
          let g = byKey.get(k);
          if (!g) { g = { name: b.name || '未命名', author: b.author || '', from: [] }; byKey.set(k, g); }
          if (!g.from.some((x) => x.idx === i)) g.from.push({ idx: i, book: b, src: s });
        });
      } catch (e) { failed++; }
      done++;
      if (opts.onProgress) opts.onProgress(done, list.length, failed);
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  const groups = Array.from(byKey.values())
    .sort((a, b) => (b.from.length - a.from.length) || String(a.name).localeCompare(String(b.name)));
  return { groups, total: list.length, done, failed };
}

async function searchAllSources(key) {
  if (SEARCH_ALL.running) { SEARCH_ALL.abort = true; return; }
  if (!sources.some((s) => s && s.raw)) return toast('没有可搜的书源（先导入）');
  SEARCH_ALL = { running: true, abort: false, key, done: 0, total: 0, failed: 0, groups: [] };
  renderSearchAll();
  const res = await searchEverySource(key, {
    abort: () => SEARCH_ALL.abort,
    onProgress: (done, total, failed) => {
      SEARCH_ALL.done = done; SEARCH_ALL.total = total; SEARCH_ALL.failed = failed;
      if (done % 2 === 0 || done === total) renderSearchAll();
    },
  });
  SEARCH_ALL.groups = res.groups;
  SEARCH_ALL.done = res.total; SEARCH_ALL.total = res.total; SEARCH_ALL.failed = res.failed;
  SEARCH_ALL.running = false;
  renderSearchAll();
  toast('全源搜索完成：' + SEARCH_ALL.groups.length + ' 本书（' +
    (res.total - res.failed) + '/' + res.total + ' 个源返回）');
}

function renderSearchAll() {
  const box = document.getElementById('srcResults');
  if (!box) return;
  const head = '<div class="meta" style="margin-top:12px"><span>全源搜索：' + esc(SEARCH_ALL.key) + '</span><span>'
    + SEARCH_ALL.done + '/' + SEARCH_ALL.total + ' 源'
    + (SEARCH_ALL.failed ? ' · ' + SEARCH_ALL.failed + ' 个源失败' : '') + '</span></div>'
    + (SEARCH_ALL.running
      ? '<div class="row" style="margin:6px 0"><button class="btn ghost" id="srcStop">停止</button></div>'
      : '');
  const rows = SEARCH_ALL.groups.map((g, gi) =>
    '<div class="it" style="align-items:flex-start;flex-direction:column;gap:6px">'
    + '<div style="min-width:0"><b>' + esc(g.name) + '</b>'
    + (g.author ? ' <span class="sub">' + esc(g.author) + '</span>' : '')
    + ' <span class="sub">· ' + g.from.length + ' 个源</span></div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
    + g.from.map((f) => '<button class="btn ghost" data-alladd="' + gi + ':' + f.idx + '"'
        + ' style="width:auto;padding:5px 9px;font-size:12px">'
        + esc(f.src.name || ('源 ' + (f.idx + 1))) + ' · 读</button>').join('')
    + '</div></div>').join('');
  box.innerHTML = head + rows;
  const stop = document.getElementById('srcStop');
  if (stop) stop.onclick = () => { SEARCH_ALL.abort = true; toast('停止中…'); };
  box.querySelectorAll('[data-alladd]').forEach((el) => {
    el.onclick = () => {
      const parts = String(el.dataset.alladd).split(':').map(Number);
      const g = SEARCH_ALL.groups[parts[0]];
      if (!g) return;
      const f = g.from.find((x) => x.idx === parts[1]) || g.from[0];
      addBookToShelf(f.src, f.book, el);
    };
  });
}

// ── 换源：读到一半发现这个源缺章/广告多，用别的源重抓同一本 ──────
// 做法跟 Legado 的「换源」一个思路：按书名去其它源搜 → 选中一个 → 重新拿目录 →
// 按**当前章节标题**在新目录里对齐 → 从对齐处前后各留一点抓一批，阅读位置跟过去。
function stripBookPrefix(title, bookName) {
  const t = String(title || '');
  const p = String(bookName || '') + ' · ';
  if (bookName && t.startsWith(p)) return t.slice(p.length);
  const i = t.indexOf(' · ');
  return i >= 0 ? t.slice(i + 3) : t;
}

async function changeSourceFlow() {
  const b = RDR.book;
  if (!b) return;
  const key = String(b.name || '').trim();
  if (!key) return toast('这本书没有书名，搜不了');
  const cur = (b.origin && b.origin.source) || '';
  RDR.srcPick = { key, loading: true, groups: [], total: 0, done: 0, failed: 0 };
  renderSourcePicker();
  const res = await searchEverySource(key, {
    excludeSource: cur,
    perSourceMs: 20000,
    onProgress: (done, total, failed) => {
      const p = RDR.srcPick;
      if (!p || !p.loading) return;
      p.done = done; p.total = total; p.failed = failed;
      renderSourcePicker();
    },
  });
  RDR.srcPick = { key, loading: false, groups: res.groups, total: res.total, done: res.done, failed: res.failed };
  renderSourcePicker();
}

function renderSourcePicker() {
  const p = RDR.srcPick || { key: '', loading: true, groups: [], total: 0, done: 0, failed: 0 };
  const rows = p.groups.map((g, gi) =>
    '<div class="it" style="align-items:flex-start;flex-direction:column;gap:6px">'
    + '<div style="min-width:0"><b>' + esc(g.name) + '</b>'
    + (g.author ? ' <span class="sub">' + esc(g.author) + '</span>' : '') + '</div>'
    + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
    + g.from.map((f) => '<button class="btn ghost" data-switch="' + gi + ':' + f.idx + '"'
        + ' style="width:auto;padding:5px 9px;font-size:12px">'
        + esc(f.src.name || ('源 ' + (f.idx + 1))) + '</button>').join('')
    + '</div></div>').join('');
  view.innerHTML =
    '<div class="meta"><span>换源 · ' + esc(RDR.book ? RDR.book.name : '') + '</span><span>'
    + (p.loading ? (p.done + '/' + p.total + ' 个源') : ((p.total - p.failed) + '/' + p.total + ' 个源')) + '</span></div>'
    + '<div class="row" style="margin:8px 0"><button class="btn ghost" id="srcPickBack">← 回阅读</button></div>'
    + (p.loading ? '<div class="hint">正在用「' + esc(p.key) + '」搜其它源…</div>' : '')
    + (rows || (p.loading ? '' : '<div class="empty">其它源没搜到这本</div>'));
  document.getElementById('srcPickBack').onclick = () => renderReader();
  view.querySelectorAll('[data-switch]').forEach((el) => {
    el.onclick = () => {
      const parts = String(el.dataset.switch).split(':').map(Number);
      const g = p.groups[parts[0]];
      if (!g) return;
      const f = g.from.find((x) => x.idx === parts[1]) || g.from[0];
      el.disabled = true;
      el.textContent = '抓取中…';
      applyChangeSource(f.src, f.book);
    };
  });
}

async function applyChangeSource(src, book) {
  const rec = RDR.book;
  if (!rec) return;
  const curTitle = stripBookPrefix((rec.chapters[RDR.ch] || {}).title || '', rec.name);
  toast('换源：从 ' + (src.name || '') + ' 抓目录…');
  try {
    const info = await nativeCall('bookInfo', { source: src.raw, url: book.bookUrl }, 60000);
    const tocUrl = (info && info.tocUrl) || book.bookUrl;
    const toc = await nativeCall('bookToc', { source: src.raw, url: tocUrl }, 90000);
    if (!toc || !toc.length) throw new Error('新源目录是空的');
    let match = curTitle ? toc.findIndex((c) => String(c.title || '').trim() === curTitle) : -1;
    if (match < 0 && curTitle) {
      const head = curTitle.slice(0, 8);
      match = toc.findIndex((c) => head && String(c.title || '').includes(head));
    }
    // 从匹配章的前一章开始抓，留一点上下文；没匹配上就从头抓
    const base = Math.max(0, match >= 0 ? match - 1 : 0);
    const want = Math.min(BOOK_BATCH, toc.length - base);
    const slice = toc.slice(base, base + want);
    const urls = slice.map((c) => c.url).filter(Boolean);
    if (!urls.length) throw new Error('新源这一段没有章节地址');
    const got = await nativeCall('bookChapters', { source: src.raw, urls, limit: want }, 180000);
    const chapters = [];
    (got || []).forEach((g, i) => {
      if (!g || !g.text) return;
      const t = (slice[i] && slice[i].title) || ('第 ' + (base + i + 1) + ' 章');
      chapters.push({
        title: (book.name || '未命名') + ' · ' + t,
        text: g.text,
        url: g.url || (slice[i] && slice[i].url) || '',
      });
    });
    if (!chapters.length) throw new Error('新源这一段没抓到正文');
    const next = {
      ...rec,
      name: book.name || rec.name,
      kind: 'text',
      savedAt: Date.now(),
      bytes: JSON.stringify(chapters).length,
      chapters,
      origin: {
        source: src.name || '',
        bookUrl: book.bookUrl || '',
        tocUrl,
        raw: src.raw || null,
        tocCount: toc.length,
        baseChapter: base,
      },
    };
    await matPut(next);
    RDR.book = next;
    RDR.ch = match >= 0 ? Math.max(0, Math.min(chapters.length - 1, match - base)) : 0;
    RDR.pageIdx = 0;
    RDR.tocs = null;
    saveReadPos();
    renderReader();
    toast('已换到 ' + (src.name || '') + '：第 ' + (base + RDR.ch + 1) + ' / ' + toc.length + ' 章'
      + (match < 0 ? '（没对上原章节，从头读）' : ''));
  } catch (e) {
    toast('换源失败：' + (e.message || e));
    renderSourcePicker();
  }
}

// 抓一本书：一次抓前几章存成材料（整本抓太慢，且书源站会限流）。
// 单章失败不整本放弃——原生侧的 bookChapters 会把失败章节带 error 返回，这里只收成功的。
const BOOK_BATCH = 5;
async function addBookToShelf(src, book, btn) {
  if (!sourceReady(src)) return;
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  try {
    const info = await nativeCall('bookInfo', { source: src.raw, url: book.bookUrl }, 40000);
    const tocUrl = (info && info.tocUrl) || book.bookUrl;
    const toc = await nativeCall('bookToc', { source: src.raw, url: tocUrl }, 40000);
    if (!toc || !toc.length) throw new Error('目录是空的');
    const want = Math.min(BOOK_BATCH, toc.length);
    const urls = toc.slice(0, want).map((c) => c.url).filter(Boolean);
    const got = await nativeCall('bookChapters', { source: src.raw, urls, limit: want }, 120000);
    const chapters = [];
    (got || []).forEach((g, i) => {
      if (!g || !g.text) return;
      const t = (toc[i] && toc[i].title) || ('第 ' + (i + 1) + ' 章');
      chapters.push({ title: (book.name || '未命名') + ' · ' + t, text: g.text, url: g.url || (toc[i] && toc[i].url) || '' });
    });
    if (!chapters.length) throw new Error('前几章都没抓到正文');
    const payload = JSON.stringify(chapters);
    await matPut({
      id: 'src:' + (book.bookUrl || book.name || Date.now()),
      name: book.name || '未命名',
      kind: 'text',
      savedAt: Date.now(),
      bytes: payload.length,
      chapters,
      shelf: true,   // 这个入口就叫「加入书架」
      origin: { source: src.name || '', bookUrl: book.bookUrl || '', tocUrl, raw: src.raw || null, tocCount: toc.length },
    });
    toast('已加入书架（抓到 ' + chapters.length + ' 章 / 共 ' + toc.length + ' 章，目录里可「继续抓」）');
    if (btn) { btn.disabled = false; btn.textContent = '已加入'; }
  } catch (e) {
    // 正文抓不到（多半是站点靠 JS 出正文）：别让用户卡死在这里，
    // 直接把按钮换成「浏览器打开」——网页那边真内核能跑 JS。
    toast('抓取失败：' + (e.message || e));
    if (btn) {
      btn.disabled = false;
      btn.textContent = '浏览器打开';
      btn.onclick = () => openInBrowser(book.bookUrl);
    }
  }
}

// 「继续抓下一批」：书源的书一次只抓前几章存成本地材料（省流量、快），
// 但用户读到第 5 章就没路了。这里按 origin 里存的书源/目录地址，接着往后抓一批并落库。
// 注意：origin 里既有源 JSON（抓正文用），也有 tocUrl（拿完整目录用），两样缺一不可。
const MORE_BATCH = 20;

async function fetchMoreChapters(n) {
  const b = RDR.book;
  if (!b) return;
  const o = b.origin || null;
  const btn = document.getElementById('moreCh');
  // NG 导进来的书走另一条路（ng.chapter 一次一章，且 NG 那边得先缓存过）
  if (o && o.ng) return fetchMoreNgChapters(btn);
  if (!o || !o.raw) { toast('这本书没有书源信息（可能是导入的文件），抓不了后面的章节'); return; }
  if (!o.tocUrl) { toast('这本书没记目录地址，抓不了后面的章节'); return; }
  // 换过源的书章节不是从目录第 1 章开始的：origin.baseChapter 记着 chapters[0] 在目录里的位置
  const have = ((o && o.baseChapter) || 0) + (b.chapters || []).length;
  const want = Math.max(1, n || MORE_BATCH);
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  try {
    const toc = await nativeCall('bookToc', { source: o.raw, url: o.tocUrl }, 90000);
    if (!toc || !toc.length) throw new Error('目录是空的');
    if (have >= toc.length) { toast('已经抓到最后一章了（共 ' + toc.length + ' 章）'); return; }
    const take = Math.min(want, toc.length - have);
    const slice = toc.slice(have, have + take);
    const urls = slice.map((c) => c.url).filter(Boolean);
    if (!urls.length) throw new Error('后面这些章节没有可用地址');
    const got = await nativeCall('bookChapters', { source: o.raw, urls, limit: take }, 300000);
    const added = [];
    (got || []).forEach((g, i) => {
      if (!g || !g.text) return;
      const c = slice[i] || {};
      added.push({
        title: (b.name || '未命名') + ' · ' + (c.title || ('第 ' + (have + i + 1) + ' 章')),
        text: g.text,
        url: g.url || c.url || '',
      });
    });
    if (!added.length) {
      const why = (got && got[0] && got[0].error) ? ('（' + got[0].error + '）') : '';
      throw new Error('这一批都没抓到正文' + why);
    }
    b.chapters = (b.chapters || []).concat(added);
    o.tocCount = toc.length;
    b.origin = o;
    RDR.book = b;
    const payload = b.chapters.map((c) => ({ title: c.title || '', text: c.text || '', html: c.html || '' }));
    await matPut({
      id: RDR.key,
      name: b.name || '未命名材料',
      kind: 'text',
      savedAt: Date.now(),
      bytes: JSON.stringify(payload).length,
      chapters: payload,
      origin: o,
    });
    toast('又抓了 ' + added.length + ' 章（现有 ' + b.chapters.length + ' / ' + toc.length + ' 章）');
    if (document.getElementById('bookText')) renderTextBook(); else showBookToc();
  } catch (e) {
    toast('抓取失败：' + (e.message || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '继续抓 ' + MORE_BATCH + ' 章'; }
  }
}

// 「继续抓 NG 章」：NG 的书一次一章（ng.chapter），NG 那边没缓存就当场失败，
// 所以一次只抓 3 章、失败立刻停并说原因，不空转。
async function fetchMoreNgChapters(btn) {
  const b = RDR.book;
  if (!b) return;
  if (!nativePort()) { toast('要在 App 里才能取 NG 的章节'); return; }
  const o = b.origin || { ng: true };
  const workKey = String(o.workKey || '');
  if (!workKey) { toast('这本书缺 work_key（NG 那边字段没对上），取不了后面的章节'); return; }
  const lastIdx = (b.chapters || []).reduce((m, c) => Math.max(m, Number(c.idx) || 0), -1);
  const start = lastIdx + 1;
  const WANT = 3;
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  let added = 0;
  let why = '';
  try {
    for (let i = 0; i < WANT; i++) {
      const idx = start + i;
      const r = await coreCall('ng.text', { workKey, index: idx }, 25000);
      if (!r || !r.ok || !String(r.text || '').trim()) {
        why = (r && r.error) || '这一章还没缓存（先在 NG 里翻到这一章）';
        break;
      }
      b.chapters.push({ idx, title: r.title || ('第 ' + (idx + 1) + ' 章'), text: String(r.text) });
      added++;
    }
    if (!added) throw new Error(why || '没抓到正文');
    o.ng = true;
    o.lastIdx = start + added - 1;
    b.origin = o;
    const payload = b.chapters.map((c) => ({ idx: Number(c.idx) || 0, title: c.title || '', text: c.text || '' }));
    await matPut({
      id: RDR.key, name: b.name || 'NG 书', kind: 'text', savedAt: Date.now(),
      bytes: JSON.stringify(payload).length, chapters: payload, origin: o,
    });
    toast('又抓了 ' + added + ' 章（共 ' + b.chapters.length + ' 章）' + (why ? '；下一章：' + why : ''));
    if (document.getElementById('bookText')) renderTextBook(); else showBookToc();
  } catch (e) {
    toast('继续抓失败：' + (e.message || e));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '继续抓 NG 3 章'; }
  }
}

// 阅读器首页的「最近读过」：所有读过的格式（PDF/图片/漫画/EPUB/TXT/MD/DOCX）都列，
// 按最近打开时间倒序；每行可「加入书架」，行内小字标格式和状态。
async function fillRecentMaterials() {
  const box = document.getElementById('recentMats');
  if (!box) return;
  let all = [];
  try { all = await matAll(); } catch { return; }
  all.sort((a, b) => (b.lastOpenedAt || b.savedAt || 0) - (a.lastOpenedAt || a.savedAt || 0));
  if (!all.length) { box.innerHTML = ''; return; }
  const day = (ts) => {
    const d = new Date(ts || 0);
    return (d.getMonth() + 1) + '/' + d.getDate();
  };
  const fmt = (k) => ({ pdf: 'PDF', image: '图片', comic: '漫画', epub: 'EPUB', kindle: 'AZW3', md: 'MD', docx: 'DOCX', text: '文本', web: '网页' })[k] || (k || '材料');
  box.innerHTML = '<div class="sub" style="margin-bottom:6px">最近读过</div>'
    + all.slice(0, 12).map((r) => {
      const onShelf = r.shelf === true;
      const stateText = r.tooBig ? MAT_TOO_BIG : (onShelf ? '已在书架' : '仅最近');
      return '<div class="it" data-mat="' + esc(r.id) + '" style="display:flex;align-items:center;gap:8px">'
        + '<div style="flex:1;min-width:0"><div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
        + esc(r.name || '未命名材料') + '</div>'
        + '<div class="sub">' + day(r.lastOpenedAt || r.savedAt) + ' · ' + fmt(r.kind) + ' · ' + stateText
        + (r.tooBig ? '' : ' · ' + Math.round(matBytes(r) / 1024) + 'KB') + '</div></div>'
        + (onShelf
          ? '<button class="btn ghost" disabled style="width:auto;padding:6px 8px;font-size:12px;opacity:.5">已在书架</button>'
          : '<button class="btn ghost" data-shelf="' + esc(r.id) + '" style="width:auto;padding:6px 8px;font-size:12px">加入书架</button>')
        + '<button class="btn ghost" data-del="' + esc(r.id) + '" style="width:auto;padding:6px 8px;font-size:12px">删除</button>'
        + '</div>';
    }).join('');
  box.querySelectorAll('[data-mat]').forEach((el) => {
    el.onclick = (e) => {
      const ds = (e.target && e.target.dataset) || {};
      if (ds.del || ds.shelf) return;
      openStoredMaterial(el.dataset.mat);
    };
  });
  box.querySelectorAll('[data-del]').forEach((el) => {
    el.onclick = async (e) => {
      e.stopPropagation();
      await matDelete(el.dataset.del);
      fillRecentMaterials();
    };
  });
  box.querySelectorAll('[data-shelf]').forEach((el) => {
    el.onclick = async (e) => {
      e.stopPropagation();
      const r = await matAddToShelf(el.dataset.shelf);
      toast(r.msg);
      fillRecentMaterials();
      if (state.tab === 'shelf') renderShelfTab();
    };
  });
}

// 系统内核渲染出来的分页图：只读浏览，取词请点「文字视图」
// 缩放走双指手势（attachZoomPan），按钮收进右侧浮层，跟其它阅读视图保持一致
function renderNativePdf() {
  window.__zenusMenuMode = 'pdfpage';
  const pages = RDR.nativePages || [];
  const imgs = pages.map((u, i) =>
    '<div class="npWrap" data-page="' + i + '" style="overflow:hidden;touch-action:pan-y;margin:0 0 10px">'
    + '<img class="npImg" src="' + esc(u) + '" alt="第 ' + (i + 1) + ' 页" '
    + 'style="width:100%;display:block;background:#fff;will-change:transform">'
    + '</div>'
  ).join('');
  RDR.toolsVisible = true;
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name || 'PDF') + '</span><span>系统内核渲染 · ' + pages.length + ' 页 · 双指缩放</span></div>'
    + '<div class="hint">这份 PDF 没有嵌入字体，前端画不出字，已用系统内核渲染成图片（字形可能和原件不同，二维码/印章不受影响）。'
    + (RDR.textLines && RDR.textLines.length ? '要看字/取词请点右侧「文字视图」。' : '') + '</div>'
    + imgs
    ;

  const wraps = [...view.querySelectorAll('.npWrap')];
  const gotoPage = (i) => {
    const idx = Math.max(0, Math.min(wraps.length - 1, i));
    if (!wraps[idx]) return;
    RDR.npIndex = idx;
    RDR.page = idx + 1;                       // 让「知识点/看图出题」知道当前是哪一页
    wraps[idx].scrollIntoView({ block: 'start', behavior: 'smooth' });
    scheduleHideTools();
  };
  wraps.forEach((w, i) => {
    const im = w.querySelector('.npImg');
    if (im) bindImageActions(im, { kind: 'pdfpage', src: pages[i], name: (RDR.name || 'PDF') + '-第' + (i + 1) + '页', pages, index: i });
    w.onclick = () => {
      RDR.npIndex = i;
      RDR.page = i + 1;
      openImageViewer(pages, i);
    };
  });
  // 动作统一走壳的长按菜单（全屏/知识点/出题/文字视图/用其他应用/关闭）
  bindFlipGestures(view, { prev: () => {}, next: () => {}, middle: toggleTools });
  view.scrollTop = 0;
}

// App 里：把刚选中的文件交给系统/其他应用打开（自己解析不了的 PDF 走这里）
function openWithSystemApp() {
  if (!nativePort()) return toast('这个功能只在 App 里可用');
  nativeCall('openLastFile', {}, 4000)
    .then((ok) => { if (!ok) toast('系统里没有能打开它的应用'); })
    .catch(() => toast('调用失败，试试在文件管理器里打开'));
}

// 从别的 App 分享进来（share.html 存在 localStorage 里）
function checkShared() {
  let data = null;
  try { data = JSON.parse(localStorage.getItem('zenus.shared.v1') || 'null'); } catch { data = null; }
  if (!data) return false;
  try { localStorage.removeItem('zenus.shared.v1'); } catch { /* 忽略 */ }
  if (Date.now() - (data.at || 0) > 10 * 60 * 1000) return false;   // 超过 10 分钟的旧分享不自动弹
  const payload = (data.text && data.text.length > 200) ? data.text : (data.url || data.text || '');
  if (!payload) return false;
  return payload;
}

// ── 开放书源：直接下载整本书（EPUB/TXT），而不是抓网页摘要 ──────
// 现实：中文教材/教辅的正文大多在文档站（付费墙+反爬），抓不到；
// 能拿到的是「开放书源」里现成的电子书文件。下载下来我们用解析器读，质量最高。

const FIND_SRC = { se: 'se', wikisource: 'wikisource', bocha: 'bocha' };

// ① Standard Ebooks：英文公版，CORS 开放，能直接下载 EPUB
async function searchStandardEbooks(q) {
  const html = await (await fetch('https://standardebooks.org/ebooks?query=' + encodeURIComponent(q))).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const seen = new Set();
  const out = [];
  doc.querySelectorAll('a[href^="/ebooks/"]').forEach((a) => {
    const href = a.getAttribute('href');
    const m = /^\/ebooks\/([a-z0-9-]+)\/([a-z0-9-]+)$/.exec(href);
    if (!m || seen.has(href)) return;
    seen.add(href);
    const pretty = (slug) => slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    out.push({
      name: pretty(m[2]),
      author: pretty(m[1]),
      url: 'https://standardebooks.org' + href,
      kind: 'epub',
    });
  });
  return out.slice(0, 12);
}


// ② 维基文库：中文公版（需能访问维基）。两条 API 都带 origin=* 显式允许跨域
async function searchWikisource(q) {
  const api = 'https://zh.wikisource.org/w/api.php?action=query&list=search&srlimit=10&format=json&origin=*'
    + '&srsearch=' + encodeURIComponent(q);
  const j = await (await fetch(api)).json();
  const hits = (j.query && j.query.search) || [];
  return hits.map((h) => ({ name: h.title, url: 'https://zh.wikisource.org/wiki/' + encodeURIComponent(h.title), kind: 'text' }));
}

async function wikisourceText(title) {
  const api = 'https://zh.wikisource.org/w/api.php?action=parse&prop=text&format=json&origin=*&page='
    + encodeURIComponent(title);
  const j = await (await fetch(api)).json();
  if (!j.parse || !j.parse.text) throw new Error('取不到条目正文');
  const text = htmlToReadableText(j.parse.text['*'], 'https://zh.wikisource.org/');
  if (text.length < 200) throw new Error('正文太短，可能只是目录页');
  return text;
}

// 打开下载好的 EPUB 直接进阅读器
async function importEbookFile(file) {
  hideTools();
  await openEpubBook(file);
}

// ── G：找网络教材 ────────────────────────────────────────
// 两条通道：
//   ① 开放书源白名单（公有领域/免费公开）→ 直接给搜索链接，用系统浏览器打开
//   ② 博查搜索 API（设置里填 key）→ 拿到 标题/链接/摘要，可勾选后当短文导入
// 说明：浏览器不能随便抓任意网站的正文（跨域限制），所以「导入」进去的是摘要正文，
// 或者只是链接；能抓到的站点才给全文。

const OPEN_SOURCES = [
  { name: '维基文库（中文，公有领域）', url: 'https://zh.wikisource.org/w/index.php?search={q}' },
  { name: 'Project Gutenberg（公版书）', url: 'https://www.gutenberg.org/ebooks/search/?query={q}' },
  { name: 'MIT OpenCourseWare（公开课）', url: 'https://ocw.mit.edu/search/?q={q}' },
  { name: '可汗学院（数学/科学）', url: 'https://zh.khanacademy.org/search?page_search_query={q}' },
  { name: '中国大学 MOOC', url: 'https://www.icourse163.org/search.htm?search={q}' },
  { name: 'GitHub 开源教材', url: 'https://github.com/search?q={q}&type=repositories' },
];

const FIND = { query: '', items: [], busy: false, note: '', judged: false, src: 'se' };

// 这些站的正文是 JS 动态加载的图片切片 + 付费墙（道客巴巴/豆丁/淘豆/Book118/百度文库…），
// 浏览器端抓不到，硬抓也涉及侵权 —— 在列表里直接标出来，别让用户白勾。
const DOC_SITES = /doc88|docin|taodocs|book118|jinchutou|renrendoc|360doc|wenku[.]baidu|mbalib/i;

async function bochaSearch(q) {
  const res = await fetch('https://api.bochaai.com/v1/web-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.searchKey },
    body: JSON.stringify({ query: q, count: 10, summary: true }),
  });
  if (!res.ok) throw new Error('搜索 HTTP ' + res.status);
  const j = await res.json();
  const pages = (j && j.data && j.data.webPages && j.data.webPages.value) || [];
  return pages.map((p) => ({
    name: p.name || p.displayUrl || p.url,
    url: p.url,
    snippet: p.snippet || '',
    summary: p.summary || '',
  }));
}

// 让 AI 只看「标题+摘要」判一下值不值得读（不下载正文，很便宜）
async function judgeItems(items) {
  if (!settings.key || !items.length) return items;
  const brief = items.slice(0, 8).map((it, i) =>
    (i + 1) + '. 标题：' + it.name + '\n摘要：' + (it.summary || it.snippet || '').slice(0, 220)).join('\n\n');
  const sys = '你帮学习者挑材料，只输出 JSON。';
  const user = '下面是搜索结果。逐条判断适不适合当学习材料：'
    + '能不能直接读（是不是正文而不是导航/广告/付费墙）、属于语言类还是技术类、大概难度。\n\n'
    + brief + '\n\n返回 JSON：{"items":[{"i":1,"usable":true 或 false,"kind":"language 或 tech","level":"入门/中级/进阶","why":"一句话理由"}]}';
  try {
    let content = await coreAsk('judge-search', {
      system: sys, input: user, json: true, temperature: 0.2, context: { scope: 'browser' },
    });
    if (!content) {
      const res = await fetch(settings.apiBase + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
        body: JSON.stringify({
          model: settings.model,
          messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
          response_format: { type: 'json_object' },
          temperature: 0.2,
        }),
      });
      if (!res.ok) return items;
      const j = await res.json();
      content = j.choices[0].message.content;
    }
    const d = JSON.parse(content);
    for (const it of d.items || []) {
      const idx = (it.i || 0) - 1;
      if (items[idx]) Object.assign(items[idx], { usable: it.usable, kind: it.kind, level: it.level, why: it.why });
    }
  } catch { /* 判不了就照常列出来 */ }
  return items;
}

function renderFind() {
  const q = FIND.query;
  const srcLinks = OPEN_SOURCES.map((s) => {
    const url = s.url.replace('{q}', encodeURIComponent(q || '英语 精读'));
    return '<div class="it"><span>' + esc(s.name) + '</span>'
      + '<a href="' + url + '" target="_blank" rel="noopener" style="color:var(--acc);font-size:12px">打开</a></div>';
  }).join('');

  const items = FIND.items.map((it, i) => {
    if (FIND.src === 'se' || FIND.src === 'wikisource') {
      return '<div class="it"><div style="min-width:0"><b>' + esc(it.name) + '</b>'
        + (it.author ? ' <small class="sub">' + esc(it.author) + '</small>' : '')
        + '<div class="sub" style="margin-top:4px">' + esc(it.url.replace(/^https?:\/\//, '').slice(0, 56)) + '</div></div>'
        + '<button class="btn primary" data-get="' + i + '" style="width:auto;padding:8px 12px;font-size:13px;white-space:nowrap">'
        + (FIND.src === 'se' ? '打开书页' : '取正文并导入') + '</button></div>';
    }
    const docSite = DOC_SITES.test(it.url || '');
    if (docSite) it.usable = false;
    const label = docSite ? '🚫 文档站，抓不到正文'
      : it.usable === true ? '✅ 适合' : it.usable === false ? '⛔ 不建议' : '📄 待判';
    const meta = [it.kind === 'tech' ? '技术类' : it.kind === 'language' ? '语言类' : '', it.level || ''].filter(Boolean).join(' · ');
    return '<div class="it" style="align-items:flex-start;flex-direction:column;gap:6px">'
      + '<label style="display:flex;gap:8px;align-items:flex-start;width:100%">'
      + '<input type="checkbox" data-pick="' + i + '"' + (it.usable === false || docSite ? '' : ' checked') + ' style="margin-top:3px">'
      + '<span><b>' + esc(it.name) + '</b> <small>' + label + (meta ? ' · ' + esc(meta) : '') + '</small>'
      + '<div class="sub" style="margin-top:4px">' + esc((it.why || it.summary || it.snippet || '').slice(0, 180)) + '</div>'
      + '<a href="' + esc(it.url) + '" target="_blank" rel="noopener" style="color:var(--acc);font-size:12px">原网页</a>'
      + '</span></label></div>';
  }).join('');

  const tabBtn = (id, label) => '<button class="btn ' + (FIND.src === id ? 'primary' : 'ghost')
    + '" data-src="' + id + '" style="flex:1;padding:9px 6px;font-size:13px">' + label + '</button>';
  const srcHint = FIND.src === 'se' ? '英文公版书：这里只能搜+打开书页（站点禁止自动下载），下载后回「选择文件」导入'
    : FIND.src === 'wikisource' ? '中文公版（古籍/典籍），直接取正文导入'
    : '全网搜（博查）：多数站点抓不到正文，只作发现用';
  view.innerHTML =
    '<div class="meta"><span>找教材</span><span>' + (FIND.src === 'bocha'
      ? (settings.searchKey ? '博查已接' : '未填搜索 key') : '开放书源') + '</span></div>'
    + '<div class="row" style="margin:6px 0">' + tabBtn('se', 'Standard Ebooks')
    + tabBtn('wikisource', '维基文库') + tabBtn('bocha', '全网搜') + '</div>'
    + '<div class="hint">' + srcHint + '</div>'
    + (FIND.src === 'wikisource'
      ? '<div class="hint">中文教材/教辅的正版免费源是「国家中小学智慧教育平台」：在里面下载 PDF 后回「选择文件」导入（它需要登录，我这边不抓）。'
        + '<div class="row" style="margin:6px 0"><button class="btn ghost" id="eduOpen">打开国家中小学智慧教育平台</button></div></div>'
      : '')
    + '<div class="row" style="margin:6px 0"><input class="t" id="findQ" placeholder="想找什么？英文书名/作者，或中文典籍名" value="' + esc(q) + '">'
    + '<button class="btn primary" id="findGo" style="width:96px">搜索</button></div>'
    + (FIND.note ? '<div class="hint">' + esc(FIND.note) + '</div>' : '')
    + (FIND.busy ? '<div class="empty"><span class="spin"></span> 正在搜…</div>' : '')
    + (items ? '<h2>搜索结果</h2><div class="list">' + items + '</div>'
      + (FIND.src === 'bocha'
        ? '<div class="row" style="margin-top:10px"><button class="btn primary" id="findImport">把勾选的当短文导入</button></div>'
          + '<div class="hint">能抓到全文的才当教材；抓不到的只留链接。</div>'
        : '') : '')
    + '<h2>开放书源（公有领域 / 免费公开）</h2><div class="list">' + srcLinks + '</div>'
    + '<div class="row" style="margin-top:12px"><button class="btn ghost" id="findBack">← 回阅读</button></div>';

  document.getElementById('findBack').onclick = () => renderReader();
  const eduBtn = document.getElementById('eduOpen');
  if (eduBtn) eduBtn.onclick = () => window.open('https://basic.smartedu.cn/tchMaterial', '_blank', 'noopener');
  view.querySelectorAll('[data-src]').forEach((b) => {
    b.onclick = () => { FIND.src = b.dataset.src; FIND.items = []; FIND.note = ''; renderFind(); };
  });
  document.getElementById('findGo').onclick = async () => {
    const query = (document.getElementById('findQ').value || '').trim();
    if (!query) return toast('先写想搜什么');
    FIND.query = query;
    FIND.items = [];
    FIND.note = '';
    if (FIND.src === 'bocha' && !settings.searchKey) {
      FIND.note = '全网搜要先在设置里填博查 key；不然就用前两个开放书源。';
      return renderFind();
    }
    FIND.busy = true; renderFind();
    try {
      if (FIND.src === 'se') {
        FIND.items = await searchStandardEbooks(query);
        FIND.note = FIND.items.length ? '找到 ' + FIND.items.length + ' 本，点「打开书页」→ 在浏览器里下载 EPUB → 回来「选择文件」导入'
          : '没搜到，换个英文关键词试试';
      } else if (FIND.src === 'wikisource') {
        FIND.items = await searchWikisource(query);
        FIND.note = FIND.items.length ? '找到 ' + FIND.items.length + ' 条，点「取正文并导入」' : '没搜到（维基需要能访问 zh.wikisource.org）';
      } else {
        FIND.items = await bochaSearch(query);
        FIND.note = '找到 ' + FIND.items.length + ' 条，正在让 AI 判断哪些能用…';
        renderFind();
        FIND.items = await judgeItems(FIND.items);
        FIND.note = '判断完成。勾选要的，点下面导入（能抓到全文才当教材）。';
      }
    } catch (err) {
      FIND.note = '搜索失败：' + err.message;
    }
    FIND.busy = false;
    renderFind();
  };
  view.querySelectorAll('[data-get]').forEach((b) => {
    b.onclick = async () => {
      const it = FIND.items[Number(b.dataset.get)];
      if (!it) return;
      b.disabled = true;
      b.textContent = '处理中…';
      try {
        if (FIND.src === 'se') {
          // 站点明说「自动下载会封 IP 24 小时」→ 不代下载，打开书页让你自己点
          window.open(it.url, '_blank', 'noopener');
          b.disabled = false;
          b.textContent = '打开书页';
          FIND.note = '已用浏览器打开书页：在那儿点 EPUB 下载，下完回这里「选择文件」导入即可。';
          renderFind();
        } else {
          const text = await wikisourceText(it.name);
          importAsText([{ name: it.name, url: it.url, full: text, via: '维基文库 API' }], it.name, 1);
        }
      } catch (err) {
        b.disabled = false;
        b.textContent = FIND.src === 'se' ? '下载并导入' : '取正文并导入';
        FIND.note = '失败：' + err.message + (FIND.src === 'se' ? '（可能需要能访问 standardebooks.org）' : '（可能需要能访问 zh.wikisource.org）');
        renderFind();
      }
    };
  });
  const imp = document.getElementById('findImport');
  if (imp) imp.onclick = async () => {
    const picks = [...view.querySelectorAll('[data-pick]')].filter((c) => c.checked)
      .map((c) => FIND.items[Number(c.dataset.pick)]).filter(Boolean);
    if (!picks.length) return toast('先勾几条');
    imp.disabled = true;
    let full = 0;
    for (let i = 0; i < picks.length; i++) {
      imp.textContent = '正在抓正文 ' + (i + 1) + '/' + picks.length + '…';
      const got = await fetchFullText(picks[i].url);
      if (got) { picks[i].full = got.text; picks[i].via = got.via; full++; }
    }
    imp.disabled = false;
    importAsText(picks, FIND.query, full);
  };
}

function importAsText(items, query, fullCount, prefix) {
  const NL = String.fromCharCode(10);
  const body = items.map((it) => '## ' + it.name + NL + NL
    + (it.full
      ? it.full + NL + NL + '> 全文经「' + it.via + '」通道抓取'
      : '> ⚠️ 没抓到正文（跨域限制），下面只是搜索摘要，不要当教材。' + NL + NL
        + (it.summary || it.snippet || '（没有摘要）'))
    + NL + NL + '来源：' + it.url).join(NL + NL);
  const name = (prefix || '找教材') + '：' + (query || '未命名');
  RDR.kind = 'md';
  RDR.pdf = null;
  RDR.book = { name: name, chapters: mdChapters(body) };
  RDR.ch = 0;
  RDR.pageIdx = 0;
  RDR.key = name + '|' + body.length;
  RDR.textLines = [];
  renderReader();
  const n = fullCount == null ? items.filter((i) => i.full).length : fullCount;
  toast('导入 ' + items.length + ' 条：全文 ' + n + ' 条' + (n < items.length ? '，其余只有摘要' : ''));
}

// ── 视觉模型：真正"看懂图"（Qwen-VL / SiliconFlow，OpenAI 兼容接口）────
// OCR 只认字；几何图形、函数图像、思维导图这种要靠视觉模型。

const VISION_PROMPT = '这是一张学习材料的截图（可能是题目、教材页、图表或思维导图）。请：'
  + '① 一句话说清它讲什么；'
  + '② 提取要点——如果是几何/图表题，要说明图形与已知条件的关系，不要只抄文字；'
  + '③ 语言材料列出生词和固定搭配，理科材料列出公式/定理；'
  + '④ 出 3 道自测题（每题 4 个选项，给正确答案下标和解析）。'
  + '只输出 JSON：{"summary":"","points":[""],"words":[{"w":"","cn":"","note":""}],'
  + '"quiz":[{"q":"","options":["","","",""],"a":0,"why":""}]}';

function visionReady() {
  return !!(settings.visionKey && settings.visionBase && settings.visionModel);
}

// 从大模型返回里挖出 JSON（有些模型会包 ```json 或加前言）
function pickJson(text) {
  const t = String(text || '');
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const body = fence ? fence[1] : t;
  try { return JSON.parse(body); } catch { /* 再试找花括号 */ }
  const s = body.indexOf('{');
  const e = body.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try { return JSON.parse(body.slice(s, e + 1)); } catch { /* 放弃 */ }
  }
  throw new Error('模型没按 JSON 回');
}

async function askVision(dataUrl) {
  const res = await fetch(settings.visionBase.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.visionKey },
    body: JSON.stringify({
      model: settings.visionModel,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: VISION_PROMPT },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      }],
      temperature: 0.3,
    }),
  });
  if (!res.ok) throw new Error('视觉模型 HTTP ' + res.status);
  const j = await res.json();
  const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return pickJson(content);
}

// 把 <img> 缩到合适大小转 dataURL（太大既慢又贵）
function imageToDataUrl(img, maxW) {
  const w0 = img.naturalWidth || img.width || 800;
  const h0 = img.naturalHeight || img.height || 600;
  const scale = Math.min(1, (maxW || 1400) / w0);
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * scale);
  c.height = Math.round(h0 * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
}

async function pdfPageDataUrl(n, maxW) {
  const page = await RDR.pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(3, (maxW || 1400) / base.width);
  const vp = page.getViewport({ scale: scale });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c.toDataURL('image/jpeg', 0.85);
}

// 统一入口：dataUrl + 标题 → 走视觉模型 → 复用「知识点」面板渲染
async function showVisionPoints(dataUrl, title) {
  if (!visionReady()) {
    toast('先在设置里填视觉模型的 Key');
    state.tab = 'settings';
    return render();
  }
  const ch = { title: title || '看图', text: '' };
  renderPoints({ loading: true }, ch);
  try {
    const data = await askVision(dataUrl);
    rememberPoints(data);
    renderPoints(data, ch);
  } catch (err) {
    renderPoints({ error: err.message }, ch);
  }
}

async function visionFromImage() {
  const img = document.getElementById('imgView');
  if (!img) return;
  if (!img.complete) await new Promise((r) => { img.onload = r; });
  const url = imageToDataUrl(img, 1400);
  showVisionPoints(url, RDR.name || '看图');
}

async function visionFromPdfPage() {
  if (!RDR.pdf) return;
  toast('正在把这一页转成图片…');
  const url = await pdfPageDataUrl(RDR.page, 1400);
  showVisionPoints(url, RDR.name + ' · 第 ' + RDR.page + ' 页');
}

// ── 图片：直接看图 / OCR / 出题 ─────────────────────────
async function openImageFile(f) {
  // 先看 File.size，超 30MB 不读进内存，只留元数据
  if ((f.size || 0) > MAT_MAX_BYTES) {
    await matStoreTooBig(f, 'image');
    view.innerHTML = '<div class="empty">太大 · 未保存内容<br><span class="sub">《'
      + esc(f.name || '这张图片') + '》超过 30MB，没法存进材料。请重新选择小一点的文件。</span>'
      + '<div class="row" style="margin-top:14px"><button class="btn primary" id="tooBigBack">返回</button></div></div>';
    const back = document.getElementById('tooBigBack');
    if (back) back.onclick = () => renderReader();
    return;
  }
  resetBook();
  RDR.kind = 'image';
  RDR.name = f.name;
  RDR.srcUrl = URL.createObjectURL(f);
  RDR.key = docKey(f);
  RDR.textLines = [];
  RDR.page = 1;
  RDR.total = 1;
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    await matPut({ id: RDR.key, name: f.name, kind: 'image', bytes: bytes.byteLength, blob: bytes });
    await matTrim();
  } catch (e) { /* 存不下来照旧能看图 */ }
  renderReader();
}

async function ocrImage() {
  const img = document.getElementById('imgView');
  if (!img) return;
  if (!img.complete) await new Promise((r) => { img.onload = r; });
  ocrStatus('正在准备识别引擎（首次约 9MB，之后走缓存）…');
  try {
    const T = await ensureTesseract();
    const worker = await T.createWorker(['chi_sim', 'eng'], 1, {
      workerPath: 'vendor/ocr/worker.min.js',
      corePath: 'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
      langPath: 'vendor/ocr/',
      logger: (m) => { if (m.status === 'recognizing text') ocrStatus('识别中… ' + Math.round((m.progress || 0) * 100) + '%'); },
    });
    try {
      const { data } = await worker.recognize(img);
      const lines = String(data.text || '').split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean);
      RDR.textLines = lines;
      const st = document.getElementById('ocrStatus');
      if (st) st.remove();
      renderReader();
      toast(lines.length ? ('识别出 ' + lines.length + ' 行') : '这张图没认出文字');
    } finally { try { await worker.terminate(); } catch { /* 已结束 */ } }
  } catch (err) {
    ocrStatus('识别失败：' + err.message);
  }
}

function renderImage() {
  window.__zenusMenuMode = 'image';   // 只在这个视图里才让 App 接管长按
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name) + '</span><span>图片 · 双指缩放 · 长按出菜单</span></div>'
    + '<div id="imWrap" style="overflow:visible;touch-action:pan-y;margin-bottom:12px">'
    + '<img id="imgView" src="' + RDR.srcUrl + '" alt="" style="width:100%;display:block;border-radius:8px;background:#fff;will-change:transform">'
    + '</div>'
    + (RDR.textLines && RDR.textLines.length
      ? '<h2>识别出的文字</h2><div class="bookText plain" style="font-size:14px">'
        + RDR.textLines.map((l) => '<p>' + esc(l) + '</p>').join('') + '</div>'
      : '<div class="hint" style="margin-top:10px">这是图片，没有文字层。长按图片 → 菜单里选「识别文字」做 OCR，之后就能取词、出知识点。</div>')
    ;
  const wrapEl = document.getElementById('imWrap');
  const imgEl = document.getElementById('imgView');
  if (wrapEl && imgEl) attachZoomPan(wrapEl, imgEl);
  bindFlipGestures(view, { prev: () => {}, next: () => {}, middle: toggleTools });
  flipHintOnce();
  view.scrollTop = 0;
}

// ── 漫画（kind:'comic'）：一章一份材料，纵向往下滑着看 ──────────
// 来源：App 里 ≡ 菜单「存为漫画」把当前章节的图打成一个 zip 交过来，
// 解包后每张图是一个 Blob 存在 IndexedDB 里（离线可读，不用回头联网）。
const MAT_COMIC_MAX_BYTES = MAT_MAX_BYTES;      // 单章上限：统一 30MB（超了只存 tooBig 元数据）

function openComicMaterial(rec) {
  matTouch(rec.id).catch(() => {});            // 从库里打开也算最近一次阅读
  resetBook();
  RDR.kind = 'comic';
  RDR.name = rec.name || '漫画';
  RDR.key = rec.id;
  RDR.comicBlobs = rec.images || [];
  RDR.comicUrls = RDR.comicBlobs.map((b) => {
    try { return URL.createObjectURL(b); } catch { return ''; }
  }).filter(Boolean);
  RDR.urls = RDR.comicUrls;      // 复用 resetBook 的统一释放
  renderReader();
  const r = readPositions[RDR.key];
  if (r && r.ratio) requestAnimationFrame(() => scrollToRatio(r.ratio));
}

function renderComic() {
  const urls = RDR.comicUrls || [];
  if (!urls.length) {
    view.innerHTML = '<div class="empty">这份漫画里没有可显示的图片。</div>';
    return;
  }
  window.__zenusMenuMode = 'image';   // 图片上长按给原生菜单（识别文字/存图）
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name || '漫画') + '</span><span id="cmLabel">'
    + urls.length + ' 张</span></div>'
    + '<div id="cmWrap" style="display:flex;flex-direction:column;gap:2px;background:#000">'
    + urls.map((u, i) =>
      '<img class="cmImg" data-i="' + i + '" src="' + u + '" loading="lazy" alt=""'
      + ' style="width:100%;height:auto;display:block;background:#000">').join('')
    + '</div>'
    + '<div class="floating pager" id="cmTools">'
    + '<button id="cmTop">▲ 开头</button><button id="cmClose" class="t-close">关闭</button></div>';
  document.getElementById('cmClose').onclick = () => leaveReader();
  document.getElementById('cmTop').onclick = () => { view.scrollTop = 0; };
  // 点图进全屏（复用已有的双指缩放查看器），左右滑动看下一张
  view.querySelectorAll('.cmImg').forEach((img) => {
    img.onclick = () => openImageViewer(urls, Number(img.dataset.i) || 0);
  });
  view.onscroll = onComicScroll;
  view.scrollTop = 0;
}

let comicPosTimer = null;
function onComicScroll() {
  clearTimeout(comicPosTimer);
  comicPosTimer = setTimeout(saveComicPos, 700);
}

function saveComicPos() {
  if (!RDR.key || RDR.kind !== 'comic') return;
  const max = Math.max(1, view.scrollHeight - view.clientHeight);
  readPositions[RDR.key] = { at: Date.now(), ratio: Math.max(0, Math.min(1, view.scrollTop / max)) };
  saveJSON(LS.readpos, readPositions);
}


// ── C：整章提知识点（只喂当前这一章，整本塞不进去）────────────
// 输出：一句话概括 + 要点 + 生词/搭配（可一键进「我的生词」）+ 3~5 道自测题

async function pdfPageTextOf(n) {
  try {
    const page = await RDR.pdf.getPage(n);
    const tc = await page.getTextContent();
    const t = tc.items.map((it) => it.str).join(' ').replace(/[ 	]+/g, ' ').trim();
    return t;
  } catch { return ''; }
}

// 当前「这一章/这一页/这张图」的文本：文字书取章，PDF 取页（有书签就取整章），图片取 OCR 结果
async function chapterText() {
  const ch = RDR.book && RDR.book.chapters[RDR.ch];
  if (ch) return { title: ch.title || ('第 ' + (RDR.ch + 1) + ' 节'), text: (ch.text || '').slice(0, 9000) };

  if (RDR.pdf) {
    // 有文字重建/OCR 结果就用它：缺字体或扫描件时 getTextContent 只剩零星数字，
    // 拿那个去出题等于基于半张纸瞎猜
    if (RDR.textLines && RDR.textLines.length) {
      return { title: '文字视图', text: RDR.textLines.join(String.fromCharCode(10)).slice(0, 9000) };
    }
    // 有书签：按书签区间取多页，凑到 9000 字为止
    let title = '第 ' + RDR.page + ' 页';
    let from = RDR.page;
    let to = RDR.page;
    const items = RDR.outline && RDR.outline.length ? RDR.outline : null;
    if (items) {
      let start = null;
      let next = null;
      for (const it of items) {
        if (!it.page) continue;
        if (it.page <= RDR.page) start = it;
        else if (next === null) next = it;
      }
      if (start && start.page) { from = start.page; title = start.title; }
      if (next && next.page) to = next.page - 1;
    }
    if (to < from) to = from;
    let text = '';
    for (let n = from; n <= to && text.length < 9000; n++) {
      const t = await pdfPageTextOf(n);
      if (t) text += (text ? String.fromCharCode(10, 10) : '') + t;
    }
    if (!text.trim() && RDR.textLines && RDR.textLines.length) {
      text = RDR.textLines.join(String.fromCharCode(10));
      title = '文字视图';
    }
    if (!text.trim()) return null;
    return { title: title, text: text.slice(0, 9000) };
  }

  if (RDR.textLines && RDR.textLines.length) {
    return { title: '图片文字', text: RDR.textLines.join(String.fromCharCode(10)).slice(0, 9000) };
  }
  return null;
}

async function askPoints(text) {
  const sys = '你在帮学习者把材料变成可复习的知识点。只输出 JSON，不要解释。'
    + '先判断材料类型：语言类（记叙/散文/新闻/对话）重点提生词和固定搭配；'
    + '技术类（规则/公式/步骤/流程）重点提要点、规则和公式。';
  const user = '材料：\n' + text + '\n\n'
    + '返回 JSON：{"kind":"language 或 tech","summary":"一句话概括这段材料",'
    + '"points":["要点，最多 8 条"],'
    + '"words":[{"w":"原词或搭配","cn":"中文释义","note":"用法/搭配要点"}],'
    + '"quiz":[{"q":"题干","options":["选项1","选项2","选项3","选项4"],"a":0,"why":"为什么是这个答案"}]}'
    + '。quiz 出 3 到 5 题，a 是正确选项的下标（从 0 开始）。语言类的 words 至少 6 条，技术类可以少。';
  let content = await coreAsk('points', {
    system: sys, input: user, json: true, temperature: 0.4,
    context: {
      scope: 'reader',
      sourceTitle: RDR.name || '',
      bookTitle: (RDR.book && RDR.book.name) || '',
      chapter: RDR.book ? (RDR.ch || 0) : (RDR.page || 0),
    },
  });
  if (!content) {
    const res = await fetch(settings.apiBase + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
      body: JSON.stringify({
        model: settings.model,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        response_format: { type: 'json_object' },
        temperature: 0.4,
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    content = j.choices[0].message.content;
  }
  return JSON.parse(content);
}

// ===== 200037 · AI 生成候选卡流水线 =====
// 章文本切片 → 候选提取 → 模板渲染 → 机检 8 条 → 去重 → 入库（自动进复习队列）。
// 不新增 ai.ask skill：复用 points + 自写 system（原生 ZenusAiAsk 对未知 skill 直接抛错）。
const AUTOGEN = { perChapter: 3, perDay: 30, sliceChars: 3000, maxSlices: 2 };

function genFlags() { return loadJSON(LS.gen, {}); }
function genSaveFlags(f) { saveJSON(LS.gen, f); }
function genKey(materialId, chapter) { return String(materialId) + '#' + Number(chapter); }
function genDayKey() {
  const d = new Date();
  return 'day:' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}
function genContext() {
  const b = RDR.book || {};
  return {
    materialId: String(b.id || RDR.key || ''),
    chapter: Number(RDR.ch) || 0,
    title: String(b.name || RDR.name || ''),
  };
}
function genSlices(text) {
  const raw = String(text || '');
  const paras = raw.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  const parts = paras.length ? paras : [raw.trim()].filter(Boolean);
  const out = [];
  let cur = '';
  for (const p of parts) {
    if (cur && cur.length + p.length + 1 > AUTOGEN.sliceChars) {
      out.push(cur); cur = '';
      if (out.length >= AUTOGEN.maxSlices) return out;
    }
    cur += (cur ? '\n' : '') + p;
  }
  if (cur && out.length < AUTOGEN.maxSlices) out.push(cur);
  return out;
}

async function extractGenCandidates(slice, ch) {
  const sys = '你在把学习者自己的材料变成可复习的卡片。只输出 JSON，不要解释。'
    + '每条候选必须是原文里连续的一段（span 一字不改）；答案只能来自原文明示，不许自己补。'
    + '宁少不滥，最多 3 条。';
  const user = '章节：' + String((ch && ch.title) || '') + '\n原文片段：\n' + slice + '\n\n'
    + '返回 JSON：{"candidates":[{"subject":"主体","predicate":"关系/动作","object":"答案",'
    + '"qualifier":"限定条件，可空","span":"原文里连续的一段话","type":"vocab 或 clause 或 fact"}]}';
  let content = null;
  try {
    content = await coreAsk('points', {
      system: sys, input: user, json: true, temperature: 0.3,
      context: {
        scope: 'reader-gen', sourceTitle: RDR.name || '',
        bookTitle: (RDR.book && RDR.book.name) || '', chapter: RDR.book ? (RDR.ch || 0) : 0,
      },
    });
  } catch (e) { content = null; }
  if (!content) {
    const res = await fetch(settings.apiBase + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
      body: JSON.stringify({
        model: settings.model,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        response_format: { type: 'json_object' }, temperature: 0.3,
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    content = j.choices[0].message.content;
  }
  const data = JSON.parse(content);
  return Array.isArray(data.candidates) ? data.candidates.slice(0, AUTOGEN.perChapter) : [];
}

function renderGenCard(c, ch, ctx) {
  const span = String(c && c.span || '').trim();
  const type = ['vocab', 'clause', 'fact'].includes(c && c.type) ? c.type : 'fact';
  const s = String(c && c.subject || '').trim();
  const p = String(c && c.predicate || '').trim();
  const o = String(c && c.object || '').trim();
  let front = '';
  let back = o;
  if (type === 'vocab') front = s;
  else if (type === 'clause') { front = s + ' 对 ' + o + ' 做了什么？'; back = p; }
  else front = s + p + '的结论是什么？';
  return {
    front, back, example: span, exampleCN: '', auto: true, tags: ['自动生成'],
    source: {
      kind: 'material', materialId: ctx.materialId, chapter: ctx.chapter, title: ctx.title,
      refId: String(ctx.materialId) + '#' + Number(ctx.chapter),
    },
    bookId: ctx.materialId, bookTitle: ctx.title, chapter: ctx.chapter,
  };
}

const GEN_STOP = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'on', 'and', '是', '的', '了', '在', '和', '与', '有']);
function genAnswerLeaks(front, back) {
  const f = String(front || '').toLowerCase();
  const en = String(back || '').toLowerCase().match(/[a-z]{2,}/g) || [];
  if (en.some((t) => !GEN_STOP.has(t) && f.includes(t))) return true;
  // 中文没有分词：答案里任何两字片段出现在正面就算泄漏（「苹果」出现在「苹果是一种水果」里）
  const b = String(back || '');
  const frontText = String(front || '');
  for (let i = 0; i + 2 <= b.length; i++) {
    const g = b.slice(i, i + 2);
    if (/^[\u4e00-\u9fa5]{2}$/.test(g) && !GEN_STOP.has(g) && frontText.includes(g)) return true;
  }
  return false;
}

/** 机检 8 条；返回第一条命中的 {ok:false, code, reason}。 */
function checkGeneratedCard(card, raw, materialId, chapter) {
  const front = String(card && card.front || '').trim();
  const back = String(card && card.back || '').trim();
  const span = String(card && card.example || '').trim();
  const bad = (code, reason) => ({ ok: false, code, reason });
  // 1 答案泄漏
  if (genAnswerLeaks(front, back)) return bad(1, '答案泄漏到正面');
  // 2 代词开头
  const mEn = /^[A-Za-z]+/.exec(front);
  const first = mEn ? mEn[0].toLowerCase() : front.slice(0, 1);
  if (['它', '这', '那', '该', '此', '其', 'it', 'this', 'that', 'they', 'he', 'she', 'these', 'those'].includes(first)) {
    return bad(2, '代词开头');
  }
  // 3 是非题
  if (/是否|是不是|对不对/.test(front) || ['是', '否', '对', '错'].includes(back)) return bad(3, '是非题');
  // 4 挖空可猜
  const low = back.toLowerCase();
  if (['the', 'a', 'an', 'of', 'to', 'in', 'on', 'and', '是', '的', '了'].includes(low)
    || /^[a-z]{1,2}$/.test(low)) return bad(4, '挖空可猜');
  // 5 过长
  const enWords = back.split(/\s+/).filter(Boolean).length;
  const zhChars = (back.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (enWords > 60 || zhChars > 60) return bad(5, '答案过长');
  // 6 重复（cardIndex 或内容包）
  const key = cardKey(card);
  if (cardIndex[key] || (state.pack && state.pack.courses || []).some(
    (c) => (c.cards || []).some((x) => cardKey(x) === key))) return bad(6, '重复候选');
  // 7 一卡多事
  const clauses = back.split(/[，。；、,;]/).map((x) => x.trim()).filter(Boolean);
  const joins = (back.match(/\band\b|\bor\b/gi) || []).length;
  if (clauses.length > 2 || joins >= 2) return bad(7, '一卡多事');
  // 8 来源缺失
  if (!span || String(raw || '').indexOf(span) < 0 || materialId == null || chapter == null) {
    return bad(8, '来源缺失');
  }
  return { ok: true, code: 0, reason: '' };
}

async function putGenDraft(rec) {
  const draft = {
    ...rec,
    id: 'gd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    createdAt: rec.createdAt || Date.now(),
    status: rec.status || 'rejected',
  };
  try { await idbPut('drafts', draft); } catch (e) { /* 写不进 drafts 不打断阅读 */ }
  return draft;
}

/** 候选 → 机检 → 去重 → upsertCard；不过的落 drafts status:'rejected'。 */
async function acceptGeneratedCandidates(candidates, ch, ctx) {
  const added = [];
  const rejected = [];
  // 上限由 generateCardsForChapter 在调用前切好；这里不截断，便于机检逐条测试。
  for (const cand of (candidates || [])) {
    const card = renderGenCard(cand, ch, ctx);
    const v = checkGeneratedCard(card, ch && ch.text, ctx.materialId, ctx.chapter);
    if (!v.ok) {
      await putGenDraft({ reason: v.reason, code: v.code, card, materialId: ctx.materialId,
        chapter: ctx.chapter, span: card.example, status: 'rejected' });
      rejected.push({ card, code: v.code, reason: v.reason });
      continue;
    }
    const res = upsertCard(card);
    if (!res.added) {
      const reason = '重复候选（' + res.reason + '）';
      await putGenDraft({ reason, code: 6, card, materialId: ctx.materialId,
        chapter: ctx.chapter, span: card.example, status: 'rejected' });
      rejected.push({ card, code: 6, reason });
      continue;
    }
    if (res.card) res.card.auto = true;
    if (res.card && state.learner && state.learner.ready) persistCardOverride(res.card).catch(() => {});
    if (res.card) coreCall('cards.upsert', { cards: [toCoreCard(res.card)] });
    added.push(res.card);
  }
  return { added, rejected };
}

/** 两档触发共用的入口。ctxOverride 供断网补跑用。 */
async function generateCardsForChapter(ch, force, ctxOverride) {
  const ctx = ctxOverride || genContext();
  if (!ctx.materialId || !ch || !ch.text) return { skipped: 'no-source' };
  const key = genKey(ctx.materialId, ctx.chapter);
  const flags = genFlags();
  const day = genDayKey();
  if (!force && flags[key]) return { skipped: 'chapter-done' };
  if ((flags[day] || 0) >= AUTOGEN.perDay) return { skipped: 'daily-limit' };

  let candidates = [];
  try {
    for (const slice of genSlices(ch.text)) {
      const got = await extractGenCandidates(slice, ch);
      candidates = candidates.concat(got || []);
      if (candidates.length >= AUTOGEN.perChapter) break;
    }
  } catch (e) {
    await putGenDraft({ reason: '网络失败：' + (e && e.message || e), code: 0, card: null,
      materialId: ctx.materialId, chapter: ctx.chapter, span: '', status: 'pending',
      title: ctx.title });
    return { skipped: 'offline', pending: true };
  }
  const result = await acceptGeneratedCandidates(candidates.slice(0, AUTOGEN.perChapter), ch, ctx);
  flags[key] = Date.now();
  flags[day] = (flags[day] || 0) + result.added.length;
  genSaveFlags(flags);
  return result;
}

/** 联网后补跑：pending 的章重新取文、清掉该章标记再跑一轮。 */
async function flushGenPending() {
  let pending = [];
  try { pending = (await idbAll('drafts')).filter((d) => d.status === 'pending' && d.materialId != null); }
  catch (e) { return; }
  for (const d of pending) {
    try {
      const rec = await matGet(d.materialId);
      const ch = rec && rec.chapters && rec.chapters[d.chapter];
      if (!ch || !ch.text) continue;
      const flags = genFlags();
      delete flags[genKey(d.materialId, d.chapter)];
      genSaveFlags(flags);
      const res = await generateCardsForChapter({ title: ch.title, text: ch.text }, true,
        { materialId: d.materialId, chapter: d.chapter, title: rec.name || d.title || '' });
      d.status = res.skipped === 'offline' ? 'pending' : 'retried';
      await idbPut('drafts', d);
    } catch (e) { /* 还离线，留 pending 等下次 */ }
  }
}

/** 翻章后台生成：不 await、不挡阅读、不弹进度条；自动关了就不跑。 */
function maybeAutoGenerate() {
  if (settings.autoGen === false) return;
  flushGenPending().catch(() => {});
  setTimeout(async () => {
    try {
      const ch = await chapterText();
      if (ch) await generateCardsForChapter(ch);
    } catch (e) { /* 自动生成失败不打扰阅读 */ }
  }, 1200);
}

function kpKey() {
  const where = RDR.book ? 'c' + RDR.ch : 'p' + RDR.page;
  return (RDR.key || '') + '#' + where;
}

let kpStore = loadJSON(LS.kpoints, {});
let cardIndex = loadJSON(LS.cardIndex, {});   // 归一化词 → 卡片 id

function cachedPoints() {
  const k = kpKey();
  return (RDR.kpCache && RDR.kpCache[k]) || kpStore[k] || null;
}

function rememberPoints(data) {
  const k = kpKey();
  RDR.kpCache = RDR.kpCache || {};
  RDR.kpCache[k] = data;
  kpStore[k] = data;
  const keys = Object.keys(kpStore);
  if (keys.length > 120) {                      // 只留最近 120 条
    keys.slice(0, keys.length - 120).forEach((x) => delete kpStore[x]);
  }
  saveJSON(LS.kpoints, kpStore);
}

// 生词雷达：把本章正文交给原生，按「已掌握」过滤后挑 5-8 个词进待确认箱
// 中文材料比例：>0.3 就按中文模式挑（成语/搭配/术语），否则按外语
function mostlyChinese(text) {
  const s = String(text || '');
  const cjk = (s.match(/[一-鿿]/g) || []).length;
  const all = (s.match(/[A-Za-z一-鿿]/g) || []).length || 1;
  return cjk / all > 0.3;
}

async function radarWords() {
  if (!nativePort()) return toast('生词雷达只在 App 里可用');
  const ch = await chapterText();
  if (!ch) return toast('这一页没有可读的文字');
  const text = String(ch.text || '').slice(0, 6000);
  if (text.length < 80) return toast('文字太少，先多读几段');
  toast('正在挑生词…');
  const bookTitle = (RDR.book && RDR.book.name) || RDR.name || '';
  const chapter = RDR.book ? (RDR.ch || 0) : (RDR.page || 0);
  const chosen = settings.radarLang || 'auto';
  const lang = chosen === 'auto' ? (mostlyChinese(text) ? 'zh' : 'en') : chosen;
  const langLabel = { en: '英文', ja: '日文', zh: '中文' }[lang] || '';
  // 非自动：直接走本地（当前 APK 的 word-radar 还不认 lang，下一版会接上）
  if (chosen !== 'auto') {
    const n = await radarWordsLocal(text, bookTitle, chapter, lang);
    if (n === null) return toast('生词雷达失败：先在设置里填 AI Key');
    if (!n) return toast('没有新词（正文 ' + text.length + ' 字，已掌握 ' + Object.keys(known).length + ' 个）');
    return toast('已放入待确认 ' + n + ' 个（' + langLabel + '）');
  }
  let r = null;
  try {
    r = await nativeCall('word-radar', { text, bookTitle, chapter, limit: 8, lang }, 200000);
  } catch (e) {
    // 原生失败（旧包/没 key/模型异常）→ 用本机 key 兜底，至少别让按钮变成死路
    const n = await radarWordsLocal(text, bookTitle, chapter, lang);
    if (n === null) return toast('生词雷达失败：' + ((e && e.message) || '未知错误'));
    if (!n) return toast('没有新词（正文 ' + text.length + ' 字，已掌握 ' + Object.keys(known).length + ' 个）');
    return toast('已放入待确认 ' + n + ' 个（本地）');
  }
  await pullCoreInbox();
  if (!r || !r.added) {
    // 中文材料原生可能判「没有外语词」；用中文模式本地再试一次
    if (lang === 'zh') {
      const n = await radarWordsLocal(text, bookTitle, chapter, 'zh');
      if (n > 0) {
        await pullCoreInbox();
        return toast('已放入待确认 ' + n + ' 个（中文模式）');
      }
    }
    return toast('没有新词（正文 ' + text.length + ' 字，已掌握 ' + Object.keys(known).length + ' 个）');
  }
  toast('已放入待确认 ' + r.added + ' 个');
}

// 本地兜底：不给原生也能跑（浏览器/旧包/原生报错时）。用本机 key + 本地 known
async function radarWordsLocal(text, bookTitle, chapter, lang) {
  if (!settings.key) return null;
  const knownList = Array.from(new Set([
    ...Object.keys(known),
    // 已有卡片（我的生词）和还在待确认的，也别再挑一遍（以前只避开「已掌握」）
    ...((typeof userCards !== 'undefined' && userCards ? userCards : []).map((c) => normWord(c.front))),
    ...((state.inbox || []).map((c) => normWord(c.front))),
  ].filter(Boolean))).slice(-300);
  const schema = '{"words":[{"w":"词或搭配","cn":"中文释义","note":"读音/用法/搭配要点","example":"原句"}]}';
  const sysByLang = {
    zh: '你在给中文母语的学习者挑中文词。只输出 JSON，格式必须是：' + schema + '。'
      + '只挑成语、固定搭配、专业术语、易错词；排除已掌握列表；没有值得学的就返回 {"words":[]}，不要硬凑。每条给本章原句。',
    ja: '你在给中文母语的学习者挑日语词。只输出 JSON，格式必须是：' + schema + '。'
      + '只挑日语生词、固定搭配、汉字词；note 给假名读音；排除已掌握列表；没有值得学的就返回 {"words":[]}，不要硬凑。每条给本章原句。',
    en: '你在给中文母语的学习者挑英文词/术语。只输出 JSON，格式必须是：' + schema + '。'
      + '从正文里只提取英文单词、短语、专业术语（即使正文主要是中文）；example 给出现它的原句（可以是中文句子）；'
      + '排除已掌握列表；没有值得学的就返回 {"words":[]}，不要硬凑。',
  };
  const sys = sysByLang[lang] || sysByLang.en;
  const user = '已掌握（不要出这些）：' + knownList.join(', ')
    + '\n\n本章正文：\n' + String(text).slice(0, 6000);
  let content = '';
  try {
    const res = await fetch(settings.apiBase + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
      body: JSON.stringify({
        model: settings.model,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
        response_format: { type: 'json_object' },
        temperature: 0.3,
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    content = j.choices[0].message.content;
  } catch { return null; }
  let arr = [];
  try { arr = (JSON.parse(content).words) || []; } catch { return null; }
  const knownSet = new Set(knownList);
  const seen = new Set(state.inbox.map((x) => x.front));
  let added = 0;
  for (const w of arr) {
    // 容忍模型用 word/meaning 这种别名（原生侧也加同样的兼容）
    const front = String(w.w || w.word || '').trim();
    if (!front || knownSet.has(front.toLowerCase()) || seen.has(front)) continue;
    state.inbox.push({
      id: 'i-' + Date.now() + '-' + added,
      kind: 'word',
      front,
      back: w.cn || w.meaning || w.definition || '',
      hint: w.note || w.usage || '',
      example: w.example || w.sentence || '',
      topic: '生词雷达',
      sourceKind: 'reader',
      sourceTitle: bookTitle || '',
      bookTitle: bookTitle || '',
      chapter: chapter || 0,
      createdAt: Date.now(),
    });
    seen.add(front);
    added++;
    if (added >= 8) break;
  }
  saveInbox();
  if (state.tab === 'review') renderReview();
  return added;
}

// 原生侧 AI 是否已配置（网页没填 key 时，原生可能有）
let nativeAiConfigured = false;

// 把 PWA 的 key/model/base 推给原生，S2 的 ai.ask 才有 key 可用。
// 2026-11-27：空 key 也要推（clearApiKey）——以前 !settings.key 直接 return，
// 结果网页清空后原生还在拿旧 key 干活，两边长期漂移。
async function pushAiConfig() {
  if (!nativePort()) return;
  const payload = { model: settings.model, baseUrl: settings.apiBase };
  if (settings.key) payload.apiKey = settings.key;
  else payload.clearApiKey = true;
  const r = await coreCall('ai.config.set', payload, 15000);
  nativeAiConfigured = !!(r && typeof r.configured === 'boolean' ? r.configured : settings.key);
}

// 设置页的诊断：一眼看出「是不是在 App 里」「原生 AI 有没有 key」
async function refreshNativeStatus() {
  const el = document.getElementById('nativeStatus');
  if (!el) return;
  if (!nativePort()) {
    el.textContent = '原生桥：浏览器模式（学习内核/生词雷达不可用）';
    return;
  }
  const cfg = await coreCall('ai.config.get', {}, 5000);
  if (!cfg) {
    el.textContent = '原生桥：已连接，但 App 版本过旧（缺 ai.config，装最新包）';
    return;
  }
  nativeAiConfigured = !!cfg.configured;
  el.textContent = '原生桥：已连接 · 原生 AI ' + (cfg.configured ? '已配置' : '未配置（在上面填 Key 并保存）');
}

// ── 诊断面板 ─────────────────────────────────────────────
// 手机上的故障只有用户能看见，而「页面卡住 / 点了没反应」有五六种完全不同的原因。
// 与其来回问「是白屏还是闪退」，不如一键把环境事实收集齐：桥在不在、IndexedDB 通不通、
// 存储满没满、SW 有没有在捣乱、最近抛了什么错。
function idbProbeDb(name, version, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (txt) => { if (!done) { done = true; clearTimeout(t); resolve(txt); } };
    const t = setTimeout(() => finish('超时（' + timeoutMs + 'ms 没回调）'), timeoutMs);
    try {
      // 不带版本号：open(name) 只读当前版本，绝不触发升级。
      // 以前改成 3 去探「已在 3 的库」，但拿 3 开 v2 老库会走 onupgradeneeded（空实现）
      // → 版本升到 3 却没建 cloudq，之后队列永久坏（2026-12-01 审）。
      const r = version ? indexedDB.open(name, version) : indexedDB.open(name);
      r.onsuccess = () => {
        const v = r.result.version;
        try { r.result.close(); } catch (e) { /* 忽略 */ }
        finish('ok（v' + v + '）');
      };
      r.onerror = () => finish('失败（' + (r.error && r.error.message) + '）');
      r.onblocked = () => finish('blocked（别处还占着这个库）');
      r.onupgradeneeded = () => { /* 版本不对时只让它建，不写数据 */ };
    } catch (e) { finish('异常（' + e.message + '）'); }
  });
}

async function collectDiag() {
  const L = [];
  L.push('构建：' + BUILD);
  L.push('时间：' + new Date().toLocaleString());
  L.push('页面：' + location.href);
  L.push('UA：' + navigator.userAgent);
  L.push('在线：' + (navigator.onLine ? '是' : '否') + ' · 语言 ' + (navigator.language || '-'));
  L.push('原生桥：' + (nativePort() ? '有（App 内）' : '无（普通浏览器）'));
  try {
    let used = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      used += k.length + String(localStorage.getItem(k) || '').length;
    }
    L.push('localStorage：' + localStorage.length + ' 项 / ' + (used / 1024).toFixed(0) + ' KB');
  } catch (e) { L.push('localStorage：读不了（' + e.message + '）'); }
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      L.push('存储：已用 ' + ((est.usage || 0) / 1048576).toFixed(1) + ' MB / 配额 '
        + ((est.quota || 0) / 1048576).toFixed(0) + ' MB');
    }
  } catch (e) { L.push('存储：查不到（' + e.message + '）'); }
  // 版本号必须跟 idbOpen() 一致：拿 1 去 open 一个已经在 3 的库会 VersionError，
  // 诊断面板会一直报「材料库打不开」——那是假警报（2026-11-30 顺手修，之前一直是 1 vs 2）。
  L.push('IndexedDB 材料库：' + await idbProbeDb(matDbName(), null, 8000));
  L.push('IndexedDB 书源库：' + await idbProbeDb(SRC_DB, null, 8000));
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    L.push('Service Worker：' + (reg ? (reg.active ? '已激活' : '未激活') : '无'));
  } catch (e) { L.push('Service Worker：查不到（' + e.message + '）'); }
  if (nativePort()) {
    try {
      const env = await nativeCall('diag.env', {}, 6000);
      if (env) {
        L.push('App：' + (env.appVersion || '?') + ' (' + (env.appVersionCode || '?') + ') · Android ' + (env.sdk || '?'));
        L.push('WebView 内核：' + (env.webViewPkg || '?') + ' ' + (env.webViewVersion || '?'));
      }
    } catch (e) { L.push('App 环境：取不到（' + e.message + '）'); }
    // 'inbox' 旧桥命令 200035 已删；探测改成 stats.get，别让诊断误报「桥 inbox：失败」
    for (const cmd of ['clipboard', 'stats.get']) {
      const t0 = Date.now();
      try {
        await nativeCall(cmd, {}, 6000);
        L.push('桥 ' + cmd + '：ok ' + (Date.now() - t0) + 'ms');
      } catch (e) {
        L.push('桥 ' + cmd + '：失败 ' + e.message + '（' + (Date.now() - t0) + 'ms）');
      }
    }
  }
  if (LOGIN && LOGIN.last) {
    const g = LOGIN.last;
    L.push('上次登录动作：' + (g.name || '-') + ' · 地址=' + (g.open || '空') + ' · 报错=' + (g.error || '无'));
  }
  L.push('内容包：' + (state.pack?.version || '-') + ' · ' + ((state.pack?.courses || []).length) + ' 门课');
  L.push('当前：tab=' + state.tab + ' course=' + (state.courseId || '-')
    + ' 待确认 ' + ((state.inbox || []).length) + ' 张');
  const errs = (window.__zenusLastErrors && window.__zenusLastErrors()) || [];
  L.push('--- 最近错误 ' + errs.length + ' 条 ---');
  errs.slice(-5).forEach((e) => L.push(new Date(e.t).toLocaleString() + '  ' + e.line));
  return L.join('\n');
}

async function showDiag() {
  const o = document.createElement('div');
  o.id = 'diagSheet';
  o.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(6,8,12,.94);color:#e8eaf0;'
    + 'font:12px/1.55 ui-monospace,Consolas,monospace;padding:12px;overflow:auto;'
    + 'white-space:pre-wrap;word-break:break-all';
  o.textContent = '正在收集…';
  o.onclick = (e) => { if (e.target === o) o.remove(); };
  document.body.appendChild(o);
  try {
    const txt = await collectDiag();
    o.textContent = txt + '\n\n（点空白处关闭；截图发我）';
  } catch (e) {
    o.textContent = '诊断本身出错：' + (e && e.message) + '\n点空白处关闭';
  }
}

async function showPoints() {
  const ch = await chapterText();
  if (!ch) return toast('这一页没有可读的文字（扫描件先点「识别文字」）');
  if (!settings.key) { toast('先在「设置」里填 AI Key'); state.tab = 'settings'; return render(); }
  const hit = cachedPoints();
  if (hit) return renderPoints(hit, ch);
  renderPoints({ loading: true }, ch);
  try {
    const data = await askPoints(ch.text);
    rememberPoints(data);
    renderPoints(data, ch);
  } catch (err) {
    renderPoints({ error: err.message }, ch);
  }
}

function closePoints() {
  const o = document.getElementById('kpOverlay');
  if (o) o.remove();
}

// 知识点以「浮层抽屉」打开：阅读页不动，关掉就能接着读（原来整页被替换，位置就丢了）
function renderPoints(kp, ch) {
  let body = '';
  if (kp.loading) {
    body = '<div class="empty"><span class="spin"></span> 正在读这一章…</div>';
  } else if (kp.error) {
    body = '<div class="empty">没取到：' + esc(kp.error)
      + '<div class="row" style="margin-top:12px"><button class="btn ghost" id="kpRetry">重试</button></div></div>';
  } else {
    const kindLabel = kp.kind === 'tech' ? '技术类' : kp.kind === 'language' ? '语言类' : '';
    const points = (kp.points || []).map((p) => '<li>' + esc(p) + '</li>').join('');
    const words = (kp.words || []).map((w, i) =>
      '<div class="it"><div><b>' + esc(w.w) + '</b> <span class="sub">' + esc(w.cn || '') + '</span>'
      + (w.note ? '<div class="sub">' + esc(w.note) + '</div>' : '') + '</div>'
      + '<button class="btn ghost" style="width:auto;padding:6px 10px;font-size:12px" data-w="' + i + '">＋卡</button></div>').join('');
    const quiz = (kp.quiz || []).map((q, qi) =>
      '<div class="kpq" data-q="' + qi + '"><div style="margin:10px 0 6px">' + (qi + 1) + '. ' + esc(q.q) + '</div>'
      + '<div class="opts">' + (q.options || []).map((o, oi) =>
        '<button data-o="' + oi + '">' + esc(o) + '</button>').join('') + '</div>'
      + '<div class="sub kpwhy" style="display:none;margin-top:6px"></div></div>').join('');
    body = (kindLabel ? '<div class="tag">' + kindLabel + '</div>' : '')
      + (kp.summary ? '<div class="card" style="min-height:0;padding:14px;margin:8px 0 12px"><div style="text-align:left">' + esc(kp.summary) + '</div></div>' : '')
      + (points ? '<h2>要点</h2><ul class="kplist">' + points + '</ul>' : '')
      + (words ? '<h2>生词 / 搭配</h2><div class="list">' + words + '</div>' : '')
      + (quiz ? '<h2>自测</h2>' + quiz : '')
      + '<div class="row" style="margin-top:10px"><button class="btn ghost" id="kpGen">生成 3 张卡</button></div>'
      + '<div class="hint" style="margin-top:14px">内容按「文件 + 这一章/这一页」缓存，再点开不再花钱。</div>';
  }

  let o = document.getElementById('kpOverlay');
  if (!o) {
    o = document.createElement('div');
    o.id = 'kpOverlay';
    o.className = 'kpsheet';
    document.body.appendChild(o);
  }
  o.innerHTML = '<div class="kpPanel"><div class="kpHead"><span>' + esc(ch.title || '知识点')
    + '</span><button id="kpClose">关闭</button></div><div class="kpBody">' + body + '</div></div>';

  document.getElementById('kpClose').onclick = closePoints;
  o.onclick = (e) => { if (e.target === o) closePoints(); };
  const retry = document.getElementById('kpRetry');
  if (retry) retry.onclick = () => {
    const k = kpKey();
    delete kpStore[k];
    if (RDR.kpCache) delete RDR.kpCache[k];
    saveJSON(LS.kpoints, kpStore);
    closePoints();
    showPoints();
  };
  o.querySelectorAll('[data-w]').forEach((b) => {
    b.onclick = () => {
      const w = kp.words[Number(b.dataset.w)];
      if (addCardFromSelection(w.w)) { b.textContent = '已加入'; b.disabled = true; }
    };
  });
  const genBtn = document.getElementById('kpGen');
  if (genBtn) genBtn.onclick = async () => {
    genBtn.disabled = true; genBtn.textContent = '生成中…';
    try {
      const res = await generateCardsForChapter(ch, true);
      toast(res.skipped ? ('没生成：' + res.skipped)
        : ('生成 ' + res.added.length + ' 张，拒 ' + res.rejected.length + ' 张'));
    } catch (e) { toast('生成失败：' + (e && e.message || e)); }
    genBtn.disabled = false; genBtn.textContent = '生成 3 张卡';
  };
  o.querySelectorAll('.kpq').forEach((box) => {
    const q = kp.quiz[Number(box.dataset.q)];
    box.querySelectorAll('button[data-o]').forEach((btn) => {
      btn.onclick = () => {
        const oi = Number(btn.dataset.o);
        box.querySelectorAll('button[data-o]').forEach((x) => { x.classList.remove('right', 'wrong', 'sel'); });
        btn.classList.add(oi === q.a ? 'right' : 'wrong');
        if (oi !== q.a) box.querySelector('button[data-o="' + q.a + '"]').classList.add('right');
        const why = box.querySelector('.kpwhy');
        why.style.display = 'block';
        why.textContent = (oi === q.a ? '对。' : '答案是「' + (q.options || [])[q.a] + '」。') + (q.why || '');
      };
    });
  });
  const kb = o.querySelector('.kpBody');
  if (kb) kb.scrollTop = 0;
}

// ── B：真分页（CSS 多栏 = 一屏一页）+ 字号/行距 ─────────────
// 思路跟 Koodo 一样：把整章内容排成"栏宽 = 屏宽"的多栏，横向平移一栏就是一页。
// 不用自己量段落高度，浏览器排版，翻页只是 transform。

function layoutPages(keepRatio) {
  const vp = document.getElementById('pageViewport');
  const box = document.getElementById('bookText');
  if (!vp || !box) return;
  const w = Math.max(240, view.clientWidth - 28);
  // 高度取「整行」的整数倍，否则每页最后一行会被切掉半个字
  const lh = Math.max(16, (settings.readFont || 16) * (settings.readLine || 1.8));
  const h = Math.max(240, Math.floor((view.clientHeight - 34) / lh) * lh);
  const gap = 28;
  const spread = !!RDR.spread;
  const colW = spread ? Math.max(160, (w - gap) / 2) : w;
  vp.style.width = w + 'px';
  vp.style.height = h + 'px';
  box.style.height = h + 'px';
  box.style.columnWidth = colW + 'px';
  box.style.columnGap = gap + 'px';
  box.style.fontSize = settings.readFont + 'px';
  box.style.lineHeight = String(settings.readLine);
  RDR.pageW = w;
  RDR.pageGap = gap;
  RDR.colW = colW;
  const cols = Math.max(1, Math.round((box.scrollWidth + gap) / (colW + gap)));
  RDR.cols = cols;
  RDR.pages = spread ? Math.max(1, Math.ceil(cols / 2)) : cols;
  if (keepRatio && RDR.pages > 1) {
    RDR.pageIdx = Math.min(RDR.pages - 1, Math.round(keepRatio * (RDR.pages - 1)));
  }
  RDR.pageIdx = Math.max(0, Math.min(RDR.pageIdx || 0, RDR.pages - 1));
  applyPageTransform();
}

function applyPageTransform() {
  const box = document.getElementById('bookText');
  if (!box) return;
  const offset = (RDR.pageIdx || 0) * ((RDR.pageW || 0) + (RDR.pageGap || 0));
  box.style.transform = 'translateX(' + (-offset) + 'px)';
  const lab = document.getElementById('pageLabel');
  if (lab) lab.textContent = (RDR.pageIdx + 1) + ' / ' + (RDR.pages || 1);
}

function flipPage(delta) {
  if (!RDR.paged) return false;
  const next = (RDR.pageIdx || 0) + delta;
  if (next < 0) { gotoChapter(RDR.ch - 1, 'last'); return true; }
  if (next >= (RDR.pages || 1)) { gotoChapter(RDR.ch + 1, 'first'); return true; }
  RDR.pageIdx = next;
  applyPageTransform();
  saveReadPos();
  return true;
}

function bumpFont(delta) {
  settings.readFont = Math.max(12, Math.min(34, (settings.readFont || 16) + delta));
  saveJSON(LS.settings, settings);
  if (RDR.paged) {
    const ratio = RDR.pages > 1 ? (RDR.pageIdx || 0) / (RDR.pages - 1) : 0;
    layoutPages(ratio);
    applyPageTransform();
  } else {
    renderTextBook();
  }
}

function bumpLine(delta) {
  settings.readLine = Math.max(1.4, Math.min(2.4, Math.round(((settings.readLine || 1.8) + delta) * 10) / 10));
  saveJSON(LS.settings, settings);
  if (RDR.paged) {
    const ratio = RDR.pages > 1 ? (RDR.pageIdx || 0) / (RDR.pages - 1) : 0;
    layoutPages(ratio);
    applyPageTransform();
  } else {
    renderTextBook();
  }
}

function togglePaged() {
  RDR.paged = !RDR.paged;
  RDR.pageIdx = 0;
  renderTextBook();
}

function renderTextBook() {
  const b = RDR.book;
  // 第一次渲染就把正文落库（同一份只存一次）
  if (b && (!RDR.persistedKey || RDR.persistedKey !== RDR.key)) {
    RDR.persistedKey = RDR.key || (b.name + '|' + (b.chapters ? b.chapters.length : 0));
    persistMaterial(RDR.kind);
  }
  if (!b || !b.chapters || !b.chapters.length) { resetBook(); return renderReader(); }
  RDR.ch = Math.max(0, Math.min(b.chapters.length - 1, RDR.ch));
  const ch = b.chapters[RDR.ch];
  const isHtml = !!ch.html;
  const html = isHtml ? ch.html : plainToHtml(ch.text);
  // 书里自己就带标题（<h1> 开头）时，别再叠一行同样的标题
  const ownHeading = /^\s*<h[1-4][\s>]/i.test(html);
  const box = '<div class="bookText' + (isHtml ? '' : ' plain') + '" id="bookText"'
    + ' style="font-size:' + settings.readFont + 'px;line-height:' + settings.readLine + '">' + html + '</div>';
  // 读到「已抓到的最后一章」时给条明路：书源的书是一次一批抓下来的，
  // 不提示的话用户会以为这本书到这就完了（实测：加入书架只抓前 5 章）。
  const atTail = RDR.ch >= b.chapters.length - 1;
  const tailHint = atTail && b.origin && b.origin.ng
    ? '<div class="hint" style="margin:14px 0 40px">已是已抓到的最后一章（' + b.chapters.length + ' 章）。'
      + '去「目录」点「继续抓 NG 3 章」往后取（NG 里没翻到的章会当场说没缓存）。</div>'
    : atTail && b.origin && b.origin.raw && b.origin.tocUrl
      ? '<div class="hint" style="margin:14px 0 40px">已是已抓到的最后一章（' + b.chapters.length + ' 章）。'
        + '去「目录」点「继续抓 ' + MORE_BATCH + ' 章」往后读。</div>'
      : '';
  view.innerHTML =
    '<div class="meta"><span>' + esc(b.name) + '</span><span id="pageLabel">'
    + (RDR.paged ? (RDR.pageIdx + 1) + ' / ' + (RDR.pages || 1) : (RDR.ch + 1) + ' / ' + b.chapters.length)
    + '</span></div>'
    + (ownHeading ? '' : '<h2 class="chTitle">' + esc(ch.title) + '</h2>')
    + (RDR.paged ? '<div id="pageViewport">' + box + '</div>' : box + tailHint)
    + '<div class="floating pager' + (RDR.toolsVisible ? ' show' : '') + '" id="bookTools">'
    + '<button id="prevCh">◀</button><button id="nextCh">▶</button>'
    + '<button id="tocBtn">目录</button>'
    + (b.origin && b.origin.raw ? '<button id="srcSwitch">换源</button>' : '')
    + '<div class="sep"></div>'
    + '<button id="fBig" title="字号">A+ ' + (settings.readFont || 16) + '</button><button id="fSmall" title="字号">A-</button>'
    + '<button id="lLoose" title="行距">行+</button><button id="lTight" title="行距">行-</button>'
    + '<button id="spreadBtn">' + (RDR.spread ? '单页' : '双页') + '</button>'
    + '<div class="sep"></div>'
    + '<button id="kpBtn" class="t-close">知识点</button>'
    + '<button id="radarBtn" class="t-close">生词</button>'
    + '<button id="vizBtn" class="t-close">看图出题</button>'
    + '<button id="togglePaged" class="t-close">' + (RDR.paged ? '滚动' : '分页') + '</button>'
    + '<button id="closeBook" class="t-close">关闭</button></div>';
  // 远程图挂了就把位置收起来，别留一个破图标
  view.querySelectorAll('#bookText img').forEach((img) => img.addEventListener('error', () => img.remove()));
  document.getElementById('prevCh').onclick = () => { if (!flipPage(-1)) gotoChapter(RDR.ch - 1); };
  document.getElementById('nextCh').onclick = () => { if (!flipPage(1)) gotoChapter(RDR.ch + 1); };
  document.getElementById('fSmall').onclick = () => bumpFont(-1);
  document.getElementById('fBig').onclick = () => bumpFont(1);
  document.getElementById('lTight').onclick = () => bumpLine(-0.1);
  document.getElementById('lLoose').onclick = () => bumpLine(0.1);
  document.getElementById('togglePaged').onclick = togglePaged;
  document.getElementById('tocBtn').onclick = () => { hideTools(); showBookToc(); };
  const swBtn = document.getElementById('srcSwitch');
  if (swBtn) swBtn.onclick = () => { hideTools(); changeSourceFlow(); };
  document.getElementById('spreadBtn').onclick = () => toggleSpread();
  const kpb = document.getElementById('kpBtn');
  if (kpb) kpb.onclick = () => { hideTools(); showPoints(); };
  const rdb = document.getElementById('radarBtn');
  if (rdb) rdb.onclick = () => { hideTools(); radarWords(); };
  document.getElementById('closeBook').onclick = () => leaveReader();
  if (RDR.paged) {
    layoutPages(RDR.pendingRatio != null ? RDR.pendingRatio : 0);
    RDR.pendingRatio = null;
  } else if (!RDR.restoring) view.scrollTop = 0;
  bindFlipGestures(view, {
    prev: () => { if (!flipPage(-1)) gotoChapter(RDR.ch - 1); },
    next: () => { if (!flipPage(1)) gotoChapter(RDR.ch + 1); },
    middle: toggleTools,
  });
  flipHintOnce();
}

function gotoChapter(n, at) {
  const b = RDR.book;
  if (!b) return;
  RDR.ch = Math.max(0, Math.min(b.chapters.length - 1, n));
  RDR.pageIdx = 0;
  // 打开的"恢复到第几页"比例不能再套到新章节上，否则跳章会跳到该章中间
  RDR.pendingRatio = null;
  renderTextBook();
  if (RDR.paged && at === 'last') {
    RDR.pageIdx = Math.max(0, (RDR.pages || 1) - 1);
    applyPageTransform();
  }
  RDR.restoring = true;
  setTimeout(() => { RDR.restoring = false; }, 400);
  saveReadPos();
  maybeAutoGenerate();   // 200037：进新章后台生成卡片，不挡阅读
}

function gotoPage(n) {
  if (!RDR.pdf) return;
  const p = Math.max(1, Math.min(RDR.total, n));
  if (p === RDR.page) return;
  RDR.page = p;
  drawPage();
  saveReadPos();
}

// ── 目录导航（PDF 自带书签）+ 单/双页 ─────────────────────
// 教材类 PDF 一般带书签（pdf.js 的 getOutline 直接能读），几百页的书没目录根本没法翻。

async function outlinePageNo(dest) {
  try {
    let d = dest;
    if (typeof d === 'string') d = await RDR.pdf.getDestination(d);   // 命名目的
    if (!Array.isArray(d) || !d.length) return null;
    const ref = d[0];
    if (typeof ref === 'number') return Math.max(1, Math.floor(ref) + 1);  // 有些文件直接给 0 基页号
    const idx = await RDR.pdf.getPageIndex(ref);
    return idx + 1;
  } catch { return null; }
}

async function buildOutline(items, depth, out) {
  for (const it of items) {
    const page = await outlinePageNo(it.dest);
    out.push({ title: (it.title || '').trim() || '(未命名)', page: page, depth: depth });
    if (it.items && it.items.length) await buildOutline(it.items, depth + 1, out);
  }
  return out;
}

async function pdfOutline() {
  if (RDR.outline) return RDR.outline;
  let raw = null;
  try { raw = await RDR.pdf.getOutline(); } catch { raw = null; }
  RDR.outline = raw && raw.length ? await buildOutline(raw, 0, []) : [];
  return RDR.outline;
}

async function showOutline() {
  if (!RDR.pdf) return;
  hideTools();
  view.innerHTML = '<div class="empty"><span class="spin"></span> 正在读书签…</div>';
  const items = await pdfOutline();
  const cur = RDR.page;
  let html = '<div class="meta"><span>目录</span><span>' + (items.length ? items.length + ' 条' : '没有书签') + '</span></div>'
    + '<div class="row" style="margin:6px 0 10px"><button class="btn ghost" id="ocBack">← 回阅读</button>'
    + '<button class="btn ghost" id="ocPage">跳到第…页</button>'
    + (items.length ? '' : '<button class="btn ghost" id="ocOcr">OCR 生成目录</button>')
    + '</div>';
  if (items.length) {
    // 高亮「当前页之前最后一条」= 正在读的章节
    let active = -1;
    items.forEach((it, i) => { if (it.page && it.page <= cur) active = i; });
    html += '<div class="list">' + items.map((it, i) =>
      '<button class="tocItem' + (i === active ? ' on' : '') + '" data-i="' + i + '" style="padding-left:' + (12 + it.depth * 14) + 'px">'
      + '<span>' + esc(it.title) + '</span><small>' + (it.page ? 'p.' + it.page : '无页码') + '</small></button>').join('') + '</div>';
  } else {
    html += '<div class="hint">这份 PDF 没有书签（常见于扫描件）。可以用「跳到第…页」，或者用「OCR 生成目录」：'
      + '把目录页 OCR 出来，自动整理成可点的目录草案。</div>';
  }
  view.innerHTML = html;
  document.getElementById('ocBack').onclick = () => renderReader();
  document.getElementById('ocPage').onclick = async () => {
    const s = await inlineAsk({
      title: '跳到第几页？（共 ' + RDR.total + ' 页）',
      value: String(RDR.page),
      inputmode: 'numeric',
      okText: '跳转',
      validate: (v) => {
        const t = String(v).trim();
        if (!/^\d+$/.test(t)) return '请输入 1 到 ' + RDR.total + ' 之间的页码';
        const p = Number(t);
        if (p < 1 || p > RDR.total) return '页码超出范围（1–' + RDR.total + '）';
        return null;
      },
    });
    if (s === null) return;
    goToPageEverywhere(Number(s));
  };
  const ocrBtn = document.getElementById('ocOcr');
  if (ocrBtn) ocrBtn.onclick = () => ocrOutlineDraft();
  view.querySelectorAll('.tocItem').forEach((b) => {
    b.onclick = () => {
      const it = items[Number(b.dataset.i)];
      if (it.page) goToPageEverywhere(it.page);
      else toast('这条书签没带页码（文件本身没写），用「跳到第…页」吧');
    };
  });
  view.scrollTop = 0;
}

// 跳出目录页后回到阅读并定位
function goToPageEverywhere(n) {
  if (RDR.textMode) {
    toast('现在是「文字视图」，不能按页跳；先点「看原图」');
    return;
  }
  const p = Math.max(1, Math.min(RDR.total || 1, n));
  RDR.page = p;
  toast('跳到第 ' + p + ' 页');
  if (RDR.pdfScroll) {
    renderReader();
    setTimeout(() => scrollToPdfPage(p), 120);
  } else {
    renderReader();
    drawPage();
  }
  saveReadPos();
}

// 扫描版没有书签：把「目录页」OCR 出来，抽成可点的目录草案
function parseTocLines(lines, total) {
  const out = [];
  const seen = new Set();
  for (const raw of lines) {
    const line = String(raw).replace(/\s+/g, ' ').trim();
    if (line.length < 4 || line.length > 60) continue;
    const m = /^(.*?)[\s.·…•\-]{1,}(\d{1,4})$/.exec(line);
    if (m && m[1].trim().length >= 2) {
      const p = Number(m[2]);
      if (p >= 1 && p <= Math.max(total, 2000)) {
        const title = m[1].trim();
        if (!seen.has(title)) { seen.add(title); out.push({ title: title, page: p }); }
        continue;
      }
    }
    if (/^(第\s*[一二三四五六七八九十百\d]+\s*[章节讲篇部]|\d+(\.\d+)+)/.test(line)) {
      if (!seen.has(line)) { seen.add(line); out.push({ title: line, page: null }); }
    }
  }
  return out;
}

async function ocrPageToLines(worker, n) {
  const page = await RDR.pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.max(1.5, Math.min(4, 1800 / base.width));
  const vp = page.getViewport({ scale: scale });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  const { data } = await worker.recognize(c);
  return String(data.text || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

async function ocrOutlineDraft() {
  if (!RDR.pdf) return;
  const def = '1-' + Math.min(8, RDR.total);
  // 校验失败不关窗、错误写在 #inlineDlgErr：旧代码只 toast 然后静默返回，用户以为按钮坏了
  const range = await inlineAsk({
    title: '目录通常在前面几页。OCR 哪几页？（共 ' + RDR.total + ' 页，格式 1-8）',
    value: def,
    okText: '开始识别',
    validate: (v) => {
      const t = String(v).trim();
      const mm = /^(\d+)\s*[-~到]\s*(\d+)$/.exec(t) || /^(\d+)$/.exec(t);
      if (!mm) return '格式不对，像这样：1-8';
      const a = Math.max(1, Number(mm[1]));
      const b = Math.min(RDR.total, Number(mm[2] || mm[1]));
      if (b < a) return '页码范围不对';
      if (b - a + 1 > 20) return '一次最多 20 页（OCR 很慢）';
      return null;
    },
  });
  if (!range) return;
  const m = /^(\d+)\s*[-~到]\s*(\d+)$/.exec(range.trim()) || /^(\d+)$/.exec(range.trim());
  if (!m) return;
  const from = Math.max(1, Number(m[1]));
  const to = Math.min(RDR.total, Number(m[2] || m[1]));

  view.innerHTML = '<div class="empty"><span class="spin"></span> <span id="ocrTocTip">准备 OCR…</span></div>';
  // §11（2026-12-02）：手机上有原生 OCR 就走原生 —— 以前这里只会 createWorker（Tesseract），
  // 手机上 WASM 又慢又吃内存，真机表现是「一直转圈」，页多时整机卡死退出。
  // 只有浏览器（没有原生桥）才用 Tesseract（SPEC §4：电脑 = 网页 WASM 兜底）。
  const useNative = !!nativePort();
  const all = [];
  try {
    if (useNative) {
      for (let n = from; n <= to; n++) {
        const tip = document.getElementById('ocrTocTip');
        if (tip) tip.textContent = '正在识别第 ' + n + ' / ' + to + ' 页…';
        const hi = await renderHiResPageCanvas(n).catch(() => null);
        let got = null;
        try {
          // strict：桥报错要抛出来。**不许**静默退 Tesseract —— 手机上一退就是转圈到底。
          got = hi ? await ocrCanvasNative(hi, { strict: true }) : null;
        } finally {
          releaseCanvas(hi);
        }
        if (got && got.lines.length) all.push(...got.lines);
        await new Promise((r) => setTimeout(r, 0));   // 喘口气，别把主线程焊死
      }
      if (!all.length) throw new Error('这几页没认出文字（换页码范围再试）');
    } else {
      const T = await ensureTesseract();
      const worker = await T.createWorker(['chi_sim', 'eng'], 1, {
        workerPath: 'vendor/ocr/worker.min.js',
        corePath: 'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
        langPath: 'vendor/ocr/',
      });
      try {
        for (let n = from; n <= to; n++) {
          const tip = document.getElementById('ocrTocTip');
          if (tip) tip.textContent = '正在识别第 ' + n + ' / ' + to + ' 页…（每页十几秒）';
          try { all.push(...(await ocrPageToLines(worker, n))); } catch { /* 单页失败跳过 */ }
        }
      } finally {
        try { await worker.terminate(); } catch { /* 已结束 */ }
      }
    }
    const items = parseTocLines(all, RDR.total);
    RDR.outline = items;
    renderOutlineDraft(items, all);
  } catch (err) {
    // 失败要能重试：手机上 OCR 偶尔抽一下，重来一次就好，不该逼人回阅读再点一遍。
    view.innerHTML = '<div class="empty">OCR 失败：' + esc(err.message)
      + '<div class="row" style="margin-top:12px"><button class="btn" id="ocRetry">重试</button>'
      + '<button class="btn ghost" id="ocBack2">← 回阅读</button></div></div>';
    const rt = document.getElementById('ocRetry');
    if (rt) rt.onclick = () => ocrOutlineDraft();
    const b = document.getElementById('ocBack2');
    if (b) b.onclick = () => renderReader();
  }
}

function renderOutlineDraft(items, rawLines) {
  view.innerHTML =
    '<div class="meta"><span>目录草案（OCR）</span><span>' + items.length + ' 条</span></div>'
    + '<div class="row" style="margin:6px 0 10px"><button class="btn ghost" id="ocBack">← 回阅读</button></div>'
    + (items.length
      ? '<div class="hint">带页码的可以点；没页码的只列出来（OCR 没认到行尾数字）。条目不准属于正常，OCR 认表格和点线本来就弱。</div>'
        + '<div class="list">' + items.map((it, i) =>
          '<button class="tocItem" data-i="' + i + '"><span>' + esc(it.title) + '</span><small>'
          + (it.page ? 'p.' + it.page : '—') + '</small></button>').join('') + '</div>'
      : '<div class="hint">这几页没认出目录行。可以换个页码范围再试，或者直接用「跳到第…页」。</div>'
        + '<div class="bookText plain" style="font-size:13px">' + rawLines.slice(0, 40).map((l) => '<p>' + esc(l) + '</p>').join('') + '</div>');
  const back = document.getElementById('ocBack');
  if (back) back.onclick = () => renderReader();
  view.querySelectorAll('.tocItem').forEach((b) => {
    b.onclick = () => {
      const it = items[Number(b.dataset.i)];
      if (it && it.page) goToPageEverywhere(it.page);
    };
  });
  view.scrollTop = 0;
}

// ── 文字书的目录（就是章列表）：跳章 + 高亮当前章 ────────────
function showBookToc() {
  const b = RDR.book;
  if (!b) return;
  hideTools();
  // Kindle 书用书里自带的顶层目录（样本的 10 条），而不是 101 个 spine 章。
  if (RDR.kind === 'kindle' && Array.isArray(b.toc) && b.toc.length) {
    view.innerHTML =
      '<div class="meta"><span>目录</span><span>' + b.toc.length + ' 条</span></div>'
      + '<div class="row" style="margin:6px 0 10px"><button class="btn ghost" id="tocBack">← 回正文</button></div>'
      + '<div class="list">' + b.toc.map((t, i) =>
        '<button class="tocItem' + (Number(t.ch) === RDR.ch ? ' on' : '') + '" data-idx="' + Number(t.ch || 0) + '">'
        + '<span>' + esc(t.label || ('第 ' + (i + 1) + ' 条')) + '</span>'
        + '<small>第 ' + (Number(t.ch || 0) + 1) + ' 章</small></button>').join('') + '</div>';
    document.getElementById('tocBack').onclick = () => renderTextBook();
    view.querySelectorAll('.tocItem').forEach((btn) => {
      btn.onclick = () => { RDR.pageIdx = 0; gotoChapter(Number(btn.dataset.idx) || 0, 'first'); };
    });
    view.scrollTop = 0;
    return;
  }
  const cur = RDR.ch;
  // NG 的书：目录可能比「已下载的章节」长得多（ng.toc 最多 300 章），
  // 已下载的直接跳，未下载的点了当场取（ng.text）。
  const ngToc = (b.origin && b.origin.ng && Array.isArray(b.origin.toc) && b.origin.toc.length)
    ? b.origin.toc : null;
  if (ngToc) {
    const loaded = new Map((b.chapters || []).map((c, i) => [Number(c.idx), i]));
    view.innerHTML =
      '<div class="meta"><span>目录</span><span>' + ngToc.length + ' 章 · 已下载 '
      + (b.chapters || []).length + '</span></div>'
      + '<div class="row" style="margin:6px 0 10px"><button class="btn ghost" id="tocBack">← 回正文</button>'
      + '<button class="btn ghost" id="tocJumpNG">跳到第…节</button>'
      + '<button class="btn" id="moreCh">继续抓 NG 3 章</button></div>'
      + '<div class="list">' + ngToc.map((t) => {
        const idx = Number(t.idx) || 0;
        const p = loaded.has(idx) ? loaded.get(idx) : -1;
        const state = p >= 0 ? ('第 ' + (p + 1) + ' 章 · 已下载') : ('第 ' + (idx + 1) + ' 章 · 未下载');
        return '<button class="tocItem' + (p === cur ? ' on' : '') + '" data-idx="' + idx + '">'
          + '<span>' + esc(t.title || ('第 ' + (idx + 1) + ' 章')) + '</span>'
          + '<small>' + state + '</small></button>';
      }).join('') + '</div>';
    document.getElementById('tocBack').onclick = () => renderTextBook();
    const mc = document.getElementById('moreCh');
    if (mc) mc.onclick = () => fetchMoreChapters(MORE_BATCH);
    // §9（2026-12-02）：300 章的书翻目录太慢，补一个「跳到第…节」，跟普通文本书同一个内联框。
    // 节号 = 目录里的位置（1..N），落到章节的 idx 是 idx-1；没下载的章当场取（同点章节项那条路）。
    const tjNG = document.getElementById('tocJumpNG');
    if (tjNG) tjNG.onclick = async () => {
      const N = ngToc.length;
      const curCh = (b.chapters || [])[cur];
      const def = curCh ? String((Number(curCh.idx) || 0) + 1) : '1';
      const s = await inlineAsk({
        title: '跳到第几节？（共 ' + N + ' 节）',
        value: def,
        inputmode: 'numeric',
        okText: '跳转',
        validate: (v) => {
          const t = String(v).trim();
          if (!/^\d+$/.test(t)) return '请输入 1 到 ' + N + ' 之间的节号';
          const n = Number(t);
          if (n < 1 || n > N) return '节号超出范围（1–' + N + '）';
          return null;
        },
      });
      if (s === null) return;
      const idx = Number(s) - 1;
      const p = (b.chapters || []).findIndex((c) => Number(c.idx) === idx);
      RDR.pageIdx = 0;
      if (p >= 0) { gotoChapter(p, 'first'); return; }
      // P4（2026-12-03）：取章失败要说清楚并留在目录，别静默回到空正文
      try {
        const np = await ngLoadChapter(idx);
        if (np >= 0) gotoChapter(np, 'first');
        else toast('这一章没下载成功，请重试');
      } catch (e) {
        toast('这一章没下载成功，请重试');
      }
    };
    view.querySelectorAll('.tocItem').forEach((btn) => {
      btn.onclick = async () => {
        const idx = Number(btn.dataset.idx) || 0;
        const p = (b.chapters || []).findIndex((c) => Number(c.idx) === idx);
        if (p >= 0) { RDR.pageIdx = 0; gotoChapter(p, 'first'); return; }
        btn.disabled = true;
        const np = await ngLoadChapter(idx);
        if (np >= 0) { RDR.pageIdx = 0; gotoChapter(np, 'first'); }
        else { btn.disabled = false; }
      };
    });
    view.scrollTop = 0;
    return;
  }
  view.innerHTML =
    '<div class="meta"><span>目录</span><span>' + b.chapters.length + ' 节</span></div>'
    + '<div class="row" style="margin:6px 0 10px"><button class="btn ghost" id="tocBack">← 回正文</button>'
    + '<button class="btn ghost" id="tocJump">跳到第…节</button>'
    + (b.origin && b.origin.ng
      ? '<button class="btn" id="moreCh">继续抓 NG 3 章</button>'
      : b.origin && b.origin.raw && b.origin.tocUrl
        ? '<button class="btn" id="moreCh">继续抓 ' + MORE_BATCH + ' 章</button>' : '')
    + (b.chapters[cur] && b.chapters[cur].url && !isSourceSpecUrl(b.chapters[cur].url)
      ? '<button class="btn" id="tocReader">阅读模式打开本章</button>'
        + '<button class="btn ghost" id="tocBrowser">浏览器打开本章</button>' : '')
    + '</div>'
    + '<div class="list">' + b.chapters.map((c, i) =>
      '<button class="tocItem' + (i === cur ? ' on' : '') + '" data-i="' + i + '">'
      + '<span>' + esc(c.title || ('第 ' + (i + 1) + ' 节')) + '</span>'
      + '<small>' + (i + 1) + (c.url && !isSourceSpecUrl(c.url) ? ' · 可浏览器打开' : '') + '</small></button>').join('') + '</div>';
  document.getElementById('tocBack').onclick = () => renderTextBook();
  const tr = document.getElementById('tocReader');
  if (tr) tr.onclick = () => openChapterInBrowser(b.chapters[cur] && b.chapters[cur].url, true);
  const tb = document.getElementById('tocBrowser');
  if (tb) tb.onclick = () => openChapterInBrowser(b.chapters[cur] && b.chapters[cur].url);
  const mc = document.getElementById('moreCh');
  if (mc) mc.onclick = () => fetchMoreChapters(MORE_BATCH);
  document.getElementById('tocJump').onclick = async () => {
    const s = await inlineAsk({
      title: '跳到第几节？（共 ' + b.chapters.length + ' 节）',
      value: String(cur + 1),
      inputmode: 'numeric',
      okText: '跳转',
      validate: (v) => {
        const t = String(v).trim();
        if (!/^\d+$/.test(t)) return '请输入 1 到 ' + b.chapters.length + ' 之间的节号';
        const n = Number(t);
        if (n < 1 || n > b.chapters.length) return '节号超出范围（1–' + b.chapters.length + '）';
        return null;
      },
    });
    if (s === null) return;
    RDR.pageIdx = 0;
    gotoChapter(Number(s) - 1, 'first');
  };
  view.querySelectorAll('.tocItem').forEach((btn) => {
    btn.onclick = () => {
      const i = Number(btn.dataset.i);
      RDR.pageIdx = 0;
      gotoChapter(i, 'first');
      toast('跳到第 ' + (i + 1) + ' 节');
    };
  });
  // 长按章节：若有 url，直接在浏览器里打开（漫画/需要登录的站点走这条路）
  view.querySelectorAll('.tocItem').forEach((btn) => {
    const i = Number(btn.dataset.i);
    btn.oncontextmenu = (e) => {
      const c = b.chapters[i];
      if (!c || !c.url) return;
      e.preventDefault();
      openChapterInBrowser(c.url);
    };
  });
  view.scrollTop = 0;
}

// 用真浏览器打开章节页：漫画站懒加载/防盗链/JS 渲染都能自然解决，
// 规则引擎做不到的"打开就能看"就靠这一步。
function openChapterInBrowser(url, reader = false) {
  if (!url) { toast('这一章没有保存地址'); return; }
  if (isSourceSpecUrl(url)) { toast('这一章是接口地址（书源伪地址），浏览器打不开；直接在这里读就行'); return; }
  if (!nativePort()) { toast('要在 App 里才能交给浏览器打开'); return; }
  nativeCall('openUrl', { url, reader: !!reader }, 5000)
    .then(() => toast(reader ? '已交给浏览器（阅读模式）' : '已交给浏览器打开'))
    .catch((e) => toast('打开失败：' + (e.message || e)));
}

// ── 单页 / 双页（横屏读教材更像书）──────────────────────
function toggleSpread() {
  RDR.spread = !RDR.spread;
  RDR.pageIdx = 0;
  renderReader();
  if (RDR.book && RDR.paged) {
    setTimeout(() => { layoutPages(0); applyPageTransform(); }, 30);
  }
}

// ── PDF：滚动模式（连续纵向翻页）+ 尺寸自适应 ───────────────
// 扫描件往往比 A4 长，逐页翻看不方便；给一个「滚动」模式：所有页纵向排开，滚到哪画到哪。

function pdfFitScale(page, base) {
  const w = Math.max(240, (view.clientWidth || 360) - 28);
  return w / base.width;
}

async function renderScrollPage(el) {
  if (!RDR.pdf || el.dataset.done) return;
  el.dataset.done = '1';
  const n = Number(el.dataset.page);
  try {
    const page = await RDR.pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: pdfFitScale(page, base) * (RDR.scale || 1) });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width * dpr);
    c.height = Math.floor(vp.height * dpr);
    await page.render({
      canvasContext: c.getContext('2d'),
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    }).promise;
    el.innerHTML = '';
    el.appendChild(c);
    const no = document.createElement('div');
    no.className = 'pdfPageNo';
    no.textContent = n + ' / ' + RDR.total;
    el.appendChild(no);
    el.style.minHeight = '0';
  } catch (err) {
    el.dataset.done = '';
  }
}

function renderPdfScroll() {
  view.innerHTML =
    '<div class="meta"><span>' + esc(RDR.name) + '</span><span id="pgLabel">' + RDR.page + ' / ' + RDR.total + '</span></div>'
    + '<div id="pdfScroll"></div>'
    + '<div class="floating pager' + (RDR.toolsVisible ? ' show' : '') + '" id="pdfTools">'
    + '<button id="prevPage">▲</button><button id="nextPage">▼</button>'
    + '<button id="zoomOut">－</button><button id="zoomIn">＋</button>'
    + '<button id="toggleScroll" class="t-close">翻页</button>'
    + '<button id="tocBtn" class="t-close">目录</button>'
    + '<button id="spreadBtn" class="t-close">' + (RDR.spread ? '单页' : '双页') + '</button>'
    + '<button id="ocrBtn" class="t-close">识别文字</button>'
    + '<button id="ocrAll" class="t-close">全转</button>'
    + '<button id="kpBtn" class="t-close">知识点</button>'
    + '<button id="radarBtn" class="t-close">生词</button>'
    + '<button id="vizBtn" class="t-close">看图出题</button>'
    + '<button id="toggleScroll" class="t-close">滚动</button>'
    + '<button id="closePdf" class="t-close">关闭</button>'
    + (RDR.textLines && RDR.textLines.length ? '<button id="showText" class="t-close">文字视图</button>' : '')
    + '</div>';
  const host = document.getElementById('pdfScroll');
  for (let i = 1; i <= RDR.total; i++) {
    const el = document.createElement('div');
    el.className = 'pdfPage';
    el.dataset.page = i;
    host.appendChild(el);
  }
  if (RDR.scrollIO) RDR.scrollIO.disconnect();
  RDR.scrollIO = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) renderScrollPage(e.target);
  }, { root: view, rootMargin: '400px 0px' });
  host.querySelectorAll('.pdfPage').forEach((el) => RDR.scrollIO.observe(el));
  // 进度栏跟着滚动更新
  view.onscroll = () => {
    const mid = view.scrollTop + view.clientHeight / 2;
    let cur = 1;
    host.querySelectorAll('.pdfPage').forEach((el) => { if (el.offsetTop <= mid) cur = Number(el.dataset.page); });
    RDR.page = cur;
    const lb = document.getElementById('pgLabel');
    if (lb) lb.textContent = cur + ' / ' + RDR.total;
  };
  document.getElementById('prevPage').onclick = () => scrollToPdfPage(RDR.page - 1);
  document.getElementById('nextPage').onclick = () => scrollToPdfPage(RDR.page + 1);
  document.getElementById('zoomOut').onclick = () => { RDR.scale = Math.max(0.6, RDR.scale / 1.15); relayoutPdf(); };
  document.getElementById('zoomIn').onclick = () => { RDR.scale = Math.min(3, RDR.scale * 1.15); relayoutPdf(); };
  document.getElementById('toggleScroll').onclick = () => { RDR.pdfScroll = false; renderReader(); };
  const tb2 = document.getElementById('tocBtn');
  if (tb2) tb2.onclick = () => showOutline();
  const kpb2 = document.getElementById('kpBtn');
  if (kpb2) kpb2.onclick = () => { hideTools(); showPoints(); };
  const rdb2 = document.getElementById('radarBtn');
  if (rdb2) rdb2.onclick = () => { hideTools(); radarWords(); };
  const viz = document.getElementById('vizBtn');
  if (viz) viz.onclick = () => { hideTools(); visionFromPdfPage(); };
  document.getElementById('closePdf').onclick = () => leaveReader();
  const ocrb = document.getElementById('ocrBtn');
  if (ocrb) ocrb.onclick = () => { hideTools(); ocrCurrentPage(); };
  const ocrAllBtn = document.getElementById('ocrAll');
  if (ocrAllBtn) ocrAllBtn.onclick = () => { hideTools(); ocrAllPages(); };
  const ts = document.getElementById('toggleScroll');
  if (ts) ts.onclick = () => { RDR.pdfScroll = true; renderReader(); };
  const tb = document.getElementById('tocBtn');
  if (tb) tb.onclick = () => showOutline();
  const sb = document.getElementById('spreadBtn');
  if (sb) sb.onclick = toggleSpread;
  const st = document.getElementById('showText');
  if (st) st.onclick = () => { RDR.textMode = true; renderReader(); };
  bindFlipGestures(view, {
    prev: () => scrollToPdfPage(RDR.page - 1),
    next: () => scrollToPdfPage(RDR.page + 1),
    middle: toggleTools,
  });
  // 恢复上次读到的那一页
  if (RDR.page > 1) setTimeout(() => scrollToPdfPage(RDR.page), 150);
}

function scrollToPdfPage(n) {
  const p = Math.max(1, Math.min(RDR.total, n));
  const el = document.querySelector('.pdfPage[data-page="' + p + '"]');
  if (!el) return;
  view.scrollTo({ top: el.offsetTop - 8, behavior: 'smooth' });
  RDR.page = p;
  saveReadPos();
}

// 缩放/换屏后整页重排（清掉 done 标记重新画）
function relayoutPdf() {
  if (RDR.pdfScroll) {
    const keep = RDR.page;
    renderPdfScroll();
    RDR.page = keep;
    setTimeout(() => scrollToPdfPage(keep), 120);
  } else {
    drawPage();
  }
}

// 渲染单个 PDF 页（自己管画布 + 文字层），双页模式就是并排渲染两页
async function renderPdfPage(n, canvasId, layerId, maxWidth) {
  const canvas = document.getElementById(canvasId);
  const tl = document.getElementById(layerId);
  if (!canvas) return;
  const page = await RDR.pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const scale = (Math.max(120, maxWidth) / base.width) * RDR.scale;
  const vp = page.getViewport({ scale: scale });
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  canvas.style.width = vp.width + 'px';
  canvas.style.height = vp.height + 'px';
  await page.render({
    canvasContext: canvas.getContext('2d'),
    viewport: vp,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
  }).promise;
  if (!tl) return;
  tl.innerHTML = '';
  tl.style.width = vp.width + 'px';
  tl.style.height = vp.height + 'px';
  tl.style.setProperty('--scale-factor', String(vp.scale));
  const tc = await page.getTextContent();
  await pdfjsLib.renderTextLayer({
    textContentSource: tc,
    textContent: tc,
    container: tl,
    viewport: vp,
    textDivs: [],
  }).promise;
  // 结构检测可能误报（字体藏在压缩对象流里）：真取到中文就把提示撤掉
  if (RDR.fontRisk && tc.items.some((it) => /[㐀-鿿]/.test(it.str))) {
    RDR.fontRisk = false;
    const w = document.getElementById('pdfFontWarn');
    if (w) w.remove();
  }
}

async function drawPage() {
  if (!RDR.pdf || RDR.rendering) return;
  RDR.rendering = true;
  const wrap = document.getElementById('readerWrap');
  if (!wrap) { RDR.rendering = false; return; }
  try {
    const nums = [RDR.page];
    if (RDR.spread && RDR.page + 1 <= RDR.total) nums.push(RDR.page + 1);
    const key = nums.join(',');
    if (wrap.dataset.pages !== key) {
      wrap.dataset.pages = key;
      wrap.classList.toggle('spread', nums.length > 1);
      wrap.innerHTML = nums.map((n, i) =>
        '<div class="pageSlot"><canvas id="' + (i === 0 ? 'pdfCanvas' : 'pdfCanvas' + i) + '"></canvas>'
        + '<div class="textLayer" id="' + (i === 0 ? 'textLayer' : 'textLayer' + i) + '"></div></div>'
      ).join('');
    }
    const gap = 8;
    const avail = (view.clientWidth || 360) - 28 - (nums.length - 1) * gap;
    const wPer = avail / nums.length;
    for (let i = 0; i < nums.length; i++) {
      await renderPdfPage(nums[i], i === 0 ? 'pdfCanvas' : 'pdfCanvas' + i, i === 0 ? 'textLayer' : 'textLayer' + i, wPer);
    }
    const lb = document.getElementById('pgLabel');
    if (lb) lb.textContent = (nums.length > 1 ? nums[0] + '-' + nums[nums.length - 1] : nums[0]) + ' / ' + RDR.total;

    // 字体是异步注册的：手机上个别字晚到会留空白，等字体就绪后补画一次
    if (!RDR.fontFix && document.fonts && document.fonts.status === 'loading') {
      RDR.fontFix = true;
      document.fonts.ready.then(() => {
        if (RDR.pdf && document.getElementById('pdfCanvas')) drawPage();
      });
    }
  } catch (err) {
    /* 翻页过快会 abort，忽略 */
  } finally {
    RDR.rendering = false;
  }
}

// 选区所在句：selectionchange 时就算出来缓存，存卡时直接用（点按钮会清掉选区）。
let lastSelectionExample = '';

// ── 选中文字 → 朗读 / 存卡 / 问 AI ────────────────────
// 抓「选区所在的那一句」当例句：离线可用、真实语境，不依赖 AI。
// 2026-11-24：以前存卡只有 front，example 靠 fillCardMeaning 联网问 AI；飞行模式下
// 永远拿不到，待确认卡就是个光秃秃的词。现在选区一落就沿 DOM 找到选区所在的句子，
// 作为 lastSelectionExample 留给存卡用，并在存卡时写进卡片的 example。
// 只取完整一句（句末标点 .!?。！？ 或块末），不做跨段拼接，长度封顶 240 字，免得
// 把整页塞进例句。取不到（例如选区跨多篇）就返回空串，宁可没有也不编。
function sentenceContainingSelection(sel) {
  if (!sel || !sel.rangeCount || sel.isCollapsed) return '';
  try {
    const range = sel.getRangeAt(0);
    let node = range.startContainer;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || node.nodeType !== 1) return '';
    // 选区必须落在可读正文里（材料/网页/PDF 文本层），避免把按钮文字当例句
    const host = node.closest('.bookText, .npWrap, article, [contenteditable="true"], #view');
    if (!host) return '';
    // 不认 span：正文里行内加粗/高亮/挖空都是 span，选区落在里面时 span 的 textContent
    // 只有那个词本身——拿它当块会把「wooden」当成例句。退到 p/li/div 这一层才是句子。
    const block = node.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, div') || host;
    const raw = (block.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    const selected = String(sel.toString() || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const at = selected ? raw.toLowerCase().indexOf(selected.toLowerCase()) : -1;
    // 定位不到选区就不猜：拿块首句顶替，给出的会是跟这个词无关的例句
    if (at < 0) return '';
    // 取「选区所在的整句」：往前到最近的句末标点，往后到下一个句末标点。
    const stops = [];
    for (let i = 0; i < raw.length; i++) if (/[.!?。！？]/.test(raw[i])) stops.push(i);
    const selEnd = at + selected.length;
    let start = 0;
    for (const s of stops) { if (s < at) start = s + 1; else break; }
    let end = raw.length;
    for (const s of stops) { if (s >= selEnd) { end = s + 1; break; } }
    let sentence = raw.slice(start, end).trim();
    if (sentence.length > 240) sentence = sentence.slice(0, 240).trim();
    return sentence;
  } catch (e) { return ''; }
}

// 存卡入口。example 优先用「选区所在的那一句」（离线、真实语境）；
// 没抓到才退回 lastSelectionExample（selectionchange 里缓存的同一句）。
function addCardFromSelection(text, example) {
  const front = String(text).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!front) return false;
  // 已掌握的词不再进生词本：和复习队列同一口径（都问 isKnown）
  if (isKnown(front)) {
    toast('「' + front + '」已标记为已掌握；要先在「已掌握」里移除再存');
    return false;
  }
  const eg = String(example || lastSelectionExample || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const input = { front, topic: '阅读生词', source: { kind: 'reader', at: Date.now() } };
  if (eg) input.example = eg;
  const r = upsertCard(input);
  if (r.reason === 'exists-in-pack') { toast('这个词课本里已经有了'); return false; }
  // 同词已在库里：老卡没例句时由 upsertCard → mergeCardFields 补进去（keepTargetFirst
  // 语义就是「老卡没有才补」），这里不用再写一遍。
  if (r.reason === 'merged') { toast('已经在「我的生词」里了'); return false; }
  renderHeader();
  toast('已加入「我的生词」');
  if (settings.key && r.card) fillCardMeaning(r.card);
  return true;
}

async function fillCardMeaning(card) {
  const sys = '你是英语词典，只输出 JSON。';
  // 2026-11-24：卡片已有例句（选区整句/真实语境）时，只让 AI 译这一句。
  // 明确禁止改写/替换 example；回包中的 example 字段一律不读。
  const hasExample = !!(card && card.example);
  const user = hasExample
    ? '词或短语：' + card.front
      + '\n例句：' + card.example
      + '\n（例句是真实语境，不要改写或替换例句；只给它的中文翻译。）'
      + '\n返回 JSON：{"back":"简体中文释义，短语给出用法","phonetic":"英式音标，短语留空","exampleCN":"上面这句英文的中文翻译"}'
    : '词或短语：' + card.front
      + '\n返回 JSON：{"back":"简体中文释义，短语给出用法","phonetic":"英式音标，短语留空","example":"一个自然例句","exampleCN":"例句中文"}';
  try {
    let content = await coreAsk('card', {
      system: sys, input: user, json: true, temperature: 0.3,
      context: {
        scope: 'reader',
        sourceTitle: (card.source && card.source.title) || '',
        bookTitle: card.bookTitle || '',
        chapter: card.chapter || 0,
      },
    });
    if (!content) {
      const res = await fetch(settings.apiBase + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
        body: JSON.stringify({
          model: settings.model,
          messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
          response_format: { type: 'json_object' },
          temperature: 0.3,
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      content = j.choices[0].message.content;
    }
    const d = JSON.parse(content);
    // 空字段不写：失败/没给全就保持卡片原样，不许落半截。
    if (d.back) card.back = String(d.back).trim();
    if (d.phonetic) card.hint = String(d.phonetic).trim();
    if (hasExample) {
      // 真实例句只求译文：example 绝不写，exampleCN ≤240 字，空就不写。
      // 否则会出现「真实英文句 + 另一句的中文翻译」这种对不上的卡。
      const cn = String(d.exampleCN || '').trim().slice(0, 240);
      if (cn) card.exampleCN = cn;
    } else {
      // 没有例句：保持原行为，AI 给例句 + 译文，一起写。
      card.example = d.example || '';
      card.exampleCN = d.exampleCN || '';
    }
    card.updatedAt = Date.now();
    saveJSON(LS.userCards, userCards);
    // 释义补上后同步给原生内核，否则 Core 里这张卡永远是空背面
    coreCall('cards.upsert', { cards: [toCoreCard(card)] });
    toast('释义已补上');
  } catch (err) {
    toast('释义没取到：' + err.message);
  }
}

function askFromSelection(t) {
  state.tab = 'chat';
  render();
  pushChat('user', '我读到「' + t + '」，请解释它在这里的意思、用法，并给一个例句。');
}

(function selectionTools() {
  let bar = null;
  const remove = () => { if (bar) { bar.remove(); bar = null; } };

  // 弹框默认贴在被选文字的「下方」——手机 Edge 自带的选区菜单永远浮在上方，
  // 放上方必被它盖住（2026-10-29 用户反馈）。只有下面真的没地方了才翻到上面。
  function place(rect) {
    const bw = bar.offsetWidth || 150;
    const bh = bar.offsetHeight || 40;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 20;                       // 避开选区手柄
    const roomBelow = vh - rect.bottom - gap;
    const roomAbove = rect.top - gap;
    let top = rect.bottom + gap;
    if (roomBelow < bh + 8 && roomAbove > roomBelow) top = rect.top - bh - gap;
    top = Math.max(8, Math.min(vh - bh - 10, top));
    const left = Math.max(8, Math.min(vw - bw - 8, rect.left + rect.width / 2 - bw / 2));
    bar.style.top = Math.round(top) + 'px';
    bar.style.left = Math.round(left) + 'px';
  }

  document.addEventListener('selectionchange', () => {
    // 例句先记，再判壳：APK 里选词走壳的「存卡」→ Core inbox，网页这条线拿不到例句，
    // 就靠这里的词→句缓存，在 pullCoreInbox 时回填（2026-11-24）。
    const selAll = window.getSelection();
    const textAll = selAll && selAll.toString().trim();
    if (textAll && textAll.length <= 300 && !selAll.isCollapsed) {
      const sentence = sentenceContainingSelection(selAll);
      rememberSelectionExample(textAll, sentence);
      if (!nativePort()) lastSelectionExample = sentence;
    }
    // 壳里（APK）不画自己的浮框：壳自带的选区菜单已经包含 查词/＋存卡/朗读/翻译/解释，
    // 两套叠在一起会互相遮挡（2026-10-30 用户截图确认）。浏览器里打开学习机时照旧。
    if (nativePort()) return remove();
    const sel = selAll;
    const text = textAll;
    if (!text || text.length > 300 || !sel.rangeCount) return remove();
    lastSelectionExample = lastSelectionExample || sentenceContainingSelection(sel);   // 点按钮后选区会没
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return remove();
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'selTools';
      bar.innerHTML = '<button data-a="say">🔊</button><button data-a="card">＋卡</button>'
        + '<button data-a="dic">查词</button><button data-a="ask">问AI</button>';
      bar.addEventListener('click', (ev) => {
        const a = ev.target.dataset && ev.target.dataset.a;
        if (!a) return;
        ev.preventDefault();
        ev.stopPropagation();
        const t = bar.dataset.text || '';
        if (a === 'say') speak(t);
        if (a === 'card') addCardFromSelection(t);
        if (a === 'dic') { renderLookup(t.replace(/[^\w぀-ヿ一-鿿'’-]/g, '').slice(0, 30)); }
        if (a === 'ask') askFromSelection(t);
        remove();
      });
      document.body.appendChild(bar);
    }
    bar.dataset.text = text;
    place(rect);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#selTools')) remove(); });
})();

// ── 启动 ──────────────────────────────────────────────
view.addEventListener('scroll', onViewScroll, { passive: true });

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (RDR.pdf) relayoutPdf();
    else if (RDR.paged && RDR.book) {
      const ratio = RDR.pages > 1 ? (RDR.pageIdx || 0) / (RDR.pages - 1) : 0;
      layoutPages(ratio);
    }
  }, 180);
});
window.addEventListener('orientationchange', () => setTimeout(() => { if (RDR.pdf) relayoutPdf(); }, 300));


// 工具条上点了按钮就重新计时（正在缩放/翻页时不要自己收掉）
document.addEventListener('click', (e) => {
  if (RDR.toolsVisible && e.target.closest && e.target.closest('.floating')) scheduleHideTools();
});

// 云盘触发②（2026-11-30 P0-2）：App 回前台跑一轮差集上传。独立于下面阅读器那条 ——
// 用户是「读完书退出去」，这时候 state.tab 早就不是 reader 了。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!nativePort()) return;
  cloudSchedule(1500);        // 别和首屏抢 IO，1.5 秒后再跑
});

// 跨设备同步 · 回前台拉一次（2026-12-01）：电脑上常是「开着一个标签页放一天」，
// 只靠启动时同步会一直看旧数据。5 分钟内**尝试过**就不重复打 GitHub ——
// §1：门控看 syncAttempt 而不是 syncLast；后者失败时不更新，这里就会被失败卡住不重试。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!settings.syncToken) return;
  if (Date.now() - (Number(settings.syncAttempt) || 0) < 5 * 60000) return;
  syncNow({ quiet: true });
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.tab === 'reader' && !RDR.book && !RDR.pdf) {
    setTimeout(checkClipboardHint, 400);
    // 切回学习机时再看一眼：刚在浏览器里「存到书架 / 存为漫画」的话，这里直接接过来。
    // 不然学习机标签一直挂着时，新存的材料要等下次重开页面才出现。
    setTimeout(() => { if (!RDR.book && !RDR.pdf && !(RDR.comicUrls || []).length) openPendingFile(); }, 600);
    // 从别的地方点「一键导入」再切回来：把收件箱里的书源接住
    setTimeout(pullSourceImports, 800);
    // 切回前台也拉一次「待确认」（SPEC §2.3 触发②）；听书结束回到学习机走的也是这条路
    setTimeout(pullCoreInbox, 300);
    // 刚登录完切回来：自动重测那个源
    if (LOGIN.pendingAction && LOGIN.idx >= 0) {
      const act = LOGIN.pendingAction;
      LOGIN.pendingAction = null;
      setTimeout(() => {
        const k = LOGIN.items.findIndex((x) => x.action === act);
        if (k >= 0) runLoginAction(k);
      }, 1200);
    }
    if (pendingLoginUrl) {
      const idx = sources.findIndex((x) => x.url === pendingLoginUrl);
      pendingLoginUrl = null;
      if (idx >= 0) setTimeout(() => testSource(idx), 1200);
    }
  }
});

document.querySelectorAll('.tabbar button').forEach((b) => {
  b.onclick = () => { state.tab = b.dataset.tab; render(); };
});

// App 里：浏览器下载的 PDF/EPUB/DOCX/TXT/MD/漫画 zip 会先交给学习机（原生用本地 127.0.0.1 服务暴露）
let pendingBusy = false;

async function openPendingFile() {
  if (!nativePort()) return false;
  if (pendingBusy) return false;
  pendingBusy = true;
  try {
    return await openPendingFileInner();
  } finally {
    pendingBusy = false;
  }
}

async function openPendingFileInner() {
  let info = null;
  try { info = await nativeCall('pendingFile', {}, 4000); } catch { return false; }
  if (!info || !info.url) return false;
  try {
    const res = await fetch(info.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    // §4：分享/浏览器导入同样是「可能拿到哈希名」的一条路（电脑下载后直接在别的 App 里分享过来）
    const f = restoreOrigName(new File([blob], info.name, { type: blob.type || info.mime || '' }));
    nativeCall('clearPending', {}, 3000).catch(() => {});
    state.tab = 'reader';
    render();
    const ext = String(f.name || '').split('.').pop().toLowerCase();
    if (ext === 'pdf') await openPdfFile(f);
    else if (ext === 'epub') await openEpubBook(f);
    else if (ext === 'docx') await openDocxBook(f);
    else if (ext === 'zip') {
      // 漫画：App 里「存为漫画」把这一章的图打成 zip 交过来
      const n = await importComicZip(f);
      toast('已载入漫画：' + f.name + '（' + n + ' 张）');
      return true;
    }
    else await openTextBook(f);
    toast('已从浏览器载入：' + f.name);      // 哈希名已在 restoreOrigName 里还原，别把云端文件名给人看
    return true;
  } catch (e) {
    toast('载入失败：' + e.message);
    return false;
  }
}

// ── 漫画：zip（manifest.json + img/xxxx.jpg）→ 材料库 ──────
// 解包成 Blob 存进 IndexedDB，阅读器离线可读；任何一张解码失败都不算整份失败。
/**
 * 把漫画 zip 的字节解包成可入库字段（2026-12-01 尾巴 §1）。
 * 导入（importComicZip）和云端下载（cloudDownload）共用这一份解析，避免两处漂移——
 * 以前只有导入侧会还原 images，下载侧把整包 zip 塞进 blob 就完事，拉回来打不开。
 * 只解析、不入库、不渲染；超限时抛错，由调用方决定怎么记「太大」元数据。
 * @param {Uint8Array} zipBytes 原始 zip 字节
 * @param {string} fallbackName 没有 manifest.json 时兜底的标题（一般是文件名）
 * @returns {Promise<{images:Blob[], bytes:number, title:string, pageUrl:string}>}
 */
async function parseComicZipBytes(zipBytes, fallbackName) {
  await ensureJSZip();
  const zip = await JSZip.loadAsync(zipBytes);
  const mf = zip.file('manifest.json');
  let meta = { title: String(fallbackName || '').replace(/\.zip$/i, ''), pageUrl: '' };
  if (mf) {
    try { meta = Object.assign(meta, JSON.parse(await mf.async('string'))); } catch { /* 清单坏了就用文件名 */ }
  }
  const entries = [];
  zip.forEach((path, entry) => {
    if (!entry.dir && /^img\//i.test(path)) entries.push(entry);
  });
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!entries.length) throw new Error('压缩包里没有图片');

  const images = [];
  let bytes = 0;
  for (const entry of entries) {
    const b = await entry.async('blob');
    bytes += b.size;
    if (bytes > MAT_COMIC_MAX_BYTES) throw new Error('这一章超过 30MB（太大 · 未保存内容）');
    images.push(b);
  }
  return { images, bytes, title: meta.title || '漫画', pageUrl: meta.pageUrl || '' };
}

async function importComicZip(file) {
  // 先看 File.size：超限只留元数据，不把整包读进内存
  if ((file.size || 0) > MAT_MAX_BYTES) {
    await matStoreTooBig(file, 'comic');
    throw new Error('这一章超过 30MB，只记住了名字（太大 · 未保存内容），请换小一点的文件');
  }
  const zipBytes = new Uint8Array(await file.arrayBuffer()).slice();
  let parsed;
  try { parsed = await parseComicZipBytes(zipBytes, file.name); }
  catch (e) {
    if (/30MB/.test(String(e.message))) await matStoreTooBig(file, 'comic');
    throw e;
  }
  const id = 'comic:' + (parsed.pageUrl || parsed.title || file.name) + '|' + parsed.bytes;
  const rec = {
    id,
    name: parsed.title,
    kind: 'comic',
    savedAt: Date.now(),
    bytes: parsed.bytes,
    pageUrl: parsed.pageUrl,
    images: parsed.images,
    blob: zipBytes,   // 原始数据也留一份，重开不用再选文件
  };
  await matPut(rec);
  await matTrim();   // 带 blob 的最近只留 MAT_BLOB_MAX 份（书架里的不淘汰）
  state.tab = 'reader';
  render();
  openComicMaterial(rec);
  return parsed.images.length;
}


// 目标：一张卡一个身份。两个存卡入口（App「＋存卡」/ 学习机「＋卡」）、两台设备同步，
// 同一个词都只留一条；字段统一（source/topic/时间戳），复习记录跟着 id 一起走。
// id 仍是时间戳式（不动老数据），去重靠 cardIndex 这张「归一化词 → id」表。

function normFront(s) {
  return String(s || '').toLowerCase().trim().replace(/[’']/g, "'").replace(/\s+/g, ' ');
}

function rebuildCardIndex() {
  const idx = {};
  for (const c of (state.pack && state.pack.courses) || []) {
    for (const card of c.cards || []) {
      if (state.learner && state.learner.deleted.has(card.id)) continue;
      const k = cardKey(card);
      if (k && !idx[k]) idx[k] = '__pack__:' + card.id;
    }
  }
  for (const c of userCards) {
    if (state.learner && state.learner.deleted.has(c.id)) continue;
    const k = cardKey(c);
    if (k && !idx[k]) idx[k] = c.id;
  }
  cardIndex = idx;
  saveJSON(LS.cardIndex, cardIndex);
}

// 把 B 的字段并进 A：空字段被非空覆盖，时间戳取新的
function mergeCardFields(target, incoming, keepTargetFirst) {
  const fill = (k) => {
    if (incoming[k] === undefined || incoming[k] === null || incoming[k] === '') return;
    if (keepTargetFirst && target[k]) return;
    target[k] = incoming[k];
  };
  // 2026-11-24：example/exampleCN 也是正文的一部分（选区所在句），同词合并时要保住，
  // 否则待确认卡带例句，一点「加入生词」就丢了。
  ['back', 'hint', 'explain', 'example', 'exampleCN', 'topic', 'source', 'bookId', 'bookTitle', 'chapter', 'auto'].forEach(fill);
  if (Array.isArray(incoming.options) && !(target.options || []).length) target.options = incoming.options;
  target.updatedAt = Math.max(target.updatedAt || 0, incoming.updatedAt || Date.now());
}

// 合并两张卡时，把输家的复习进度/流水挪给赢家（不丢记录）
// P1c：改成 async，走 saveReviewLog 的配额保护，并把 IDB revlog 一起改掉。
async function absorbProgress(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return 0;
  let moved = 0;
  const a = progress[fromId];
  const b = progress[toId];
  if (a && (!b || (a.reps || 0) > (b.reps || 0) || (a.due || 0) > (b.due || 0))) {
    progress[toId] = a; moved++;
  }
  if (a) { delete progress[fromId]; moved++; }
  for (const row of reviewLog) {
    if (row.id === fromId) { row.id = toId; row.mergedFrom = fromId; }
  }
  if (moved) { saveJSON(LS.progress, progress); saveReviewLog(); }
  const remapped = await remapRevlog(fromId, toId);
  return moved + remapped;
}

/**
 * 统一的写入口。返回 { added, reason }：
 *   added=true   新建
 *   reason='exists-in-pack'  课本里已有（只记来源，不新建，避免复习时重复出现）
 *   reason='merged'          同词已存在，字段已合并
 */
function upsertCard(input) {
  const front = String(input.front || '').trim().replace(/\s+/g, ' ');
  if (!front) return { added: false, reason: 'empty' };
  const candidate = { ...input, front };
  const key = cardKey(candidate);   // §5.3：按卡型的去重键，句子卡不再互相误杀

  const packHit = (state.pack && state.pack.courses || []).some(
    (c) => (c.cards || []).some((x) => cardKey(x) === key)
  );
  if (packHit) {
    cardIndex[key] = cardIndex[key] || ('__pack__:' + key);
    saveJSON(LS.cardIndex, cardIndex);
    return { added: false, reason: 'exists-in-pack' };
  }

  const ownerId = cardIndex[key];
  const existing = ownerId ? userCards.find((c) => c.id === ownerId) : null;
  if (existing) {
    mergeCardFields(existing, input, true);
    if (input.id && input.id !== existing.id) {
      absorbProgress(input.id, existing.id).catch(() => {});
    }
    existing.updatedAt = Date.now();
    saveJSON(LS.userCards, userCards);
    // P1c：同词合并是常规写入路径，合并后的字段必须回写 IDB override，
    // 否则 loadLearnerMeta() 会用旧 override 把 localStorage 的新字段盖回去。
    if (state.learner && state.learner.ready) {
      persistCardOverride(existing).catch(() => {});
    }
    coreCall('cards.upsert', { cards: [toCoreCard(existing)] });
    scheduleSync();
    return { added: false, reason: 'merged', card: existing };
  }

  const card = {
    id: input.id || ('u-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
    front, type: cardType(candidate), extra: '', tags: input.tags || [],
    back: '', hint: '', explain: '',
    topic: input.topic || '网页生词',
    source: input.source || { kind: 'unknown' },
    createdAt: input.createdAt || Date.now(),
    updatedAt: input.updatedAt || Date.now(),
  };
  mergeCardFields(card, input, false);
  userCards.unshift(card);
  cardIndex[key] = card.id;
  saveJSON(LS.userCards, userCards);
  saveJSON(LS.cardIndex, cardIndex);
  if (state.learner && state.learner.ready) persistCardOverride(card).catch(() => {});
  // 镜像到原生学习内核（App 里才有；浏览器里是 no-op）
  coreCall('cards.upsert', { cards: [toCoreCard(card)] });
  scheduleSync();
  return { added: true, card };
}

// 一次性迁移：补字段 + 去重 + 合并进度。失败自动回滚（有备份）。
function migrateCardsV2() {
  if (localStorage.getItem(LS.schema)) { rebuildCardIndex(); return; }
  const backup = localStorage.getItem(LS.userCards);
  try {
    if (backup) localStorage.setItem('zenus.usercards.v1.bak', backup);
    const seen = new Map();
    const kept = [];
    for (const c of userCards) {
      if (!c || !c.front) continue;
      const k = normFront(c.front);
      const prev = seen.get(k);
      const norm = {
        id: c.id || ('u-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
        front: String(c.front).trim().replace(/\s+/g, ' '),
        back: c.back || '', hint: c.hint || '', explain: c.explain || '',
        options: c.options, topic: c.topic || '网页生词',
        source: c.source || { kind: c.id && String(c.id).startsWith('web-') ? 'web' : 'reader' },
        createdAt: c.createdAt || Date.now(), updatedAt: c.updatedAt || Date.now(),
      };
      if (prev) {
        mergeCardFields(prev, norm, true);
        absorbProgress(norm.id, prev.id).catch(() => {});
      } else {
        seen.set(k, norm);
        kept.push(norm);
      }
    }
    userCards = kept;
    saveJSON(LS.userCards, userCards);
    rebuildCardIndex();
    localStorage.setItem(LS.schema, '2');
  } catch (e) {
    if (backup) localStorage.setItem(LS.userCards, backup);
  }
}

// P2b（2026-11-24）：旧的「网页存词自动入库」函数已删。
// 它读旧桥 inbox 命令直接 upsertCard 自动入卡，绕开「待确认」；
// 网页存的词统一由 Core inbox → pullCoreInbox → 待确认面板，由用户决定加入/跳过。
// 负向 Gate：smoke.js 断言源码里不再有旧函数名 / 旧调用。

(async function init() {
  // —— 诊断条 + APK 拉起处理 ——
  // 必须在这里跑（内容包已就位）。2026-10-28 的补丁把这一段误挪进了「检查更新」按钮，
  // 结果「用其他应用打开 / 分享进来」整条链路静默失效——点按钮才执行一次。
  let apkImport = '';
  try {
    const q = new URLSearchParams(location.search);
    apkImport = q.get('import') || '';
    if (q.get('apk') === '1') {
      // APK 回显的 intent 信息：直接摊在屏幕上，一眼看出微信到底传了什么
      const bar = document.createElement('div');
      bar.id = 'diagBar';
      bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:999;background:#2a2113;color:#e0a13a;'
        + 'font:11px/1.55 monospace;padding:8px;word-break:break-all;max-height:45vh;overflow:auto';
      const rows = [
        'BUILD ' + BUILD,
        'action=' + (q.get('act') || '(空)'),
        'data=' + (q.get('data') || '(空)'),
        'extra=' + (q.get('extra') || '(空)'),
        'subject=' + (q.get('subject') || '(空)'),
        'import=' + (apkImport ? apkImport.slice(0, 120) : '(空)'),
      ];
      bar.innerHTML = rows.map((r) => '<div>' + esc(r) + '</div>').join('')
        + '<div style="margin-top:6px;color:#fff">↑ 截图发给 Claude；点这里关闭</div>';
      bar.onclick = () => bar.remove();
      document.body.appendChild(bar);
      // 页面可能很快被跳转冲掉：同步存一份，下次打开还能看
      try { localStorage.setItem('zenus.diag.last', JSON.stringify({ at: Date.now(), rows: rows })); } catch { /* 存不下算了 */ }
    }
  } catch { /* 参数解析失败就当没有 */ }
  try {
    await loadPack();
  } catch (err) {
    // 内容包拉不到不等于 App 不能用：本地材料、书源、设置都还能用。
    // 以前这里直接抛到外层，整页只剩「内容包加载失败」，还得手动刷新。
    state.pack = state.pack && state.pack.courses ? state.pack : { courses: [] };
    state.packError = String((err && err.message) || err);
  }
  try {
    migrateCardsV2();
    // 家庭账户（2026-11-30）：旧整库 → 按人库的一次性搬迁，必须在标准迁移之前跑
    //（拷过去的 meta.migration 会被 migrateLearner() 识别，直接用旧库数据，不重算）
    try { await migrateOldPersonDbs(); }
    catch (err) { console.error('[zenus] migrateOldPersonDbs failed', err); }
    cleanupPeopleSnapshot();
    try { await migrateLearner(); }
    catch (err) {
      // 迁移失败不能静默：状态页 + 日志都要能看见，且不删任何旧键
      state.learner.warn = '迁移失败：' + String(err && err.message || err);
      console.error('[zenus] migrateLearner failed', err);
    }
    renderHeader();
    render();
    // APK（TWA）把「用其他应用打开 / 分享」的链接转成 ?import=xxx 传进来
    if (apkImport) {
      history.replaceState(null, '', location.pathname);   // 用完清掉，刷新不会重复导入
      state.tab = 'reader';
      render();
      setTimeout(() => importFromText(apkImport), 300);
    }
    // 桌面快捷方式「学习机」：切到「今天」页。桥同样可能晚到，按同一节奏重试（取走即清，多调无副作用）
    takeShortcut();
    setTimeout(takeShortcut, 1200);
    setTimeout(takeShortcut, 3500);
    // 原生学习内核：首次导入本机进度（幂等）+ 拉阅读器存的待确认卡
    importToCoreOnce();
    setTimeout(importToCoreOnce, 2000);
    setTimeout(importToCoreOnce, 6000);
    pushAiConfig();
    setTimeout(pushAiConfig, 2500);
    pullCoreInbox();
    setTimeout(pullCoreInbox, 2500);
    bindInboxPull();
    // 200037：上次断网留的 pending 候选，联网后自动补跑一轮
    setTimeout(() => { flushGenPending().catch(() => {}); }, 3000);
    // yuedu:// 一键导入：App 收到链接后放进了收件箱，这里取走并入库
    pullSourceImports();
    setTimeout(pullSourceImports, 2500);
    // 体检结果续跑：上次跑到一半（或 reload 过）也要能接着看/接着跑
    srcTestLoad();
    // 浏览器下载的可读文件：有就自动进阅读器
    openPendingFile();
    setTimeout(openPendingFile, 2000);
  } catch (err) {
    // 真正的初始化异常（不是内容包）：只影响这一屏，给一句人话 + 重试
    view.innerHTML = '<div class="empty">初始化失败<br><span class="sub">' + esc(err.message)
      + '</span><div class="row" style="margin-top:12px"><button class="btn" id="initRetry">重试</button></div></div>';
    const rb = document.getElementById('initRetry');
    if (rb) rb.onclick = () => location.reload();
  }
  if (state.packError) showPackBanner(state.packError);
  let lastDiag = null;
  try { lastDiag = JSON.parse(localStorage.getItem('zenus.diag.last') || 'null'); } catch { lastDiag = null; }
  if (lastDiag && Date.now() - (lastDiag.at || 0) < 10 * 60 * 1000 && !document.getElementById('diagBar')) {
    const bar = document.createElement('div');
    bar.id = 'diagBar';
    bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:999;background:#2a2113;color:#e0a13a;'
      + 'font:11px/1.55 monospace;padding:8px;word-break:break-all;max-height:45vh;overflow:auto';
    bar.innerHTML = '<div style="color:#fff">上次从微信进来的记录：</div>'
      + (lastDiag.rows || []).map((r) => '<div>' + esc(r) + '</div>').join('')
      + '<div style="margin-top:6px;color:#fff">↑ 截图发我；点这里关闭</div>';
    bar.onclick = () => { bar.remove(); try { localStorage.removeItem('zenus.diag.last'); } catch { /* 忽略 */ } };
    document.body.appendChild(bar);
  }

  const shared = checkShared();
  if (shared) {
    state.tab = 'reader';
    render();
    setTimeout(() => importFromText(shared), 300);
  }
  if (settings.syncToken) setTimeout(() => syncNow({ quiet: true }), 1500);
  // ?diag=1：地址栏带上就能直接看诊断面板（手机上不用先翻到设置页）
  try { if (new URLSearchParams(location.search).get('diag') === '1') setTimeout(showDiag, 800); } catch { /* 忽略 */ }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
