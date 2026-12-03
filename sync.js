'use strict';
// ── 记录级同步（A 批 · 地基 4）────────────────────────────────────
//
// 为什么不用「整包覆盖」：两台设备交替用，整包只能二选一，进度会互相盖掉。
// 这里按 SPEC §2.4 做记录级：**一本书一条**（指纹 / 档案指针 / 位置 / 更新时间 / 删除墓碑），
// 合并按记录各算各的，A 改了《狄公案》、B 改了《教材》，两边都不丢。
//
// 云端布局（一人一仓，每设备一个文件，永远不写同一个文件）：
//   zenus-state/<人id>/<设备>.json      ← 「人」现在是使用者档案的 id（ASCII），不再是显示名
// 与整包层（app.js syncNow）必须用同一目录；safeName 保留，只用来防住空值。
//
// 合并规则：
//   位置 / 档案指针 / 书名 → 整条记录按 updatedAt 新的赢（LWW）
//   位置历史 history       → 并集（按 device+at 去重），所以「两边各自的进度」都留得住
//   删除                  → 墓碑单调：删了就是删了，旧记录不能把它复活；
//                           只有显式 revivedAt > deletedAt 才算真复活（重导入时写它）
//
// 读取走 GitHub API 并带 ETag（SPEC §9.4：raw 有 CDN 缓存，会读到旧版）。
// 这个文件不碰 app.js 的全局变量：状态从外面传进来，结果传出去，好测。

window.ZSync = (function () {
  // v3（2026-12-01）：learner（卡片/生词/进度）并入同一份设备文件。
  // v2 及以前是「两个写者写同一个文件」：整包层写 progress/known/userCards，
  // 记录层紧接着把它覆盖成 records/srs —— 卡片和生词每次同步都被抹掉。
  // v4（2026-12-01 同步护栏）：learner 增 knownDeleted / matDeleted 两本墓碑账（删除跨设备）。
  // 正文同步（2026-12-01 第二单）：learner 再增 texts 索引；**不升 schema** —— 字段可缺省，
  // 老设备文件没有 texts 就当空对象（cleanLearner 会把缺字段补成 {}）。
  // 升 schema 只为「新文件带上字段」；读老文件不认 schema 数字，缺字段一律当空对象。
  const SCHEMA = 4;
  const CACHE_KEY = 'zenus.ghcache.v1';
  const CACHE_MAX = 60;

  function safeName(s) {
    return String(s || '').trim().replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64);
  }

  // 人 → 设备.json；没填人就走旧路径，老设备文件还能读到
  function pathOf(person, device) {
    const p = safeName(person);
    return (p ? p + '/' : 'devices/') + safeName(device) + '.json';
  }

  function emptyState(person, device) {
    return {
      schema: SCHEMA, person: safeName(person), device: safeName(device), updatedAt: 0,
      records: {}, learner: emptyLearner(),
    };
  }

  // ── 学习者数据（2026-12-01，v3）────────────────────────────────
  // 以前这些字段由 app.js 单独写同一个文件（整包层），随后被记录层覆盖 ——
  // 卡片/生词/自建卡/旧进度从来没在设备之间活下来过。现在只由这里写一次。
  // progress/log/known/userCards 见各自的合并规则；overrides = 材料库里带 __override
  // 的「改过的卡」（pack 卡是同一份 pack.json，不用同步）；deleted = 卡片墓碑。
  function emptyLearner() {
    return { progress: {}, log: [], known: {}, userCards: [], overrides: [], deleted: [],
             knownDeleted: {}, matDeleted: {}, texts: {} };
  }

  // 正文索引（2026-12-01 第二单）：{ <docId>: { name, kind, key, size, savedAt, tooBig? } }。
  // 只存索引，章节字节另外放 <人>/texts/<docId>.json —— 设备文件不能被几 MB 正文撑爆。
  // 缺字段当空；tooBig 只在真为 true 时带（超限条目永不上传，也不进「拉取正文」列表）。
  function cleanTexts(v) {
    const o = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    const out = {};
    for (const [docId, e] of Object.entries(o)) {
      if (!docId || !e || typeof e !== 'object' || Array.isArray(e)) continue;
      out[docId] = {
        name: String(e.name || ''),
        kind: String(e.kind || ''),
        key: String(e.key || ''),
        size: Number(e.size) || 0,
        savedAt: Number(e.savedAt) || 0,
        ...(e.tooBig === true ? { tooBig: true } : {}),
      };
    }
    return out;
  }

  // 墓碑账是 { key: ts }：只留非空 key + 正时间戳，坏值不能把合并拖成 NaN。
  function tombMap(v) {
    const o = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    const out = {};
    for (const [k, ts] of Object.entries(o)) {
      const n = Number(ts) || 0;
      if (k && n > 0) out[k] = n;
    }
    return out;
  }

  function cleanLearner(l) {
    l = l || {};
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    const arr = (v, ok) => (Array.isArray(v) ? v.filter(ok) : []);
    return {
      progress: obj(l.progress),
      log: arr(l.log, (x) => x && x.id),
      known: obj(l.known),
      userCards: arr(l.userCards, (c) => c && c.id && c.front),
      overrides: arr(l.overrides, (c) => c && c.id),
      deleted: arr(l.deleted, (x) => !!x),
      knownDeleted: tombMap(l.knownDeleted),
      matDeleted: tombMap(l.matDeleted),
      texts: cleanTexts(l.texts),
    };
  }

  /** 两份学习者数据合并：进度取「复习多/到期晚」、流水并集、生词取新、卡片按 updatedAt 新者胜、墓碑单调。 */
  function mergeLearner(a, b) {
    a = cleanLearner(a);
    b = cleanLearner(b);
    const out = emptyLearner();
    // 进度：与 app.js 旧 mergeState 同一口径（换算法前留下的 legacy 字段也要能合）
    out.progress = { ...a.progress };
    for (const [id, v] of Object.entries(b.progress)) {
      const cur = out.progress[id];
      if (!cur || (v.reps || 0) > (cur.reps || 0) || (v.due || 0) > (cur.due || 0)) out.progress[id] = v;
    }
    // 复习流水：按 id@ts 并集，只追加
    const seen = new Set();
    for (const e of a.log.concat(b.log)) {
      const k = e.id + '@' + e.ts;
      if (seen.has(k)) continue;
      seen.add(k);
      out.log.push(e);
    }
    out.log.sort((x, y) => (x.ts || 0) - (y.ts || 0));
    // 已掌握/生词：时间戳新者胜
    // 时间戳字段两种历史写法都认：markKnown 写 at，早期数据写 ts
    const tsOf = (v) => (v && (Number(v.ts) || Number(v.at))) || 0;
    out.known = { ...a.known };
    for (const [w, v] of Object.entries(b.known)) {
      const cur = out.known[w];
      if (!cur || tsOf(v) > tsOf(cur)) out.known[w] = v;
    }
    // 已掌握删除墓碑（2026-12-01 §2.1）：ts 取最大合并（单调：删了就是删了）。
    // 再按 ts 裁决与 known 的冲突：墓碑 ts >= known ts → 从 known 里删掉；
    // known ts > 墓碑 ts（明确更晚的重新标记）→ 丢掉墓碑。v3 文件没这字段 = 空对象，
    // 所以旧设备的 known 冲不掉本机墓碑。
    const mergeTomb = (ta, tb, live, tsOfLive) => {
      const t = { ...ta };
      for (const [k, v] of Object.entries(tb)) {
        if (!t[k] || Number(v) > Number(t[k])) t[k] = Number(v);
      }
      for (const [k, ts] of Object.entries(t)) {
        const lt = tsOfLive(live[k]);
        if (lt > Number(ts)) delete t[k];       // 更晚的重新标记胜
        else if (live[k]) delete live[k];        // 墓碑 >= 标记 → 这条 known 不复活
      }
      return t;
    };
    out.knownDeleted = mergeTomb(a.knownDeleted, b.knownDeleted, out.known, tsOf);
    // 材料删除墓碑（§2.2）：同一 id 取最大 ts；不在这里删记录 —— 记录层的「不复活」在
    // app.js 生成记录/云端书库两处按墓碑裁决。墓碑只负责「不再出现/不再排队」，
    // 对端字节和云端文件都不动（云端删除本就没做，别实现成跨设备删文件）。
    const md = { ...a.matDeleted };
    for (const [id, ts] of Object.entries(b.matDeleted)) {
      if (!md[id] || Number(ts) > Number(md[id])) md[id] = Number(ts);
    }
    out.matDeleted = md;
    // 正文索引（§1.1）：同一 docId 取 savedAt 新的；缺字段 cleanTexts 已补成 0，
    // 老设备文件没有 texts 不会把新索引顶掉。时间相同留 a（稳定，不来回翻）。
    out.texts = { ...a.texts };
    for (const [docId, e] of Object.entries(b.texts)) {
      const cur = out.texts[docId];
      if (!cur || (Number(e.savedAt) || 0) > (Number(cur.savedAt) || 0)) out.texts[docId] = e;
    }
    // 卡片：一张一条，updatedAt 新者胜（同一张卡在两台设备上都改过时，后改的赢）
    const pickLater = (xs, ys) => {
      const m = new Map();
      for (const c of xs.concat(ys)) {
        const cur = m.get(c.id);
        if (!cur || (Number(c.updatedAt) || 0) > (Number(cur.updatedAt) || 0)) m.set(c.id, c);
      }
      return [...m.values()];
    };
    out.userCards = pickLater(a.userCards, b.userCards);
    out.overrides = pickLater(a.overrides, b.overrides);
    out.deleted = [...new Set(a.deleted.concat(b.deleted))];
    // 墓碑单调：删过的卡不再出现在卡表/覆盖里（旧设备推上来的「活」卡不能复活它）
    const dead = new Set(out.deleted);
    out.userCards = out.userCards.filter((c) => !dead.has(c.id));
    out.overrides = out.overrides.filter((c) => !dead.has(c.id));
    return out;
  }

  /** v2 及以前的整包文件把 progress/log/known/userCards 放在顶层：读到时折叠进 learner。 */
  function legacyLearner(st) {
    if (!st) return null;
    if (!(st.progress || st.log || st.known || st.userCards || st.deleted)) return null;
    return {
      progress: st.progress, log: st.log, known: st.known, userCards: st.userCards,
      overrides: [], deleted: st.deleted || [],
    };
  }

  // ── 一条记录 ──────────────────────────────────────
  // cloud（2026-11-30 云端书库）：这一本在百度网盘的清单，{name, origName, size, md5,
  // uploadedAt, path, docId}。**不新增云端文件**，就挂在记录上 —— 另一台设备靠它知道
  // 「这本云端有」以及下载后该还原成什么名字（原名错了，阅读位置 name|size 就接不上）。
  function cleanCloud(c) {
    if (!c || !c.path) return null;
    const size = Number(c.size) || 0;
    return {
      docId: c.docId || '',
      name: String(c.name || ''),                       // 云端文件名（docId.ext）
      origName: String(c.origName || c.name || ''),     // 还原用的原名
      size,
      md5: String(c.md5 || ''),
      // kind 跟着 cloud 走：顶层 kind 会在记录合并里被更新的记录整条盖掉（LWW），
      // 丢了就让漫画按文本入库、打开白屏（2026-12-01 审）。
      kind: String(c.kind || ''),
      uploadedAt: Number(c.uploadedAt || c.at) || 0,
      path: String(c.path),
    };
  }

  function recordOf({ doc, archive, position, device, cloud }) {
    const fp = (doc && doc.fingerprint) || {};
    const cov = (archive && archive.coverage) || {};
    return {
      docId: doc.docId,
      key: doc.key || doc.docId,          // 阅读位置在 readPositions 里的键
      name: doc.name || '',
      kind: doc.kind || '',
      cloud: cleanCloud(cloud),
      fingerprint: { fileHash: fp.fileHash || '', convVersion: fp.convVersion || '', promptVersion: fp.promptVersion || '' },
      archive: archive ? {
        id: archive.id,
        level: archive.level,
        verdict: archive.verdict,
        playable: !!archive.playable,
        chars: cov.chars || 0,
        paras: cov.paras || 0,
        fingerprint: archive.fingerprint || null,
      } : null,
      position: position ? {
        at: position.at || 0, ch: position.ch || 0, page: position.page || 0, ratio: position.ratio || 0,
        device: safeName(device),
      } : null,
      history: position ? [{ at: position.at || 0, ch: position.ch || 0, page: position.page || 0, ratio: position.ratio || 0, device: safeName(device) }] : [],
      updatedAt: Math.max((doc && doc.updatedAt) || 0, (position && position.at) || 0, (doc && doc.deletedAt) || 0),
      deleted: !!(doc && doc.deletedAt),
      deletedAt: (doc && doc.deletedAt) || null,
      revivedAt: (doc && doc.revivedAt) || null,
    };
  }

  function unionHistory(a, b) {
    const seen = new Set();
    const out = [];
    for (const h of (a || []).concat(b || [])) {
      if (!h) continue;
      const k = h.device + '@' + h.at;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(h);
    }
    out.sort((x, y) => (x.at || 0) - (y.at || 0));
    return out.slice(-20);
  }

  // 单条记录的合并：墓碑 > 时间戳
  // 注意「两个轴」：位置按 position.at 比（读到哪跟档案建立时间无关），
  // 书名/档案指针按 updatedAt 比。混成一个时间戳会出现「新设备刚建档案就把老设备读到的位置顶掉」。
  function mergeRecord(a, b) {
    if (!a) return b;
    if (!b) return a;
    const tombA = a.deleted ? (a.deletedAt || 0) : 0;
    const tombB = b.deleted ? (b.deletedAt || 0) : 0;
    if (tombA || tombB) {
      const tomb = tombA >= tombB ? a : b;
      const revA = a.revivedAt || 0;
      const revB = b.revivedAt || 0;
      if (Math.max(revA, revB) > (tomb.deletedAt || 0)) {
        const live = revA >= revB ? a : b;
        return { ...live, deleted: false, deletedAt: null, revivedAt: Math.max(revA, revB) };
      }
      return { ...tomb, history: unionHistory(a.history, b.history) };
    }
    const newer = (b.updatedAt || 0) > (a.updatedAt || 0) ? b : a;
    const posA = (a.position && a.position.at) || 0;
    const posB = (b.position && b.position.at) || 0;
    const position = posB > posA ? b.position : (a.position || b.position || null);
    return {
      ...newer,
      position,
      // 云端清单按 uploadedAt 比（谁传得新听谁的）；一边没有就留住另一边 ——
      // 否则「B 设备没传过书、先同步一次」就能把 A 的清单抹掉，云端书库会凭空消失。
      cloud: pickCloud(a.cloud, b.cloud),
      history: unionHistory(a.history, b.history),
      updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0),
    };
  }

  /** 两份记录里的云端清单：uploadedAt 新者胜；只有一边有就用那一边；都没有 = null。 */
  function pickCloud(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return (Number(b.uploadedAt) || 0) > (Number(a.uploadedAt) || 0) ? b : a;
  }

  // 两份设备状态的合并
  function mergeStates(local, remote) {
    const out = {
      ...local,
      schema: SCHEMA,
      records: { ...((local && local.records) || {}) },
      updatedAt: Math.max((local && local.updatedAt) || 0, (remote && remote.updatedAt) || 0),
    };
    let taken = 0;
    const revived = [];
    const tombstones = [];
    for (const [id, rec] of Object.entries((remote && remote.records) || {})) {
      const cur = out.records[id];
      const win = mergeRecord(cur, rec);
      if (win !== cur) {
        out.records[id] = win;
        taken++;
        if (win.deleted) tombstones.push(id);
        if (!win.deleted && cur && cur.deleted) revived.push(id);
      }
    }
    return { state: out, taken, tombstones, revived };
  }

  // ── GitHub 传输层（带 ETag，读过的文件 304 就不再下正文）──────────
  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }
  function b64decode(b64) {
    const bin = atob(String(b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  // driver 抽象（P1 · 2026-11-30）：SyncDriver = { get(path), put(path, text, sha) }。
  // githubDriver() = 原 ghTransport 改名（另带 list()，记录级同步列目录用）。
  // oneDriveDriver() 只留壳：调用即抛错，**不许静默降级成 GitHub**。
  function githubDriver({ token, repo, fetchImpl }) {
    const f = fetchImpl || ((...a) => fetch(...a));
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {}; } catch (e) { cache = {}; }
    const saveCache = () => {
      const keys = Object.keys(cache);
      if (keys.length > CACHE_MAX) for (const k of keys.slice(0, keys.length - CACHE_MAX)) delete cache[k];
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) { /* 配额满就别缓存了 */ }
    };
    const headers = () => ({
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    });
    const apiBase = 'https://api.github.com/repos/' + repo;
    const api = apiBase + '/contents/';

    // §6（2026-12-02）：>1MB 的文件 Contents API 只回 `encoding:'none', content:''`（正文另存），
    // 1.1MB 那本正文就是这么拉的 → 空串 JSON.parse 直接抛 `Unexpected end of JSON input`。
    // sha 还在，照着它去 Blobs API 取（同样 headers）。base64 太大，只在本轮进程里 memo，
    // **不进 localStorage 缓存**（1MB 的 base64 塞进去会撑爆配额，反而把整条同步搞坏）。
    const blobMemo = {};
    const contentless = (j) => !j || j.encoding === 'none' || !j.content;
    async function fetchBlob(sha) {
      if (!sha) throw new Error('云端文件缺少 sha，取不回正文');
      if (blobMemo[sha] != null) return blobMemo[sha];
      const r = await f(apiBase + '/git/blobs/' + sha, { headers: headers(), cache: 'no-store' });
      if (!r.ok) throw new Error('取回正文失败 HTTP ' + r.status);
      const b = await r.json();
      if (!b || !b.content) throw new Error('取回正文失败：返回内容为空');
      blobMemo[sha] = b.content;
      return b.content;
    }
    /** 需要时补正文；改的是返回的副本，缓存里仍存 Contents 的原样（小、不占配额）。 */
    async function withContent(j) {
      if (!j || !contentless(j)) return j;
      return { ...j, content: await fetchBlob(j.sha), encoding: 'base64' };
    }

    // P2（2026-12-03）：metaOnly = 只要 sha/etag 这类元数据（上传幂等用），
    // 200 与 304 都原样返回，绝不补 blob —— >1MB 时白下载一次（base64 +33%），
    // 而且 blob 失败会让 own=null → PUT 丢 sha → 409，整轮同步挂掉。
    async function get(path, opts) {
      const metaOnly = !!(opts && opts.metaOnly);
      const etag = cache[path] && cache[path].etag;
      const r = await f(api + path, {
        headers: etag ? { ...headers(), 'If-None-Match': etag } : headers(),
        cache: 'no-store',
      });
      if (r.status === 304 && cache[path]) {
        const j = { ...cache[path].json, cached: true };
        return metaOnly ? j : withContent(j);
      }
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('读取失败 HTTP ' + r.status);
      const j = await r.json();
      cache[path] = { etag: (r.headers && r.headers.get && r.headers.get('etag')) || '', json: j };
      saveCache();
      return metaOnly ? j : withContent(j);
    }

    async function list(dir) {
      const r = await f(api + dir, { headers: headers(), cache: 'no-store' });
      if (r.status === 404) return [];
      if (!r.ok) throw new Error('列目录失败 HTTP ' + r.status);
      const j = await r.json();
      return Array.isArray(j) ? j : [];
    }

    async function put(path, text, sha) {
      const body = { message: 'sync ' + new Date().toISOString(), content: b64encode(text) };
      if (sha) body.sha = sha;
      const r = await f(api + path, {
        method: 'PUT',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error('写入失败 HTTP ' + r.status + ' ' + String(await r.text()).slice(0, 120));
      const j = await r.json();
      delete cache[path];                              // 写完 etag 失效，下次重新取
      saveCache();
      return j;
    }

    return { get, list, put, _cache: () => cache };
  }

  // OneDrive 只留接口壳：没有实现，谁调谁拿到异常。设置页也只给只读提示，不给切换。
  function oneDriveDriver() {
    throw new Error('OneDrive driver 未实现');
  }

  // 目录名：人目录（或旧 devices/）
  function dirOf(person) {
    const p = safeName(person);
    return p || 'devices';
  }

  // ── 一轮同步 ──────────────────────────────────────
  // deps: { driver, person, device, records, srs, deletedCards, learner, now }
  //   driver: SyncDriver（githubDriver()；oneDriveDriver() 会抛错，调用方不许吞掉回落）
  //   person: 使用者 id（不再是显示名；safeName 只用来防住空值）
  //   srs / deletedCards: P1（2026-11-30）复习状态入同步 —— 一张卡一条
  //     {cardId, due, stability, difficulty, elapsed_days, scheduled_days, reps, lapses, updatedAt}；
  //     合并规则 updatedAt 新者胜；deletedCards 里的卡（墓碑删掉的）连同 srs 一起删；
  //     drafts 不在 srs 表里，天然不同步。**不许**改成整包覆盖（SPEC §2.4 已钉）。
  // 返回 { state, taken, tombstones, revived, devices, uploaded, path }
  async function syncNow(deps) {
    const { person, device, records, now } = deps;
    const driver = deps.driver || deps.transport;   // transport 是旧参数名，兼容一版
    const mine = emptyState(person, device);
    mine.records = records || {};
    mine.updatedAt = now || Date.now();
    mine.srs = {};
    mine.deletedCards = [];
    const tomb = new Set(deps.deletedCards || []);
    for (const [id, e] of Object.entries(deps.srs || {})) {
      if (!e || !id || tomb.has(id)) continue;
      mine.srs[id] = e;
    }
    mine.deletedCards = [...tomb];
    // v3：学习者数据（卡片/生词/进度）与记录同一份文件，只此一处写。
    mine.learner = mergeLearner(emptyLearner(), deps.learner || {});
    const path = pathOf(person, device);

    const dir = dirOf(person);
    let files = [];
    try { files = await driver.list(dir); } catch (err) { files = []; }
    let state = mine;
    let taken = 0;
    let tombstones = [];
    let revived = [];
    const seenDevices = [];
    const myName = safeName(device) + '.json';
    for (const f of files) {
      if (!f || !f.name || !f.name.endsWith('.json')) continue;
      seenDevices.push(f.name.replace(/\.json$/, ''));
      if (f.name === myName) continue;
      let one = null;
      try { one = await driver.get(dir + '/' + f.name); } catch (err) { continue; }
      if (!one || !one.content) continue;
      let remote = null;
      try { remote = JSON.parse(b64decode(one.content)); } catch (err) { continue; }   // 坏文件跳过，不带崩同步
      const r = mergeStates(state, remote);
      state = r.state;
      taken += r.taken;
      tombstones = tombstones.concat(r.tombstones);
      revived = revived.concat(r.revived);
      // srs 合并：updatedAt 新者胜；任一侧墓碑删掉的卡同删
      const remoteTomb = new Set(remote.deletedCards || []);
      const mergedSrs = { ...(state.srs || {}) };
      for (const [id, e] of Object.entries(remote.srs || {})) {
        if (remoteTomb.has(id) || tomb.has(id)) { delete mergedSrs[id]; continue; }
        const cur = mergedSrs[id];
        if (!cur || ((e.updatedAt || 0) > (cur.updatedAt || 0))) mergedSrs[id] = e;
      }
      for (const id of remoteTomb) delete mergedSrs[id];
      state.srs = mergedSrs;
      state.deletedCards = [...new Set([...(state.deletedCards || []), ...remoteTomb])];
      // 学习者数据：v3 文件直接合；v2 及以前的整包文件把字段折叠进来（否则首次升级就把老设备的生词丢掉）
      state.learner = mergeLearner(state.learner, remote.learner || legacyLearner(remote));
    }

    // 推自己：先取 sha（ETag 命中时用缓存里的 sha）
    const own = await driver.get(path, { metaOnly: true }).catch(() => null);  // P2：只要 sha
    const payload = JSON.stringify(state);
    await driver.put(path, payload, own && own.sha);
    return { state, taken, tombstones, revived, devices: seenDevices, uploaded: payload.length, path };
  }

  // ── 同步护栏纯函数（2026-12-01 §3）─────────────────────────────
  // 单飞：并发调用只跑一次，所有调用方拿到**同一个 Promise**（结果/异常都一样）；
  // settled 之后把槽清空，下一次调用能再跑。用 then 清空而不是 finally 里的同步赋值，
  // 保证「await 完第一次之后立刻再调」拿到的是新的一轮。
  function singleFlight(fn) {
    let running = null;
    return function (...args) {
      if (running) return running;
      const p = Promise.resolve().then(() => fn.apply(this, args));
      running = p;
      const clear = () => { if (running === p) running = null; };
      p.then(clear, clear);
      return p;
    };
  }

  /** §2.2：材料墓碑是否比这条记录的 updatedAt 新 —— 严格更新才算有效（更晚的重传能复活）。 */
  function matTombNewer(matDeleted, id, updatedAt) {
    const t = Number((matDeleted || {})[id]) || 0;
    return t > 0 && t > (Number(updatedAt) || 0);
  }

  /**
   * §2.2：从合并后的记录里算「云端书库」清单（本机材料库没有、云端有）。
   * 墓碑 id 一律不进清单；只碰本机清单，**不删云端文件、不删对端字节**。
   */
  function cloudOnlyOf(records, localIds, matDeleted) {
    const local = new Set(localIds || []);
    const out = [];
    for (const [docId, rec] of Object.entries(records || {})) {
      if (!rec || rec.deleted || !rec.cloud || !rec.cloud.path) continue;
      if (local.has(rec.key) || local.has(docId)) continue;
      if (matTombNewer(matDeleted, docId, rec.updatedAt)) continue;
      out.push({
        docId,
        key: rec.key || '',
        name: rec.cloud.origName || rec.name || '',
        fileName: rec.cloud.name || '',
        kind: (rec.cloud && rec.cloud.kind) || rec.kind || '',
        size: Number(rec.cloud.size) || 0,
        md5: rec.cloud.md5 || '',
        path: rec.cloud.path,
        uploadedAt: Number(rec.cloud.uploadedAt) || 0,
      });
    }
    out.sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
    return out;
  }

  /**
   * §1.3：从 learner.texts 索引里算「另一台要拉取的正文」清单。
   * 排除：本机已有（按 key 或 docId）、tooBig（没有云端字节可拉）、被材料墓碑压住的条目。
   * 只出清单，**不删索引、不删云端 texts 文件** —— 别的设备还要用。
   */
  function textOnlyOf(texts, localIds, matDeleted) {
    const local = new Set(localIds || []);
    const out = [];
    for (const [docId, e] of Object.entries(texts || {})) {
      if (!e || e.tooBig === true) continue;
      const savedAt = Number(e.savedAt) || 0;
      if (local.has(e.key) || local.has(docId)) continue;
      if (matTombNewer(matDeleted, docId, savedAt)) continue;
      out.push({
        type: 'text', docId,
        key: e.key || docId,
        name: e.name || '',
        kind: e.kind || '',
        size: Number(e.size) || 0,
        savedAt,
      });
    }
    out.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return out;
  }

  /**
   * 防抖排期：距 firstAt 超过 maxWait 就立即跑（返回 0），否则等 wait 毫秒；
   * 接近上限时把 wait 截到剩余窗口，否则「每次写都重排 60s」会在 179s 处再推 60s，
   * 3 分钟上限就不成立了（§3 验收点）。firstAt=0 / now 缺失按 0 处理，
   * 纯函数、不读时钟 —— 测试可用可控时钟。
   */
  function debounceDelay(firstAt, now, opts) {
    const o = opts || {};
    const wait = Number(o.wait) || 60000;
    const maxWait = Number(o.maxWait) || 180000;
    const since = Math.max(0, (Number(now) || 0) - (Number(firstAt) || 0));
    if (since >= maxWait) return 0;
    return Math.max(0, Math.min(wait, maxWait - since));
  }

  return {
    SCHEMA, pathOf, dirOf, safeName, emptyState,
    emptyLearner, cleanLearner, cleanTexts, mergeLearner,
    recordOf, mergeRecord, mergeStates, unionHistory,
    githubDriver, oneDriveDriver, ghTransport: githubDriver,   // ghTransport 是旧名，留一版兼容
    b64encode, b64decode, syncNow,
    singleFlight, debounceDelay, matTombNewer, cloudOnlyOf, textOnlyOf,
  };
})();
